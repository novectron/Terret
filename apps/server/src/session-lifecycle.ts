import { BusyError, type Harness, type HarnessSession, type PersistenceHandle, type SessionConfig } from "@terret/harness-api";
import { ErrorCode, RpcError, hasRunningTurn } from "@terret/protocol";
import { discardClearedCheckpoints, normalizeStreamEvent } from "./session-events.ts";
import { textDeltas } from "./text-deltas.ts";
import { sessionStatus } from "./session-entry.ts";
import type { Entry, SessionCore } from "./session-core.ts";

type LifecycleHost = Pick<SessionCore, "entries" | "repos" | "harnesses" | "toolServers" | "log" | "view" | "apply" |
  "requireNativeHistory" | "checkpoints" | "deliveryJobs" | "updateSummary" | "refreshPresence" | "onActivity" | "turnQueue"> & {
  usesQueue(entry: Entry): boolean;
  taskFolder(entry: Entry): string | undefined;
  pendingStop(id: string): Promise<void> | undefined;
  launchConfig(entry: Entry): SessionConfig;
  resumeConfig(entry: Entry, nativeId: string, folders?: SessionConfig["folders"]): Promise<SessionConfig>;
};

export function openConversation(adapter: Harness, config: SessionConfig, handle?: PersistenceHandle) {
  return handle ? adapter.resumeSession(handle, config) : adapter.createSession(config);
}

export class SessionLifecycle {
  private readonly retiring = new Set<Promise<void>>();
  private readonly closing = new Map<Entry, Promise<void>>();
  private readonly pumps = new WeakMap<Entry, { done: Promise<void>; detach(): void }>();
  private readonly host: LifecycleHost;
  private stopping = false;

  constructor(host: LifecycleHost) { this.host = host; }

  stopStarting() { this.stopping = true; }

  /** Replacing a definition must not dispose the processes still using it. */
  retire(adapter: Harness, disabled: boolean) {
    const pending: Promise<void>[] = [];
    for (const entry of this.host.entries.values()) {
      if (entry.summary.harness !== adapter.id) continue;
      const pump = this.pumps.get(entry);
      if (disabled && entry.live) pending.push(this.closeLive(entry));
      else if (pump) pending.push(pump.done);
    }
    const work = Promise.allSettled(pending).then(() => adapter.dispose())
      .catch(err => this.host.log.warn("could not dispose replaced agent", { harness: adapter.id, err: String(err) }))
      .finally(() => this.retiring.delete(work));
    this.retiring.add(work);
  }

  async drainRetired() { await Promise.all(this.retiring); }

  /** Background work can outlive its parent turn and the last connected window. */
  isIdle(): boolean {
    if (this.closing.size || this.host.deliveryJobs.size) return false;
    for (const e of this.host.entries.values()) {
      if (this.isBusy(e, "delegation") || e.goingOffline || e.historyAction) return false;
    }
    return true;
  }

  isBusy(entry: Entry, scope: "turn" | "live" | "dispatching" | "schedule" | "checkout" | "delegation" | "location" = "live"): boolean {
    const dispatching = () => !!entry.dispatch.starting || this.host.turnQueue.hasReservedTurn(entry.summary.id);
    if (scope === "dispatching") return dispatching();
    const live = entry.live && !entry.live.needsRestart;
    if (live) {
      const view = this.host.view(entry);
      if (view.status !== "closed" && view.status !== "error" && hasRunningTurn(view)) return true;
      if (scope !== "turn" && view.children.some(child => !child.detached && (child.status === "in_progress" || child.stopId))) return true;
    }
    if (scope === "turn" || scope === "live") return false;
    if (dispatching()) return true;
    if (scope === "schedule") return !!(live && entry.live?.tasks?.list?.().some(task => task.working));
    if (scope === "checkout") return !!entry.starting;
    if (entry.starting || entry.dispatch.sends?.size) return true;
    return scope === "location" && !!(this.host.pendingStop(entry.summary.id) || entry.nativeMutation || entry.syncingNative || entry.view?.cliAttached);
  }

  requireIdle(entry: Entry, action: "restoring files" | "rewinding" | "committing"): void {
    if (this.isBusy(entry, "turn")) throw new RpcError(ErrorCode.Conflict, `Stop the running turn before ${action}`);
  }

  matchesConfig(entry: Entry, live: HarnessSession, team: boolean): boolean {
    return entry.launched.team === team && (!team || (!!entry.launched.tools && !live.settings().planMode &&
      (this.host.harnesses.get(entry.summary.harness)?.workspaceGrant !== "launch" || entry.launched.folder === this.host.taskFolder(entry))));
  }

  /** Brings a dormant session back by resuming its native conversation. */
  ensureLive(entry: Entry, team = this.host.usesQueue(entry), restart = false): Promise<HarnessSession> {
    this.host.requireNativeHistory(entry.summary.id);
    if (this.stopping || entry.goingOffline) return Promise.reject(new RpcError(ErrorCode.Conflict, "The session is closing"));
    if (entry.view?.cliAttached) return Promise.reject(new RpcError(ErrorCode.Conflict, "Close the CLI before continuing in Terret."));
    const closing = this.closing.get(entry);
    if (closing) return closing.then(() => this.ensureLive(entry, team, restart));
    if (entry.starting) return entry.starting.then(() => this.ensureLive(entry, team, restart));
    const harness = this.host.harnesses.get(entry.summary.harness);
    if (!harness) return Promise.reject(new RpcError(ErrorCode.Conflict, "This agent is unavailable. You can still read the conversation."));
    const previous = entry.live;
    if (previous && !restart && this.matchesConfig(entry, previous, team) && !(team && previous.needsRestart)) return Promise.resolve(previous);
    // Joining a live session changes who owns its input queue. Finish the old turn before relaunch.
    if (this.isBusy(entry)) return Promise.reject(new BusyError());
    entry.live = null;
    this.host.updateSummary(entry, { status: "starting" }, false);
    return this.launch(entry, { previous }).catch((err) => {
      this.fail(entry, err);
      throw err;
    });
  }

  launch(entry: Entry, { previous, before, handle, folders, confirm }: {
    previous?: HarnessSession | null;
    before?: Promise<unknown>;
    handle?: PersistenceHandle;
    folders?: SessionConfig["folders"];
    confirm?(live: HarnessSession, config: SessionConfig): Promise<void>;
  } = {}): Promise<HarnessSession> {
    if (this.stopping) return Promise.reject(new RpcError(ErrorCode.Conflict, "The server is stopping"));
    const starting = Promise.resolve().then(async () => {
      if (previous) {
        this.host.toolServers.revoke?.(entry.summary.id);
        await previous.close();
      }
      const adapter = this.host.harnesses.get(entry.summary.harness);
      if (!adapter) throw new RpcError(ErrorCode.Conflict, "This agent is unavailable.");
      if (adapter.supportsHttpTools) entry.launched.httpTools = await adapter.supportsHttpTools(entry.summary.cwd);
      if (this.stopping) throw new RpcError(ErrorCode.Conflict, "The server is stopping");
      if (before) await before;
      const { nativeId, harness, cwd } = entry.summary;
      const config = nativeId ? await this.host.resumeConfig(entry, nativeId, folders)
        : { ...this.host.launchConfig(entry), ...(folders && { cwd: folders.cwd, folders }) };
      const live = await openConversation(adapter, config, handle ?? (nativeId ? { nativeId, harness, cwd } : undefined));
      if (confirm) await confirm(live, config);
      return live;
    }).then((live) => {
      entry.live = live;
      entry.starting = null;
      this.pumps.get(entry)?.detach();
      let attached = true;
      const done = this.pump(entry, live, () => attached);
      this.pumps.set(entry, { done, detach: () => { attached = false; } });
      return live;
    });
    entry.starting = starting;
    starting.catch(() => {
      entry.starting = null;
      this.host.toolServers.revoke?.(entry.summary.id);
    });
    return starting;
  }

  closeLive(entry: Entry, reason?: "server-restart"): Promise<void> {
    const pending = this.closing.get(entry);
    if (pending) return pending;
    const closing = Promise.resolve().then(() => this.closeAdapter(entry, reason))
      .finally(() => { this.closing.delete(entry); this.host.onActivity(); });
    this.closing.set(entry, closing);
    return closing;
  }

  private async closeAdapter(entry: Entry, reason?: "server-restart") {
    if (entry.starting) await entry.starting.catch(() => null);
    const live = entry.live, pump = this.pumps.get(entry);
    entry.live = null;
    this.host.toolServers.revoke?.(entry.summary.id);
    try {
      await live?.close(reason);
      await pump?.done;
    } finally {
      // A failed close can leave a stream open. Ignore any later events from that adapter.
      pump?.detach();
      this.pumps.delete(entry);
      this.resolveRequests(entry);
      for (const wake of entry.dispatch.idleWaiters ?? []) wake();
      await this.host.checkpoints.drain(entry.summary.id);
    }
  }

  /** Closing resolves approvals and compactions before the archive or removal is durable. */
  async whileGoingOffline<T>(entries: Entry[], close: () => Promise<T>, reason: NonNullable<Entry["goingOffline"]> = "closing", before?: () => void): Promise<T> {
    if (entries.some(e => e.historyAction)) throw new RpcError(ErrorCode.Conflict, "Wait for the history change to finish");
    if (entries.some(e => e.goingOffline)) throw new RpcError(ErrorCode.Conflict, "The session is closing");
    before?.();
    for (const entry of entries) {
      entry.goingOffline = reason;
      this.host.refreshPresence(entry);
    }
    try {
      const work = close();
      for (const entry of entries) entry.offlineWork = work;
      return await work;
    } finally {
      for (const entry of entries) {
        delete entry.goingOffline;
        delete entry.offlineWork;
        if (this.host.entries.has(entry.summary.id)) this.host.updateSummary(entry, {}, false);
      }
      this.host.onActivity();
    }
  }

  fail(entry: Entry, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    this.host.log.error("session failed to start", { sessionId: entry.summary.id, message });
    this.host.apply(entry, { type: "session.status", status: "error", message });
  }

  private resolveRequests(entry: Entry) {
    for (const request of entry.view?.requests ?? []) this.host.apply(entry, { type: "request.resolved", requestId: request.id });
  }

  private async pump(entry: Entry, live: HarnessSession, attached: () => boolean): Promise<void> {
    const current = () => attached() && (entry.live === live || (!entry.live && !entry.starting));
    const deltas = textDeltas(event => { if (current()) this.host.apply(entry, event); });
    let streamFailed = false;
    try {
      for await (const event of live.events()) {
        if (current()) {
          if (deltas.push(event)) continue;
          deltas.flush();
          const discard = discardClearedCheckpoints(this.host, entry, event);
          if (discard) {
            await discard;
            if (!current()) continue;
          }
          const normalized = normalizeStreamEvent(this.host, entry, event);
          if (normalized) this.host.apply(entry, normalized);
        }
      }
    } catch (err) {
      streamFailed = true;
      this.host.log.error("session event stream failed", { sessionId: entry.summary.id, err: String(err) });
    } finally { deltas.flush(); }
    if (attached() && entry.live === live) {
      this.host.repos.queue.clearSoloTurn(entry.summary.id);
      entry.live = null;
      entry.transcript.compactions?.clear();
      this.host.toolServers.revoke?.(entry.summary.id);
      const turnId = entry.view?.activeTurnId;
      if (streamFailed || turnId) {
        this.resolveRequests(entry);
        if (turnId) this.host.apply(entry, { type: "turn.completed", turnId, outcome: "interrupted", failure: "exit", error: "CLI exited.", durationMs: null });
      }
      if (sessionStatus(entry) !== "closed") this.host.apply(entry, { type: "session.status", status: "idle" });
      this.host.onActivity();
    }
  }

}

export async function withHistoryAction<T>(core: Pick<SessionCore, "refreshPresence" | "onActivity">, entry: Entry, action: "fork" | "rewind" | "commit", run: () => Promise<T>): Promise<T> {
  if (entry.historyAction || entry.goingOffline) throw new RpcError(ErrorCode.Conflict, "The session is already changing");
  entry.historyAction = action;
  if (action !== "fork") core.refreshPresence(entry);
  try {
    return await run();
  } finally {
    delete entry.historyAction;
    if (action !== "fork") core.refreshPresence(entry);
    core.onActivity();
  }
}

export async function disposeSessions(core: SessionCore, updating = false): Promise<void> {
  core.lifecycle.stopStarting();
  core.goals.stop();
  await Promise.allSettled(core.deliveryJobs);
  const settle = async (work: Promise<unknown>[]) => {
    for (const result of await Promise.allSettled(work)) {
      if (result.status === "rejected") core.log.error("session shutdown step failed", { err: String(result.reason) });
    }
  };
  await settle([core.history.stop()]);
  await settle([core.turnQueue.stop(), ...[...core.entries.values()].map(entry => core.lifecycle.closeLive(entry, updating ? undefined : "server-restart"))]);
  await core.lifecycle.drainRetired();
  for (const entry of core.entries.values()) clearTimeout(entry.resetTimer);
  await settle([...core.harnesses.values()].map(async adapter => adapter.dispose()));
  await settle([core.retention.pending ?? Promise.resolve(), core.goals.settled()]);
}

