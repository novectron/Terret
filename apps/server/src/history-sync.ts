import { folderKey, normalizedFolder } from "@terret/platform";
import { nativeSessionPages } from "./native-session-pages.ts";
import { ensureProject } from "./projects.ts";
import { setImmediate as yieldPage } from "node:timers/promises";
import { type Harness, type NativeSessionLookup, type NativeTranscriptIndex } from "@terret/harness-api";
import { ErrorCode, RpcError, type NativeSessionRef, type Project } from "@terret/protocol";
import type { Repos } from "@terret/store";
import { bounded, CALL_MS, FOLDER_MS, HistoryPolicy } from "./history-policy.ts";
import type { Logger } from "./log.ts";

const BATCH = 50;
const INVENTORY_MS = 15 * 60_000;

type ReconcileOutcome = "applied" | "ineligible" | "retryable";

type Options = {
  repos: Repos; harnesses: Harness[]; dataDir: string; chatsDir: string; log: Logger;
  recoverLocations(): Promise<void> | undefined;
  revision(): number;
  reconcile(id: string, result: NativeSessionLookup, revision: number, signal: AbortSignal): Promise<ReconcileOutcome>;
  pushPending(id: string, revision: number, signal: AbortSignal): Promise<ReconcileOutcome>;
  changed(): void;
  statusChanged(): void;
};

type Pass = {
  signal: AbortSignal; folders: HistoryPolicy; revision: number; projects: Map<string, Project>;
  counts: Map<string, { failureCount: number; readFailureCount: number }>;
  background: boolean;
  changed: boolean;
};
type Failure = { harness: string; message: string; err: string; cwd?: string; id?: string; archived?: boolean | "all" };
type CheckOutcome = "checked" | "ineligible" | "retryable";

export class NativeHistoryWriteError extends Error {}

type Coverage = { newest: number; lastFull: number };

export class HistorySync {
  private readonly opts: Options;
  private readonly watermarks = new Map<string, Coverage>();
  private readonly startupChecks = new Map<string, Map<string, string>>();
  private active?: AbortController;
  private running?: Promise<void>;
  private unavailableHarnesses = new Set<string>();
  private readonly deletedDuringScan = new Set<string>();
  private readonly opening = new Map<string, Promise<void>>();

  constructor(opts: Options) { this.opts = opts; }
  get enabled() { return !!this.active; }

  get unavailable() {
    return this.opts.harnesses.filter(h => this.unavailableHarnesses.has(h.id)).map(h => h.displayName);
  }

  /** A list page already in flight can still contain a conversation the CLI just deleted. */
  forgetDeleted(harness: string, nativeId: string) {
    if (this.running) this.deletedDuringScan.add(`${harness}/${nativeId}`);
    this.opts.repos.native.drop(harness, nativeId);
  }

  setEnabled(enabled: boolean) {
    if (enabled === this.enabled) return;
    this.active?.abort();
    this.active = enabled ? new AbortController() : undefined;
    this.watermarks.clear();
    this.startupChecks.clear();
    this.opts.changed();
    if (enabled) {
      // If toggled back on during a read, start a fresh inventory after the canceled pass unwinds.
      if (this.running) void this.running.then(() => this.run(true));
      else void this.run(true);
    }
  }

  async stop() {
    this.setEnabled(false);
    await Promise.allSettled([this.running, ...this.opening.values()]);
  }

  private pass(signal: AbortSignal, background = false): Pass {
    return { signal, folders: new HistoryPolicy(this.opts.dataDir, this.opts.chatsDir), revision: this.opts.revision(),
      projects: new Map(this.opts.repos.projects.listProjects().map(p => [folderKey(p.path), p])),
      counts: new Map(), background, changed: false };
  }

  run(startup = false): Promise<void> {
    if (!this.active) return Promise.resolve();
    if (this.running) return this.running;
    const startedAt = Date.now(), start = performance.now();
    const pass = this.pass(this.active.signal, true);
    const scan = () => Promise.all(this.opts.harnesses.map(async h => {
      const start = performance.now();
      try { await this.scan(h, pass, startup); }
      catch (err) { this.failed(pass, h.id, "native history sync failed", err); }
      return { harness: h.id, durationMs: Math.round(performance.now() - start),
        ...(pass.counts.get(h.id) ?? { failureCount: 0, readFailureCount: 0 }) };
    }));
    const recovery = this.opts.recoverLocations();
    this.running = (recovery ? recovery.then(scan) : scan()).then(harnesses => {
      if (pass.signal.aborted) return;
      const summary = { startedAt, durationMs: Math.round(performance.now() - start), harnesses };
      this.unavailableHarnesses = new Set(harnesses.filter(h => h.readFailureCount > 0).map(h => h.harness));
      this.opts.log.info("native history sync completed", summary);
      this.opts.statusChanged();
      if (pass.changed) this.opts.changed();
    }).finally(() => { this.deletedDuringScan.clear(); this.running = undefined; });
    return this.running;
  }

  private failed(pass: Pass, harness: string, message: string, err: unknown, details?: Pick<Failure, "cwd" | "id" | "archived">) {
    if (pass.signal.aborted) return;
    const failure = { harness, err: String(err), ...details };
    if (!pass.background) {
      this.opts.log.warn(message, failure);
      return;
    }
    const counts = pass.counts.get(harness) ?? { failureCount: 0, readFailureCount: 0 };
    counts.failureCount++;
    if (message !== "native history edit pending") counts.readFailureCount++;
    pass.counts.set(harness, counts);
  }

  private readable(h: Harness, cwd: string, pass: Pass, signal = pass.signal, verify = false) {
    return pass.folders.readable(cwd, signal, err => this.failed(pass, h.id, "native history folder unavailable", err, { cwd }), verify);
  }

  /** Opening a Terret-originated session checks its id without waiting for the next list. */
  onOpen(id: string): Promise<void> {
    const { repos } = this.opts;
    const row = this.active && repos.sessions.getSession(id);
    if (!this.active || !row?.nativeId || repos.teams.getTeamMember(id) || repos.native.get(row.harness, row.nativeId) || !repos.items.hasAgentReply(id)) return Promise.resolve();
    const h = this.opts.harnesses.find(h => h.id === row.harness);
    if (!h) return Promise.resolve();
    const existing = this.opening.get(id);
    if (existing) return existing;
    const pass = this.pass(this.active.signal);
    const nativeId = row.nativeId;
    const check = pass.folders.within(row.cwd, pass.signal, s => this.check(h, nativeId, row.cwd, pass, s)).catch(err => {
      if (!pass.signal.aborted) this.opts.log.warn("native history check failed", { id, err: String(err) });
    }).finally(() => this.opening.delete(id));
    this.opening.set(id, check);
    return check;
  }

  async readForImport(h: Harness, nativeId: string, cwd: string) {
    const read = h.history?.read?.bind(h.history);
    if (!read) throw new RpcError(ErrorCode.Conflict, "This CLI cannot import conversations.");
    const saved = this.opts.repos.native.get(h.id, nativeId);
    return bounded(undefined, FOLDER_MS, async signal => {
      const history = await read({ nativeId, cwd });
      signal.throwIfAborted();
      if (history.items.length || history.confirmedEmpty) return history;
      const result = await bounded(signal, CALL_MS, s => h.history?.lookup?.(nativeId, s, undefined, cwd) ?? Promise.resolve(undefined));
      if (result?.state === "gone" && await new HistoryPolicy(this.opts.dataDir, this.opts.chatsDir).readable(cwd, signal)) {
        const { native } = this.opts.repos;
        const current = native.get(h.id, nativeId);
        if (saved?.removedAt === null && current?.removedAt === null && saved.updatedAt === current.updatedAt &&
            folderKey(current.cwd) === folderKey(cwd) && !native.sessionId(h.id, nativeId) && native.drop(h.id, nativeId)) this.opts.changed();
        throw new RpcError(ErrorCode.NotFound, "The CLI conversation is no longer available.");
      }
      throw new RpcError(ErrorCode.Conflict, "The CLI could not confirm an empty conversation. Its messages could not be imported.");
    });
  }

  private async scan(h: Harness, pass: Pass, startup: boolean) {
    if (!h.history?.list) return;
    const seen = new Set<string>();
    const coverage = new Map<boolean, number>();
    const partitions = h.archiveListing === "combined" ? ["all" as const] : [false, true];
    for (const archived of partitions) {
      try {
        const floor = await this.scanList(h, archived, pass, seen);
        if (archived !== true) coverage.set(false, floor);
        if (archived !== false) coverage.set(true, floor);
      } catch (err) {
        if (pass.signal.aborted) return;
        this.failed(pass, h.id, "native session list unavailable", err, { archived });
      }
    }
    const { repos } = this.opts;
    const checks = new Map<string, { nativeId: string; cwd: string }[]>();
    const add = (nativeId: string, cwd: string) => {
      const key = folderKey(cwd), group = checks.get(key) ?? [];
      group.push({ nativeId, cwd });
      checks.set(key, group);
    };
    if (coverage.size === 2) {
      for (const row of repos.native.candidates(h.id)) {
        if (!seen.has(row.nativeId) && row.updatedAt > coverage.get(!!row.archived)!) add(row.nativeId, row.cwd);
      }
    }
    // A large folder may exhaust its time budget on startup. Finish its remaining ids on later
    // passes, without rechecking Terret sessions that already had their startup check.
    if (startup) this.startupChecks.set(h.id, new Map(repos.native.unlistedSessions(h.id).map(row => [row.nativeId, row.cwd])));
    const pending = this.startupChecks.get(h.id);
    if (pending) for (const [id, cwd] of pending) add(id, cwd);
    // Give the shared directory walk its own budget before the per-folder and per-id timers start.
    const index = checks.size && h.history?.index
      ? await bounded(pass.signal, FOLDER_MS, s => h.history!.index!(s)).catch(err => {
        this.failed(pass, h.id, "native transcript index unavailable", err);
        return () => undefined;
      })
      : undefined;
    for (const group of checks.values()) {
      pass.signal.throwIfAborted();
      await pass.folders.within(group[0]!.cwd, pass.signal, async signal => {
        for (const { nativeId, cwd } of group) {
          signal.throwIfAborted();
          const outcome = await this.check(h, nativeId, cwd, pass, signal, index);
          if (outcome !== "retryable") pending?.delete(nativeId);
          await yieldPage();
        }
      }).catch(err => this.failed(pass, h.id, "native history folder unavailable", err, { cwd: group[0]!.cwd }));
    }
    if (!startup) {
      // An edit can predate the first saved reply or fail on an unlisted Terret session.
      // Retry only that write, without treating its absence from a list as a disappearance.
      for (const row of repos.native.pendingWrites(h.id)) {
        pass.signal.throwIfAborted();
        if (seen.has(row.nativeId) && repos.native.get(h.id, row.nativeId)) continue;
        if (!repos.items.hasAgentReply(row.id) || !await this.readable(h, row.cwd, pass)) continue;
        await pass.folders.within(row.cwd, pass.signal, s =>
          bounded(s, CALL_MS, signal => this.opts.pushPending(row.id, pass.revision, signal)))
          .catch(err => this.failed(pass, h.id, "native history edit pending", err, { id: row.id }));
        await yieldPage();
      }
    }
  }

  private async scanList(h: Harness, archived: boolean | "all", pass: Pass, seen: Set<string>) {
    const key = h.id + "/" + archived;
    const previous = this.watermarks.get(key);
    const incremental = previous && Date.now() - previous.lastFull < INVENTORY_MS;
    const signal = pass.signal;
    let newest = -Infinity, floor = -Infinity, count = 0;
    for await (const page of nativeSessionPages(h, { archived, signal }, this.opts.log, CALL_MS)) {
      for (let i = 0; i < page.length; i += BATCH) {
        signal.throwIfAborted();
        const batch = page.slice(i, i + BATCH);
        for (const ref of batch) { seen.add(ref.nativeId); newest = Math.max(newest, ref.updatedAt); }
        await this.acceptPage(h, batch, pass);
        await yieldPage();
      }
      // Read past a short first page before using its boundary to stop an incremental inventory.
      const oldest = page.at(-1)?.updatedAt;
      count++;
      if ((count > 1 || page.length >= BATCH) && incremental && oldest !== undefined && oldest < previous.newest) { floor = oldest; break; }
    }
    this.watermarks.set(key, { newest, lastFull: incremental ? previous.lastFull : Date.now() });
    return floor;
  }

  private async acceptPage(h: Harness, refs: NativeSessionRef[], pass: Pass) {
    const { repos } = this.opts;
    const entries = await Promise.all(refs.map(async ref => {
      const location = repos.native.location(h.id, ref.nativeId);
      const cwd = location ?? ref.cwd;
      if (!cwd) return;
      const known = repos.native.get(h.id, ref.nativeId);
      const id = repos.native.sessionId(h.id, ref.nativeId);
      const row = id ? repos.sessions.getSession(id) : undefined;
      const policy = await pass.folders.evaluate({ ...ref, cwd, known: !!known, located: !!location,
        projectId: row?.projectId ?? known?.projectId, nativeGone: row?.nativeGone },
        pass.signal, { discoveryOnly: true, failed: err => this.failed(pass, h.id, "native history folder unavailable", err, { cwd }) });
      return { ref: { ...ref, cwd }, location, policy };
    }));
    pass.signal.throwIfAborted();
    const mirrors: { id: string; ref: NativeSessionRef }[] = [];
    repos.transaction(() => {
      for (const entry of entries) {
        if (!entry?.policy.reconcile) continue;
        const { ref, location, policy } = entry;
        if (repos.native.location(h.id, ref.nativeId) !== location) continue;
        const id = repos.native.sessionId(h.id, ref.nativeId);
        if (id && repos.teams.getTeamMember(id)) continue;
        if (policy.listable) this.saveListed(h.id, ref, pass);
        if (id) mirrors.push({ id, ref });
      }
    });
    for (const { id, ref } of mirrors) {
      pass.signal.throwIfAborted();
      await pass.folders.within(ref.cwd!, pass.signal, signal => this.mirror(h.id, id, { state: "present", ref }, pass, signal))
        .catch(err => this.failed(pass, h.id, "native history folder unavailable", err, { cwd: ref.cwd! }));
    }
  }

  private saveListed(harness: string, ref: NativeSessionRef, pass: Pass) {
    if (this.deletedDuringScan.has(`${harness}/${ref.nativeId}`)) return;
    const { repos } = this.opts;
    const old = repos.native.get(harness, ref.nativeId);
    if (old?.removedAt != null) {
      if (ref.updatedAt <= Math.max(old.updatedAt, old.removedAt)) return;
      // Rename and archive can also touch the rollout. Keep the removal when those explain the newer date.
      if (old.customTitle !== ref.customTitle || old.archived !== ref.archived) {
        if (repos.native.save({ ...old, title: ref.title, customTitle: ref.customTitle, archived: ref.archived, updatedAt: ref.updatedAt })) pass.changed = true;
        return;
      }
    }
    const cwd = normalizedFolder(ref.cwd!), key = folderKey(cwd);
    let project = pass.projects.get(key);
    if (!project || !repos.projects.getProject(project.id)) {
      const ensured = ensureProject(repos, cwd, { discovered: true });
      project = ensured.project;
      if (ensured.created) pass.changed = true;
      pass.projects.set(key, project);
    }
    if (repos.native.save({ ...ref, title: ref.customTitle || ref.title, harness, cwd, projectId: project.id, removedAt: null })) pass.changed = true;
  }

  private async mirror(harness: string, id: string, result: NativeSessionLookup, pass: Pass, signal: AbortSignal) {
    return bounded(signal, CALL_MS, s => this.opts.reconcile(id, result, pass.revision, s)).catch(err => {
      if (!signal.aborted) this.failed(pass, harness, err instanceof NativeHistoryWriteError ? "native history edit pending" : "native session reconciliation failed", err, { id });
      return "retryable" as const;
    });
  }

  private async check(h: Harness, nativeId: string, cwd: string, pass: Pass, signal: AbortSignal, index?: NativeTranscriptIndex): Promise<CheckOutcome> {
    const { repos } = this.opts;
    const id = repos.native.sessionId(h.id, nativeId);
    const before = repos.native.get(h.id, nativeId);
    const location = repos.native.location(h.id, nativeId);
    cwd = location ?? cwd;
    if (!h.history?.lookup || (!id && !before)) return "ineligible";
    if (id && (repos.teams.getTeamMember(id) || !repos.items.hasAgentReply(id))) return "ineligible";
    if (!await this.readable(h, cwd, pass, signal)) return "retryable";
    const result = await bounded(signal, CALL_MS, s => location
      ? h.history!.lookup!(nativeId, s, index, location)
      : h.history!.lookup!(nativeId, s, index)).catch(err => {
      if (!signal.aborted) this.failed(pass, h.id, "native history check failed", err, { id: nativeId, cwd });
      return { state: "unknown" } as const;
    });
    if (signal.aborted || result.state === "unknown") return "retryable";
    if (result.state === "present" && result.ref && result.ref.nativeId !== nativeId) return "retryable";
    if (result.state === "gone" && !await this.readable(h, cwd, pass, signal, true)) return "retryable";
    if (signal.aborted) return "retryable";
    // The folder, membership or native id can change while the CLI is reading.
    if (repos.native.sessionId(h.id, nativeId) !== id || id && repos.teams.getTeamMember(id) ||
      repos.native.location(h.id, nativeId) !== location) return "retryable";
    const now = repos.native.get(h.id, nativeId);
    if (before?.removedAt !== now?.removedAt || before?.updatedAt !== now?.updatedAt) return "retryable";
    if (id) {
      const outcome = await this.mirror(h.id, id, result, pass, signal);
      if (outcome !== "applied") return outcome;
    }
    if (signal.aborted) return "retryable";
    const entry = repos.native.get(h.id, nativeId);
    if (!entry) {
      if (before) pass.changed = true;
      return "checked";
    }
    if (result.state === "gone") {
      if ((!id || repos.sessions.getSession(id)?.nativeGone) && repos.native.drop(h.id, nativeId)) pass.changed = true;
    } else if (result.state === "present" && result.ref && result.ref.archived !== null) {
      const target = location ?? result.ref.cwd;
      if (!target) return "checked";
      const policy = await pass.folders.evaluate({ ...result.ref, cwd: target, known: true, located: !!location,
        archived: result.ref.archived, projectId: entry.projectId }, signal, { discoveryOnly: true,
        failed: err => this.failed(pass, h.id, "native history folder unavailable", err, { cwd: target }) });
      if (policy.listable && !signal.aborted && repos.native.location(h.id, nativeId) === location) {
        this.saveListed(h.id, { ...result.ref, cwd: target, archived: result.ref.archived }, pass);
      }
    }
    return "checked";
  }
}
