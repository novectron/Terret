import { isTeamMember } from "./session-membership.ts";
import { folderKey } from "@terret/platform";
import { randomUUID } from "node:crypto";
import { BusyError } from "@terret/harness-api";
import { realpath } from "node:fs/promises";
import { ErrorCode, RpcError, type SessionSummary } from "@terret/protocol";
import type { PendingNativeLocation, Repos } from "@terret/store";
import { absoluteFolder, bounded, CALL_MS, HistoryPolicy, historyKey } from "./history-policy.ts";
import type { Logger } from "./log.ts";
import { storedLaunchSettings } from "./session-entry.ts";
import type { SessionCore } from "./session-core.ts";
import * as registry from "./harness-registry.ts";
import * as projects from "./projects.ts";

// The store serializes the receipt's entry as JSON, including the original transcript folder.
type LocationMove = PendingNativeLocation & { entry: PendingNativeLocation["entry"] & { transcriptCwd: string } };

/** Persist the intended destination before a native copy. The commit leaves a cleanup receipt. */
export class HistoryLocation {
  private readonly sessions: SessionCore;
  private readonly repos: Repos;
  private readonly policy: () => HistoryPolicy;
  private readonly log: Logger;
  private readonly moving = new Set<string>();

  constructor(sessions: SessionCore, repos: Repos, dataDir: string, chatsDir: string, log: Logger) {
    this.sessions = sessions;
    this.repos = repos;
    this.policy = () => new HistoryPolicy(dataDir, chatsDir);
    this.log = log;
  }

  async locate(harness: string, nativeId: string, previousCwd: string, requested: string) {
    const adapter = registry.harness(this.sessions, harness);
    if (!adapter.nativeLocation?.locate) throw new RpcError(ErrorCode.Conflict, "This CLI does not support locating conversations");
    const policy = this.policy();
    const cwd = absoluteFolder(requested) && await bounded(undefined, CALL_MS, () => realpath(requested)).catch(() => undefined);
    if (!cwd || policy.privateChat(cwd) || !await policy.readable(cwd)) {
      throw new RpcError(ErrorCode.InvalidParams, "Choose an existing, readable folder");
    }
    await projects.requireAddedFolder(this.sessions, cwd);
    await this.withMove(harness, nativeId, () => this.withNativeLocation(harness, nativeId, async () => {
      const pending = this.pendingLocations().find(m => m.entry.harness === harness && m.entry.nativeId === nativeId);
      if (pending) {
        if (folderKey(pending.cwd) === folderKey(cwd)) return this.completeLocation(pending);
        if (pending.committed || folderKey(previousCwd) !== folderKey(pending.entry.cwd)) {
          throw new RpcError(ErrorCode.Conflict, "The conversation's folder changed. Refresh search and try again");
        }
        const handle = { harness: adapter.id, nativeId, cwd: pending.entry.transcriptCwd };
        const intact = await bounded(undefined, CALL_MS, () =>
          adapter.nativeLocation?.verify?.(handle, pending.cwd) ?? Promise.resolve(false)).catch(() => false);
        if (!intact) throw new RpcError(ErrorCode.Conflict, "The original transcript could not be verified. Retry the previously chosen folder");
        if (folderKey(cwd) === folderKey(pending.entry.cwd) && folderKey(cwd) === folderKey(pending.entry.transcriptCwd)) {
          this.repos.native.finishLocation(harness, nativeId);
          return;
        }
        // A replacement supersedes only the receipt. Files at the abandoned destination may belong to the CLI.
        const replacement = { ...pending, cwd };
        this.repos.native.prepareLocation(replacement);
        return this.completeLocation(replacement);
      }
      const id = this.repos.native.sessionId(harness, nativeId);
      const saved = id ? this.repos.sessions.getSession(id) : undefined;
      const catalog = this.repos.native.get(harness, nativeId);
      const location = this.repos.native.location(harness, nativeId);
      const oldCwd = saved?.cwd ?? location ?? catalog?.cwd ?? previousCwd;
      const transcriptCwd = (saved && storedLaunchSettings(adapter, saved.settings).transcriptCwd) ?? location ?? catalog?.cwd ?? oldCwd;
      const projectId = saved?.projectId ?? catalog?.projectId ?? null;
      if (!absoluteFolder(oldCwd) || folderKey(oldCwd) !== folderKey(previousCwd) || policy.privateChat(oldCwd, projectId)) {
        throw new RpcError(ErrorCode.Conflict, "The conversation's folder changed. Refresh search and try again");
      }
      if (folderKey(cwd) === folderKey(oldCwd) && folderKey(cwd) === folderKey(transcriptCwd)) return;
      const lookup = catalog || saved ? undefined : await bounded(undefined, CALL_MS, s => adapter.history?.lookup?.(nativeId, s) ?? Promise.resolve(undefined));
      const ref = lookup?.state === "present" ? lookup.ref : undefined;
      if (!catalog && !saved && (!ref?.cwd || folderKey(ref.cwd) !== folderKey(oldCwd))) {
        throw new RpcError(ErrorCode.NotFound, "The CLI could not verify this conversation and its previous folder");
      }
      const move: LocationMove = { cwd, committed: false, entry: {
        harness, nativeId, projectId, cwd: oldCwd, transcriptCwd, title: saved?.title ?? catalog?.title ?? ref!.title,
        customTitle: catalog?.customTitle ?? ref?.customTitle ?? null, archived: saved?.archived ?? catalog?.archived ?? !!ref?.archived,
        createdAt: saved?.createdAt ?? catalog?.createdAt ?? ref?.createdAt ?? null,
        updatedAt: saved?.updatedAt ?? catalog?.updatedAt ?? ref!.updatedAt, removedAt: catalog?.removedAt ?? null,
      } };
      this.repos.native.prepareLocation(move);
      await this.completeLocation(move);
    }));
  }

  recover() {
    const pending = this.pendingLocations();
    if (pending.length) return this.recoverPending(pending);
  }

  private pendingLocations(): LocationMove[] {
    return this.repos.native.pendingLocations() as LocationMove[];
  }

  private async recoverPending(pending: LocationMove[]) {
    for (const move of pending) {
      const { harness, nativeId } = move.entry;
      if (this.moving.has(historyKey(harness, nativeId))) continue;
      await this.withMove(harness, nativeId, () => this.withNativeLocation(harness, nativeId,
        () => this.completeLocation(move))).catch(err => this.log.warn("Conversation location recovery pending", { harness, nativeId, err: String(err) }));
    }
  }

  private async withMove(harness: string, nativeId: string, run: () => Promise<void>) {
    const id = historyKey(harness, nativeId);
    if (this.moving.has(id)) throw new RpcError(ErrorCode.Conflict, "This conversation is already being located");
    this.moving.add(id);
    try { await run(); } finally { this.moving.delete(id); }
  }

  private async withNativeLocation(harness: string, nativeId: string, move: () => Promise<void>) {
    const id = this.repos.native.sessionId(harness, nativeId);
    const entry = id ? this.sessions.entries.get(id) : undefined;
    if (!entry) return move();
    if (isTeamMember(this.sessions, entry.summary.id) || this.repos.teams.hasTeamHistory(entry.summary.id) || entry.summary.nativeGone) {
      throw new RpcError(ErrorCode.Conflict, "This conversation cannot be moved");
    }
    if (this.sessions.isBusy(entry, "location")) throw new BusyError();
    await this.sessions.lifecycle.whileGoingOffline([entry], async () => {
      entry.locatingNative = true;
      this.sessions.nativeHistory.invalidate(entry);
      try {
        if (entry.live) await this.sessions.lifecycle.closeLive(entry);
        await move();
      } finally { delete entry.locatingNative; }
    });
  }

  private nativeLocationChanged(harness: string, nativeId: string, detached: string[]) {
    const id = this.repos.native.sessionId(harness, nativeId);
    const row = id ? this.repos.sessions.getSession(id) : undefined;
    for (const id of new Set(row ? [row.id, ...detached] : detached)) {
      const entry = this.sessions.entries.get(id);
      if (!entry) continue;
      const patch: Partial<SessionSummary> = {};
      if (id === row?.id) {
        entry.foldersVersion = randomUUID();
        Object.assign(patch, { projectId: row.projectId, cwd: row.cwd, worktree: row.worktree, sharedWorktree: row.sharedWorktree, settings: storedLaunchSettings(this.sessions.harnesses.get(row.harness), row.settings) });
      }
      const parent = detached.includes(id) ? entry.summary.delegatedBy : undefined;
      if (parent) Object.assign(patch, { delegatedBy: undefined, delegationPending: undefined, delegationRequests: undefined });
      this.sessions.updateSummary(entry, patch, false, false);
      if (parent) {
        this.sessions.notifyAll("session.queue.changed", { sessionId: id });
        this.sessions.delegation.wakeSiblings(parent);
      }
    }
    projects.projectsChanged(this.sessions, true);
  }

  private async completeLocation(move: LocationMove) {
    const { entry, cwd } = move;
    const adapter = registry.harness(this.sessions, entry.harness);
    const handle = { harness: adapter.id, nativeId: entry.nativeId, cwd: entry.transcriptCwd };
    if (!move.committed) {
      if (!adapter.nativeLocation?.locate) throw new Error("The CLI cannot complete the saved location change");
      if (!await this.policy().readable(cwd)) {
        throw new Error("The selected folder is unavailable");
      }
      await adapter.nativeLocation?.locate(handle, cwd);
      const detached = this.repos.transaction(() => {
        const project = this.repos.projects.findProjectByPath(cwd) ?? projects.addProject(this.sessions, cwd, false, false);
        const id = this.repos.native.sessionId(entry.harness, entry.nativeId);
        const detached = id && this.repos.sessions.getSession(id)?.projectId !== project.id ? this.repos.delegation.detach(id) : [];
        this.repos.projects.keepProject(project.id);
        this.repos.native.commitLocation(move, project.id);
        const saved = id && this.repos.sessions.getSession(id);
        if (saved) this.repos.sessions.updateSession(saved.id, { settings: { ...storedLaunchSettings(adapter, saved.settings), transcriptCwd: undefined } });
        return detached;
      });
      this.nativeLocationChanged(entry.harness, entry.nativeId, detached);
    }
    try {
      await adapter.nativeLocation?.finish?.(handle, cwd);
      this.repos.native.finishLocation(entry.harness, entry.nativeId);
    } catch (err) {
      this.log.warn("Conversation location saved with cleanup pending", { harness: entry.harness, nativeId: entry.nativeId, err: String(err) });
    }
  }
}
