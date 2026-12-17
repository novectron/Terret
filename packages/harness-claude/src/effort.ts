import { folderKey } from "@terret/platform";
import { createHash } from "node:crypto";
import { unwatchFile, watchFile } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveSettings, type Options } from "@anthropic-ai/claude-agent-sdk";
import type { DraftEffort, EffortInfo, InheritedEffort } from "@terret/protocol";
import { z } from "zod";
import type { QueryFactory, QueryLike } from "./query-types.ts";
import { openQuery, untilAbort } from "./query.ts";

const Level = z.string().min(1);
const levels = z.object({ effortLevel: Level.optional().catch(undefined), maxEffortLevel: Level.optional().catch(undefined) });
const settings = levels.extend({
  modelSettings: z.record(z.string(), levels.catch({})).optional().catch(undefined),
  env: z.object({ CLAUDE_CODE_EFFORT_LEVEL: z.string().optional().catch(undefined) }).optional().catch(undefined),
});
const source = z.object({ source: z.string(), settings });
const reportedSettings = z.object({
  applied: z.object({ model: z.string().min(1), effort: Level.nullable() }),
  sources: z.array(source).optional().catch(undefined),
  effective: settings.optional().catch(undefined),
});

/** Internal SDK control request, available before the public Query type exposed it. */
export type EffortQuery = { getSettings(): Promise<unknown> };
export type ReportedEffort = z.infer<typeof reportedSettings>;
export type EffortScope = Pick<Options, "pathToClaudeCodeExecutable" | "executableArgs" | "settingSources" | "env" | "managedSettings">;

export async function readEffort(query: EffortQuery, signal = AbortSignal.timeout(7000)) {
  if (signal.aborted) return;
  try {
    const value = await untilAbort(query.getSettings(), signal);
    return reportedSettings.safeParse(value).data;
  } catch {
    return undefined;
  }
}

export function creditsRequired(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /\busage credits (?:are )?required\b/i.test(message);
}

type Source = NonNullable<InheritedEffort["source"]>;
const sourceNames: Record<string, Source> = {
  user: "user", userSettings: "user",
  project: "project", local: "project", projectSettings: "project", localSettings: "project",
  flag: "launch", flagSettings: "launch", managed: "managed", policySettings: "managed",
};

function canonicalModel(id: string) {
  return id.toLowerCase().replace(/\[1m\]$/i, "").replace(/-\d{8}$/, "");
}

function effortEnvironment(env: NodeJS.ProcessEnv) {
  return Object.entries(env).find(([key]) => key.toUpperCase() === "CLAUDE_CODE_EFFORT_LEVEL")?.[1];
}

function declaredEffort(args: readonly string[] = []) {
  const index = args.findLastIndex(arg => arg === "--effort" || arg.startsWith("--effort="));
  if (index < 0) return;
  const arg = args[index]!;
  return arg === "--effort" ? args[index + 1] : arg.slice("--effort=".length);
}

function environmentApplies(report: ReportedEffort, scope: EffortScope) {
  const value = effortEnvironment(scope.env ?? process.env) ?? report.effective?.env?.CLAUDE_CODE_EFFORT_LEVEL;
  return !!value && (value === report.applied.effort || report.applied.effort === null && (value === "auto" || value === "unset"));
}

function inheritedSource(report: ReportedEffort, recommended: ReportedEffort | undefined, scope: EffortScope): Source | undefined {
  const { effort, model } = report.applied;
  const matching = new Set<Source>();
  if (environmentApplies(report, scope)) matching.add("environment");
  if (declaredEffort(scope.executableArgs) === effort) matching.add("launch");
  for (const layer of report.sources ?? []) {
    if (!Object.hasOwn(sourceNames, layer.source)) continue;
    const name = sourceNames[layer.source]!;
    const entries = [layer.settings, layer.settings.modelSettings?.[model], layer.settings.modelSettings?.[canonicalModel(model)]];
    if (entries.some(entry => entry?.effortLevel === effort || entry?.maxEffortLevel === effort)) matching.add(name);
  }
  // Declarations explain an observed value only when they identify a single source.
  if (!matching.size && recommended?.applied.effort === effort) return "model";
  if (matching.size === 1 && recommended?.applied.effort !== effort) return matching.values().next().value;
}

export function reportEffort(report: ReportedEffort, override: string | null, scope: EffortScope,
  inherited: ReportedEffort | undefined, recommendation: ReportedEffort | undefined): EffortInfo {
  const { model, effort } = report.applied;
  const recommended = recommendation?.applied.model === model ? recommendation : undefined;
  return {
    override,
    effective: effort,
    ...(inherited?.applied.model === model && environmentApplies(inherited, scope) && { environmentLocked: true }),
    recommended: recommended?.applied.effort ?? undefined,
    inherited: inherited?.applied.model === model ? {
      value: inherited.applied.effort,
      source: inheritedSource(inherited, recommended, scope),
    } : undefined,
  };
}

export async function configuredModelEfforts(cwd: string) {
  const read = await resolveSettings({ cwd, settingSources: ["user"] }).catch(() => undefined);
  const user = source.safeParse(read?.sources.find(layer => layer.source === "user")).data;
  return Object.fromEntries(Object.entries(user?.settings.modelSettings ?? {}).flatMap(([model, settings]) =>
    settings.effortLevel ? [[model, settings.effortLevel]] : []));
}

const PROBE_MS = 10_000;
const CACHE_MS = 60_000;
const WARM_MS = 20_000;
type Reading = Pick<DraftEffort, "modelError" | "creditGated" | "modelUnavailable"> & { validated?: true; report?: ReportedEffort };
type WarmProbe = {
  signal: AbortSignal;
  query: QueryLike;
  fingerprint: string;
  model: string | null;
  work: Promise<unknown>;
  timer?: NodeJS.Timeout;
  close(): void;
};

export class EffortProbes {
  private readonly query: QueryFactory;
  private readonly readings = new Map<string, { at: number; fingerprint: string; value: Promise<Reading> }>();
  private readonly warm = new Map<string, WarmProbe>();
  private generation = 0;

  constructor(query: QueryFactory) {
    this.query = query;
  }

  invalidate() {
    this.generation++;
    this.readings.clear();
    for (const probe of this.warm.values()) probe.close();
  }

  recommended(cwd: string, model: string | null, scope: EffortScope) {
    const env = { ...scope.env ?? process.env };
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === "CLAUDE_CODE_EFFORT_LEVEL") delete env[key];
    }
    // Launch flags can set effort even when all three settings-file sources are off.
    const { pathToClaudeCodeExecutable, managedSettings } = scope;
    return this.read(cwd, model, { pathToClaudeCodeExecutable, managedSettings, settingSources: [], env });
  }

  async read(cwd: string, model: string | null, scope: EffortScope, validateModel = false): Promise<Reading> {
    const generation = this.generation;
    const fingerprint = await projectEffortFingerprint(cwd);
    if (generation !== this.generation) return { modelError: "Settings changed during validation." };
    const scopeKey = JSON.stringify([folderKey(cwd), createHash("sha256").update(JSON.stringify(scope)).digest("hex")]);
    const key = JSON.stringify([scopeKey, model, validateModel]);
    const hit = this.readings.get(key);
    if (hit?.fingerprint === fingerprint && Date.now() - hit.at < CACHE_MS) return hit.value;
    const value = this.probe(cwd, model, scope, scopeKey, fingerprint, validateModel).then(async result => {
      const current = await projectEffortFingerprint(cwd);
      const probe = this.warm.get(scopeKey);
      if (fingerprint !== current && probe?.fingerprint === fingerprint) probe.close();
      if (this.readings.get(key)?.value === value && (!result.report || fingerprint !== current)) this.readings.delete(key);
      if (generation !== this.generation || fingerprint !== current) return { modelError: "Settings changed during validation." };
      return result;
    });
    if (this.readings.size >= 128) this.readings.delete(this.readings.keys().next().value!);
    this.readings.set(key, { at: Date.now(), fingerprint, value });
    return value;
  }

  private async probe(cwd: string, model: string | null, scope: EffortScope, key: string, fingerprint: string,
    validateModel: boolean): Promise<Reading> {
    let probe = this.warm.get(key);
    if (probe?.fingerprint !== fingerprint) {
      probe?.close();
      try {
        probe = this.open(cwd, model, scope, key, fingerprint);
      } catch (error) {
        return { modelError: error instanceof Error ? error.message : String(error) };
      }
    }
    const warm = probe!;
    this.warm.delete(key);
    this.warm.set(key, warm);
    clearTimeout(warm.timer);
    warm.timer = setTimeout(() => warm.close(), WARM_MS).unref();
    const deadline = AbortSignal.timeout(PROBE_MS);
    const signal = AbortSignal.any([deadline, warm.signal]);
    const work = warm.work.then(async (): Promise<Reading> => {
      if (signal.aborted) return {};
      if (warm.model !== model || (validateModel && model !== null)) {
        try {
          // Draft selection keeps the CLI's model validation. Effort-only reads just switch models.
          await untilAbort(validateModel ? warm.query.setModel(model ?? undefined)
            : warm.query.applyFlagSettings({ model }), signal);
        } catch (err) {
          if (signal.aborted) {
            warm.close();
            return {};
          }
          // Re-read after a rejected model switch on a fresh query next time.
          warm.close();
          // The SDK marks an error response to set_model. A transport rejection has no CLI verdict.
          const rejected = err instanceof Error && "errorClass" in err && err.errorClass === "control_request_failed";
          const creditGated = rejected && creditsRequired(err);
          return { ...(rejected && { modelUnavailable: true }), modelError: err instanceof Error ? err.message : String(err),
            ...(creditGated && { creditGated: true }) };
        }
        if (signal.aborted) {
          warm.close();
          return {};
        }
        warm.model = model;
      }
      const report = await readEffort(warm.query, signal);
      if (!report) warm.close();
      return { report, validated: validateModel ? true : undefined };
    });
    warm.work = work;
    return untilAbort(work, deadline).catch(err => {
      if (deadline.aborted) return { modelError: "Model validation timed out." };
      throw err;
    });
  }

  private open(cwd: string, model: string | null, scope: EffortScope, key: string, fingerprint: string) {
    if (this.warm.size >= 8) this.warm.values().next().value?.close();
    const { query, signal, close } = openQuery(this.query, { ...scope, cwd, ...(model && { model }) });
    const probe: WarmProbe = {
      signal, query, fingerprint, model, work: Promise.resolve(),
      close: () => {
        if (this.warm.get(key) !== probe) return;
        this.warm.delete(key);
        clearTimeout(probe.timer);
        close();
      },
    };
    this.warm.set(key, probe);
    return probe;
  }
}

function effortFiles(cwd: string) {
  return ["settings.json", "settings.local.json"].map(file => join(cwd, ".claude", file));
}

async function projectEffortFingerprint(cwd: string) {
  const versions = await Promise.all(effortFiles(cwd).map(async path => {
    const content = await readFile(path).catch(() => undefined);
    return content && createHash("sha256").update(content).digest("hex");
  }));
  return versions.join(":");
}

const projectWatches = new Map<string, { listeners: Set<() => void>; close(): void }>();

export function watchClaudeProjectSettings(cwd: string, refresh: () => void) {
  const key = folderKey(cwd);
  let watcher = projectWatches.get(key);
  if (!watcher) {
    watcher = projectWatcher(cwd);
    projectWatches.set(key, watcher);
  }
  watcher.listeners.add(refresh);
  return () => {
    watcher.listeners.delete(refresh);
    if (!watcher.listeners.size) {
      watcher.close();
      projectWatches.delete(key);
    }
  };
}

function projectWatcher(cwd: string) {
  const files = effortFiles(cwd);
  const listeners = new Set<() => void>();
  let timer: NodeJS.Timeout | undefined;
  const changed = () => {
    clearTimeout(timer);
    // Let the CLI's own watcher see the edit before reading its live settings.
    timer = setTimeout(() => {
      for (const refresh of listeners) refresh();
    }, 400).unref();
  };
  for (const file of files) watchFile(file, { persistent: false, interval: 1200 }, changed);
  return { listeners, close() {
    clearTimeout(timer);
    for (const file of files) unwatchFile(file, changed);
  } };
}
