import { isTeamMember } from "./session-membership.ts";
import { ReleaseChecks } from "./release-checks.ts";
import { recordStop } from "./session-entry.ts";
import { isDeepStrictEqual } from "node:util";
import { describeHarness, compareRelease, type Harness } from "@terret/harness-api";
import { refreshServerPath, setupTool } from "@terret/platform";
import { ErrorCode, RpcError, AcpAgentId, isHarnessReady, newAcpAgentId, type AcpAgent, type HarnessInfo, type HarnessProbe, type Settings } from "@terret/protocol";
import { validateAcpCommand } from "./settings.ts";
import type { SessionCore } from "./session-core.ts";

export type AcpFactory = (id: string, definition: AcpAgent) => Harness;

/** Array consumers retain their references across registration changes. */
export class HarnessRegistry {
  readonly byId = new Map<string, Harness>();
  readonly all: Harness[] = [];
  readonly history: Harness[] = [];
  private readonly createAcp?: AcpFactory;
  private readonly authChanged?: (id: string) => void;

  constructor(builtins: readonly (Harness | (() => Harness))[], createAcp?: AcpFactory,
    authChanged?: (id: string) => void) {
    this.createAcp = createAcp;
    this.authChanged = authChanged;
    for (const builtin of builtins) {
      const adapter = typeof builtin === "function" ? builtin() : builtin;
      this.register(adapter);
    }
    this.refresh();
  }

  private register(adapter: Harness) {
    this.byId.set(adapter.id, adapter);
    adapter.onAuthChanged?.(() => {
      if (this.byId.get(adapter.id) === adapter) this.authChanged?.(adapter.id);
    });
  }

  private refresh() {
    this.all.splice(0, this.all.length, ...this.byId.values());
    this.history.splice(0, this.history.length, ...this.all.filter(h => h.capabilities.nativeImport !== false));
  }

  private make(id: string, definition: AcpAgent) {
    if (!this.createAcp) throw new RpcError(ErrorCode.Conflict, "ACP is unavailable.");
    return this.createAcp(id, definition);
  }

  async test(definition: AcpAgent) {
    validateAcpCommand(definition);
    await refreshServerPath();
    const adapter = this.make(newAcpAgentId(), { ...definition, enabled: true });
    try { return checkTeamContract(adapter, { ...await adapter.probe() }); }
    finally { await adapter.dispose(); }
  }

  /** Stage every replacement before the settings write. Existing processes keep their launch configuration. */
  prepare(next: Settings["acpAgents"], previous: Settings["acpAgents"] = {}, core?: SessionCore) {
    const changed = [...new Set([...Object.keys(next), ...Object.keys(previous)])]
      .filter(id => !isDeepStrictEqual(next[id], previous[id]));
    if (core) for (const entry of core.entries.values()) {
      const id = entry.summary.harness;
      if (!changed.includes(id)) continue;
      if (entry.starting || (!next[id]?.enabled && (core.isBusy(entry, "location") || core.isBusy(entry, "schedule"))))
        throw new RpcError(ErrorCode.Conflict, "Wait for this agent to finish or stop its work first.");
    }
    const replacements = changed.map(id => {
      const definition = next[id];
      return { id, adapter: definition?.enabled ? this.make(id, definition) : undefined };
    });
    return () => {
      for (const { id, adapter } of replacements) {
        const old = this.byId.get(id);
        if (adapter) this.register(adapter);
        else this.byId.delete(id);
        if (!core) continue;
        if (old) core.lifecycle.retire(old, !adapter);
        invalidateHarness(core, id, true);
        core.probes.installations.delete(id);
        core.probes.missing.delete(id);
      }
      if (changed.length) this.refresh();
      return changed;
    };
  }
}

export class HarnessProbeState {
  readonly releases = new ReleaseChecks();
  readonly setupCache = new Map<string, { key: string; until: number; setup: HarnessProbe["setup"] }>();
  readonly updates = new Map<string, NonNullable<HarnessProbe["setup"]>["updateResult"]>();
  readonly desktopRequests = new Map<string, Promise<HarnessProbe>>();
  setupChecks = 0;
  readonly toolsBeingChecked = new Map<string, ReturnType<typeof setupTool>>();
  readonly installations = new Map<string, { path: string | null; version: string | null }>();
  readonly missing = new Set<string>();
}

export function listHarnesses(core: Pick<SessionCore, "harnesses">): HarnessInfo[] {
  return [...core.harnesses.values()].map(h => describeHarness(h, AcpAgentId.safeParse(h.id).success));
}

export function invalidateHarness(core: Pick<SessionCore, "probes" | "harnesses" | "entries" | "log">, id: string, probeOnly = false): void {
  core.probes.desktopRequests.delete(id);
  core.probes.setupCache.delete(id);
  core.probes.releases.invalidate(id);
  core.probes.updates.delete(id);
  if (probeOnly) return;
  core.harnesses.get(id)?.invalidate?.();
  for (const entry of core.entries.values()) {
    if (entry.summary.harness === id) void entry.live?.refreshEffort?.().catch(err =>
      core.log.warn("could not refresh session effort", { sessionId: entry.summary.id, err: String(err) }));
  }
}

export function harness(core: Pick<SessionCore, "harnesses">, id: string): Harness {
  const h = core.harnesses.get(id);
  if (!h) throw new RpcError(ErrorCode.NotFound, `Unknown harness: ${id}`);
  return h;
}

export async function contextUsage(core: SessionCore, sessionId: string) {
  const entry = core.entry(sessionId);
  const { harness, archived, nativeGone } = entry.summary;
  const live = entry.live;
  const dormant = !live || live.needsRestart;
  let cached = true;
  if (live?.readContextUsage && !dormant && !archived && !nativeGone && !entry.historyAction && !entry.goingOffline && !core.isBusy(entry, "turn")) {
    try {
      const generation = entry.transcript.contextGeneration;
      const nativeId = live.handle().nativeId;
      const reading = await live.readContextUsage();
      if (reading && entry.live === live && nativeId === live.handle().nativeId && generation === entry.transcript.contextGeneration
        && (reading.recordedAt ?? 0) >= (entry.transcript.context?.recordedAt ?? 0)) {
        entry.transcript.context = reading;
        cached = false;
      }
    } catch (err) {
      core.log.warn("could not read live context usage", { sessionId, err: String(err) });
    }
  }
  const usage = core.view(entry).usage;
  const reading = usage && (usage.contextTokens !== null || usage.contextWindow !== null)
    ? { used: usage.contextTokens, window: usage.contextWindow, recordedAt: usage.contextReadAt ?? null } : null;
  if (dormant && core.harnesses.get(harness)?.capabilities.contextBreakdown)
    return { reading, cached: true, note: "Open the session to see the context breakdown." };
  if (entry.transcript.context && (entry.transcript.context.recordedAt ?? 0) >= (reading?.recordedAt ?? 0))
    return { reading: entry.transcript.context, cached };
  return { reading, cached: true };
}

export async function readUsageLimits(core: Pick<SessionCore, "harnesses" | "repos">, id: string) {
  const adapter = harness(core, id);
  if (!adapter.readRateLimits) return core.repos.usage.limits(id);
  const windows = await adapter.readRateLimits();
  return { readAt: Date.now(), windows };
}

function desktopProbe(state: HarnessProbeState, adapter: Harness) {
  const pending = state.desktopRequests.get(adapter.id);
  if (pending) return pending;
  const request: Promise<HarnessProbe> = readDesktopProbe(state, adapter).then(probe => {
    if (state.desktopRequests.get(adapter.id) !== request)
      throw new RpcError(ErrorCode.Conflict, "CLI settings changed during the check.");
    const cached = state.setupCache.get(adapter.id);
    if (!cached || cached.setup !== probe.setup)
      state.setupCache.set(adapter.id, { key: installationKey(probe), setup: probe.setup, until: Date.now() + 30_000 });
    const previous = state.installations.get(adapter.id);
    if (previous && (previous.path !== probe.path || previous.version !== probe.version)) {
      adapter.invalidate?.();
      state.releases.invalidate(adapter.id);
      state.updates.delete(adapter.id);
    }
    state.installations.set(adapter.id, { path: probe.path, version: probe.version });
    return probe;
  }).finally(() => {
    if (state.desktopRequests.get(adapter.id) === request) state.desktopRequests.delete(adapter.id);
  });
  state.desktopRequests.set(adapter.id, request);
  return request;
}

function installationKey(probe: HarnessProbe) {
  return JSON.stringify([probe.path, probe.version, probe.installed]);
}

async function readDesktopProbe(state: HarnessProbeState, adapter: Harness) {
  state.setupChecks++;
  const tool = (name: string) => {
    const check = state.toolsBeingChecked.get(name) ?? setupTool(name);
    state.toolsBeingChecked.set(name, check);
    return check;
  };
  try {
    await refreshServerPath();
    const probe = await adapter.probe();
    const key = installationKey(probe);
    const cached = state.setupCache.get(adapter.id);
    if (cached?.key === key && cached.until > Date.now()) return { ...probe, setup: cached.setup };
    const [details, git] = await Promise.all([adapter.setup!(probe, tool), tool("git")]);
    const setup = { ...details, gitAvailable: !!git };
    return { ...probe, setup };
  } finally {
    if (!--state.setupChecks) state.toolsBeingChecked.clear();
  }
}

function checkTeamContract(adapter: Harness, probe: HarnessProbe) {
  if (probe.team.capable && !adapter.teamContract)
    probe.team = { capable: false, reason: `${adapter.displayName} does not support team delivery receipts and native instructions` };
  return probe;
}

export async function probeHarness(core: SessionCore, id: string, checkSetup = false): Promise<HarnessProbe> {
  const adapter = harness(core, id);
  const probe = checkTeamContract(adapter, { ...await (checkSetup && adapter.setup ? desktopProbe(core.probes, adapter) : adapter.probe()) });
  if (probe.setup) probe.setup = { ...probe.setup, updateResult: core.probes.updates.get(id) };
  if (core.harnesses.get(id) !== adapter) throw new RpcError(ErrorCode.Conflict, "CLI settings changed during the check.");
  const missing = !probe.installed;
  if (isHarnessReady(probe)) {
    for (const entry of core.entries.values()) if (entry.summary.harness === id) core.turnQueue.confirmSignIn(entry.summary.id);
  } else if (probe.auth.state === "signed-out") {
    for (const entry of core.entries.values()) {
      const turn = entry.view?.activeTurnId;
      if (entry.summary.harness === id && turn && core.isBusy(entry, "turn") && recordStop(entry, turn, "Sign-in required"))
        core.publishSummary(entry);
    }
  }
  if (missing !== core.probes.missing.has(id)) {
    if (missing) core.probes.missing.add(id);
    else core.probes.missing.delete(id);
    for (const entry of core.entries.values()) {
      if (entry.summary.harness === id && (isTeamMember(core, entry.summary.id) || core.turnQueue.tracks(entry.summary.id))) core.updateSummary(entry, {}, false);
    }
  }
  const testedVersions = adapter.testedVersions;
  if (!testedVersions) return probe;
  const minimum = probe.installed ? compareRelease(probe.version, testedVersions.minimum) : undefined;
  if (minimum === undefined) return { ...probe, testedVersions };
  const latest = compareRelease(probe.version, testedVersions.latest);
  const versionStatus = minimum < 0 ? "below-minimum" : latest && latest > 0 ? "newer-than-tested" : "tested";
  return { ...probe, testedVersions, versionStatus };
}

export async function recoverySignedIn(core: SessionCore, harness: string) {
  try {
    const probe = await probeHarness(core, harness);
    return isHarnessReady(probe);
  } catch (err) {
    core.log.warn("could not probe harness during recovery", { harness, err: String(err) });
    return false;
  }
}

export async function cliAvailable(core: SessionCore, harness: string) {
  if (!core.harnesses.has(harness)) return false;
  const probe = await probeHarness(core, harness);
  return probe.ready === undefined ? probe.installed : isHarnessReady(probe);
}
