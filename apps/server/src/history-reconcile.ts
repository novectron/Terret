import { isTeamMember } from "./session-membership.ts";
import { folderKey } from "@terret/platform";
import { nativeSessionPages } from "./native-session-pages.ts";
import { newSessionRow } from "./session-row.ts";
import type { Entry, SessionCore } from "./session-core.ts";
import * as projects from "./projects.ts";
import { harness as getHarness } from "./harness-registry.ts";
import { randomUUID } from "node:crypto";
import { type Harness, type NativeSessionLookup } from "@terret/harness-api";
import { emptyView, ErrorCode, RpcError, type NativeSessionRef, type Project, type SessionSettings, type SessionSummary } from "@terret/protocol";
import type { Repos } from "@terret/store";
import { HistorySync, NativeHistoryWriteError } from "./history-sync.ts";
import type { Logger } from "./log.ts";
import { shortTitle } from "./session-title.ts";

type NativeEdit = { title: string } | { archived: boolean };

export type NativeSessionState = {
  goingOffline?: "closing" | "deleting" | "handoff" | "workspace";
  locatingNative?: boolean;
  /** Concurrent menu actions must reach the CLI in the order their local changes were saved. */
  nativeMutation?: Promise<void>;
  nativeRevision?: number;
  syncingNative?: boolean;
};

export class HistoryReconciler {
  readonly sync: HistorySync;
  private nativeRevision = 0;
  private readonly repos: Repos;
  private readonly log: Logger;
  private readonly sessions: SessionCore;

  constructor(opts: {
    repos: Repos; log: Logger; harnesses: Harness[]; dataDir: string; chatsDir: string;
    recoverLocations(): Promise<void> | undefined; changed(): void; statusChanged(): void;
  }, sessions: SessionCore) {
    this.repos = opts.repos;
    this.log = opts.log;
    this.sessions = sessions;
    this.sync = new HistorySync({
      ...opts,
      revision: () => this.nativeRevision,
      reconcile: (id, result, revision, signal) => this.withNativeSync(id, revision, signal,
        (entry, current) => this.reconcileNative(entry, result, current, signal)),
      pushPending: (id, revision, signal) => this.withNativeSync(id, revision, signal,
        (entry, current) => this.pushPendingNative(entry, current, signal)),
    });
  }

  invalidate(entry: Entry) {
    entry.nativeRevision = ++this.nativeRevision;
  }

  commitNativeHistory(entry: Entry, change: NativeEdit, check?: () => void) {
    const { id, nativeId } = entry.summary;
    if (this.sessions.entries.get(id) !== entry) throw new RpcError(ErrorCode.NotFound, "Unknown session");
    if (entry.goingOffline === "deleting") throw new RpcError(ErrorCode.Conflict, "The conversation is being deleted");
    if (entry.locatingNative) throw new RpcError(ErrorCode.Conflict, "The conversation is being located");
    const patch = { ...change, ...("title" in change && { titleChosen: true }), updatedAt: Date.now() };
    const history = this.sessions.harnesses.get(entry.summary.harness)?.history;
    const writable = "title" in change ? history?.rename : history?.archive;
    this.repos.transaction(() => {
      check?.();
      if (writable) this.repos.native.edited(id, "title" in change ? "title" : "archived");
      this.repos.sessions.updateSession(id, patch);
    });
    this.invalidate(entry);
    this.sessions.updateSummary(entry, patch, false, false);
    return async () => {
      if (writable && nativeId && !entry.summary.nativeGone && this.repos.items.hasAgentReply(id)) await this.writeNative(entry, change);
    };
  }

  async deleteNative(entry: Entry): Promise<void> {
    const { harness, nativeId, cwd, nativeGone } = entry.summary;
    const adapter = getHarness(this.sessions, harness);
    if (!nativeId || nativeGone) throw new RpcError(ErrorCode.Conflict, `There is no saved ${adapter.displayName} conversation to delete. Terret kept its copy.`);
    if (!adapter.history?.delete) throw new RpcError(ErrorCode.Conflict, `${adapter.displayName} does not support deleting conversations. Terret kept its copy.`);
    try {
      await adapter.history?.delete({ harness, nativeId, cwd: entry.summary.settings.transcriptCwd ?? cwd });
    } catch (err) {
      throw new RpcError(ErrorCode.Conflict, `${adapter.displayName} could not finish deleting the conversation. Terret kept its copy. ${err instanceof Error ? err.message : String(err)}`);
    }
    // If local worktree cleanup fails afterward, the saved transcript can still be read and removed.
    this.invalidate(entry);
    this.repos.transaction(() => {
      this.sync.forgetDeleted(harness, nativeId);
    });
    this.markNativeGone(entry);
  }

  private markNativeGone(entry: Entry) {
    this.sessions.updateSummary(entry, { nativeGone: true }, false);
    if (isTeamMember(this.sessions, entry.summary.id)) return;
    for (const item of this.sessions.view(entry).items) {
      if (item.kind !== "question" || item.delivery === "answered" || item.delivery === "closed") continue;
      this.sessions.apply(entry, { type: "item.updated", item: { ...item, delivery: "closed", detail: "The CLI conversation is no longer available." } });
      if (item.delivery === "queued" && item.queueId) this.sessions.turnQueue.removeMessage(entry.summary.id, item.queueId);
    }
  }

  private async writeNative(entry: Entry, change: NativeEdit, sync?: AbortSignal): Promise<void> {
    const { id, harness, nativeId, cwd } = entry.summary;
    if (!nativeId) return;
    const handle = { harness, nativeId, cwd: entry.summary.settings.transcriptCwd ?? cwd };
    const operation = "title" in change ? "rename" : change.archived ? "archive" : "restore";
    const mutation = (entry.nativeMutation ?? Promise.resolve()).then(async () => {
      if (sync?.aborted || entry.summary.nativeId !== nativeId || sync && this.repos.teams.getTeamMember(id)) return;
      const adapter = getHarness(this.sessions, harness);
      const write = "title" in change ? adapter.history?.rename?.(handle, change.title) : adapter.history?.archive?.(handle, change.archived);
      if (!write) throw new Error("Unsupported native history operation");
      await write;
      if (sync?.aborted || this.sessions.entries.get(id) !== entry || entry.summary.nativeId !== nativeId) return;
      const matches = "title" in change ? entry.summary.title === change.title : entry.summary.archived === change.archived;
      if (matches) this.repos.native.acknowledge(id, "title" in change ? "title" : "archived", !!sync);
    }).catch(err => {
      const detail = err instanceof Error ? err.message : String(err);
      if (!sync) this.log.warn("native session " + operation + " failed", { sessionId: id, harness, nativeId, err: String(err) });
      throw new NativeHistoryWriteError("Native session " + operation + " is pending. " + detail, { cause: err });
    });
    const settled = mutation.then(() => {}, () => {});
    entry.nativeMutation = settled;
    try { await mutation; } finally {
      if (!sync) this.invalidate(entry);
      if (entry.nativeMutation === settled) delete entry.nativeMutation;
    }
  }

  /** A list or open-time read that overlapped a native write cannot undo that write. */
  private async withNativeSync(id: string, revision: number, signal: AbortSignal,
    apply: (entry: Entry, current: () => boolean) => Promise<void>) {
    const entry = this.sessions.entries.get(id);
    if (!entry || this.repos.teams.getTeamMember(id) || !this.repos.items.hasAgentReply(id)) return "ineligible" as const;
    if (entry.syncingNative) return "retryable" as const;
    const current = () => !signal.aborted && this.sessions.entries.get(id) === entry && !this.repos.teams.getTeamMember(id)
      && (entry.nativeRevision ?? 0) <= revision && !entry.nativeMutation && !entry.goingOffline && !entry.historyAction;
    if (!current()) return "retryable" as const;
    entry.syncingNative = true;
    try {
      await apply(entry, current);
      return current() ? "applied" as const : "retryable" as const;
    } finally {
      delete entry.syncingNative;
      this.invalidate(entry);
    }
  }

  private async pushPendingNative(entry: Entry, current: () => boolean, signal: AbortSignal) {
    if (entry.summary.nativeGone) return;
    const state = this.repos.native.state(entry.summary.id);
    if (state.titlePending && entry.summary.titleChosen) await this.writeNative(entry, { title: entry.summary.title }, signal);
    if (state.archivePending && current()) await this.writeNative(entry, { archived: entry.summary.archived }, signal);
  }

  private async reconcileNative(entry: Entry, result: NativeSessionLookup, current: () => boolean, signal: AbortSignal) {
    const { id } = entry.summary;
    if (result.state === "unknown") return;
    if (result.state === "gone") {
      if (!entry.summary.nativeGone && this.repos.items.hasAgentReply(id)) {
        this.repos.transaction(() => {
          if (entry.summary.nativeId) this.repos.native.drop(entry.summary.harness, entry.summary.nativeId);
        });
        this.markNativeGone(entry);
        await this.closeDormantMirror(entry);
      }
      return;
    }
    if (entry.summary.nativeGone) this.sessions.updateSummary(entry, { nativeGone: undefined }, false);
    if (!this.repos.items.hasAgentReply(id)) return;
    const state = this.repos.native.state(id);
    const ref = result.ref;
    if (!ref) {
      // An existence-only lookup cannot supply a name.
      if (entry.summary.titleChosen && !state.titleSynced) await this.writeNative(entry, { title: entry.summary.title }, signal);
      if (current() && !state.archiveSynced) await this.writeNative(entry, { archived: entry.summary.archived }, signal);
      return;
    }
    if (ref.updatedAt > entry.summary.updatedAt) this.sessions.updateSummary(entry, { updatedAt: ref.updatedAt }, false);
    const { title, titleChosen } = entry.summary;
    if (titleChosen && (!state.titleSynced || !ref.customTitle) && title !== ref.customTitle) {
      await this.writeNative(entry, { title }, signal);
    } else {
      if (ref.customTitle && (ref.customTitle !== title || !titleChosen)) this.sessions.updateSummary(entry, { title: ref.customTitle, titleChosen: true }, false);
      if (!state.titleSynced) this.repos.native.acknowledge(id, "title", true);
    }
    if (!current()) return;
    const archived = entry.summary.archived;
    if (!state.archiveSynced && archived !== ref.archived) {
      await this.writeNative(entry, { archived }, signal);
    } else if (!state.archiveSynced) {
      this.repos.native.acknowledge(id, "archived", true);
    } else if (ref.archived !== null && ref.archived !== archived) {
      this.sessions.updateSummary(entry, { archived: ref.archived }, false);
      if (ref.archived) await this.closeDormantMirror(entry);
    }
  }

  private async closeDormantMirror(entry: Entry) {
    if (!entry.live || this.sessions.isBusy(entry, "delegation")) return;
    await this.sessions.lifecycle.whileGoingOffline([entry], () => this.sessions.lifecycle.closeLive(entry));
  }

  /** Adds a conversation from the CLI's own history; continuing it resumes the native session. */
  async importNative(projectId: string, harnessId: string, nativeId: string, target?: { cwd: string; catalog: ReturnType<Repos["native"]["get"]> }): Promise<SessionSummary> {
    const catalog = target ? target.catalog : this.repos.native.get(harnessId, nativeId);
    const removedAt = catalog?.removedAt ?? null;
    const project = projects.projectForSession(this.sessions, projectId, removedAt !== null && catalog?.projectId === projectId);
    const existingId = this.repos.native.sessionId(harnessId, nativeId);
    const existing = existingId && this.sessions.entries.get(existingId);
    if (existing) {
      if (existing.goingOffline === "deleting") throw new RpcError(ErrorCode.Conflict, "The conversation is being deleted");
      if (existing.summary.archived && !existing.summary.nativeGone) {
        if (this.sync.enabled) await this.commitNativeHistory(existing, { archived: false })();
        else this.sessions.updateSummary(existing, { archived: false }, true);
      }
      return this.sessions.publicSummary(existing);
    }
    const harness = getHarness(this.sessions, harnessId);
    // The CLI's interactive list may never have contained a Terret-created conversation.
    if (catalog && (removedAt !== null || this.repos.native.location(harnessId, nativeId)) &&
      (!catalog.projectId || catalog.projectId === projectId)) {
      return this.importRef(project, harness, catalog, false, removedAt, target?.cwd);
    }
    let ref: NativeSessionRef | undefined;
    for await (const page of nativeSessionPages(harness, { cwd: project.path }, this.log)) {
      ref = page.find(r => r.nativeId === nativeId);
      if (ref) break;
    }
    if (!ref) throw new RpcError(ErrorCode.NotFound, "That conversation was not found in the CLI's history");
    return this.importRef(project, harness, ref, false, removedAt, target?.cwd);
  }

  async syncedConversations() {
    if (!this.sync.enabled) return [];
    const needsTrust = projects.folderTrustCheck(this.sessions);
    return Promise.all(this.repos.native.list().filter(row => !row.projectId || !this.sessions.removingProjects.has(row.projectId)).map(async row => ({
      ...row, needsTrust: !row.sessionId && await needsTrust(row.cwd) || undefined,
    })));
  }

  async openSynced(harnessId: string, nativeId: string, includeHidden = false,
    native = this.repos.native.get(harnessId, nativeId)): Promise<SessionSummary> {
    const project = native?.projectId && projects.projectForSession(this.sessions, native.projectId, true);
    if (!this.sync.enabled || !native || !project || (project.hidden && !includeHidden) || native.removedAt !== null) {
      throw new RpcError(ErrorCode.NotFound, "That conversation is no longer in the synced list");
    }
    const id = this.repos.native.sessionId(harnessId, nativeId);
    if (id) return this.sessions.publicSummary(this.sessions.entry(id));
    return this.importRef(project, getHarness(this.sessions, harnessId), native, true);
  }

  private async importRef(project: Project, harness: Harness,
    ref: Pick<NativeSessionRef, "nativeId" | "cwd" | "title" | "customTitle" | "createdAt" | "updatedAt" | "archived">,
    synced: boolean, removedAt: number | null = null, trustedCwd?: string) {
    const { nativeId } = ref, harnessId = harness.id, projectId = project.id;
    const cwd = ref.cwd ?? project.path;
    if (!trustedCwd || folderKey(trustedCwd) !== folderKey(cwd)) await projects.requireAddedFolder(this.sessions, cwd);
    const { items, turnCompletions } = await this.sync.readForImport(harness, nativeId, cwd);
    const current = projects.projectForSession(this.sessions, projectId, removedAt !== null);
    const catalog = this.repos.native.get(harnessId, nativeId);
    if ((removedAt !== null && !catalog) || (catalog?.removedAt != null && catalog.removedAt !== removedAt)) {
      throw new RpcError(ErrorCode.Conflict, "The conversation was removed while opening it");
    }
    if (synced) {
      if (!this.sync.enabled || catalog?.projectId !== projectId || catalog.removedAt !== null || folderKey(catalog.cwd) !== folderKey(cwd) || (current.hidden && !project.hidden)) {
        throw new RpcError(ErrorCode.Conflict, "The synced conversation changed while opening it");
      }
      ref = catalog;
    } else if (removedAt !== null && catalog) {
      if (catalog.cwd !== cwd || (current.hidden && !project.hidden)) {
        throw new RpcError(ErrorCode.Conflict, "The conversation's folder changed while bringing it back");
      }
      // The CLI can rename or archive a removed conversation while its messages are being read.
      ref = catalog;
    }
    // Another window can finish importing this history while its pages are being read.
    const concurrent = this.repos.native.sessionId(harnessId, nativeId);
    if (concurrent) return this.sessions.publicSummary(this.sessions.entry(concurrent));
    const settings: SessionSettings = { model: null, effort: null, mode: harness.defaultPermission, planMode: false };
    const row = newSessionRow({
      id: randomUUID(),
      projectId,
      harness: harnessId,
      nativeId,
      cwd,
      title: ref.customTitle || shortTitle(ref.title),
      titleChosen: !!ref.customTitle,
      settings,
      createdAt: ref.createdAt ?? ref.updatedAt,
      updatedAt: synced ? ref.updatedAt : Date.now(),
      archived: ref.archived,
    });
    this.repos.transaction(() => {
      this.repos.sessions.insertSession(row);
      for (const item of items) this.repos.items.upsertItem(row.id, item.id, item.turnId, item);
      for (const [turnId, completion] of Object.entries(turnCompletions ?? {})) this.repos.items.saveTurnCompletion(row.id, turnId, completion);
      if (synced) {
        this.repos.native.acknowledge(row.id, "title", true);
        this.repos.native.acknowledge(row.id, "archived", true);
      } else if (catalog?.removedAt != null) {
        this.repos.native.bringBack(harnessId, nativeId, projectId);
        if (current.hidden) this.repos.projects.setProjectVisibility(projectId, current.pinned, false);
      }
    });
    const entry = this.sessions.register(this.repos.sessions.getSession(row.id)!, { ...emptyView(settings), items, turnCompletions });
    const summary = this.sessions.publishSummary(entry);
    if (removedAt !== null) projects.projectsChanged(this.sessions, true);
    else if (catalog) this.sessions.notifyAll("nativeSessions.changed", {});
    return summary;
  }
}
