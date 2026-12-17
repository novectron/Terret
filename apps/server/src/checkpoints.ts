import { folderKey, insideFolder } from "@terret/platform";
import { captureCheckpoint, commitCandidates, createRefs, deleteRefs, diffPreview, diffUncommitted, diffWorkingTree, packRefs, repoInfo, repoLocation, updateRef } from "@terret/git";
import { existsSync, realpathSync } from "node:fs";
import { ErrorCode, RpcError, type DiffResult, type FileChange, type FileStat, type ParamsOf, type SessionEvent } from "@terret/protocol";
import type { PlanningCheckpoint, Repos } from "@terret/store";
import { fileKey } from "./fabric/attribution.ts";
import { planningFiles } from "./fabric/planning-files.ts";
import type { Logger } from "./log.ts";

/** Line counts for one file's unified diff. */
function statOf(change: FileChange): FileStat {
  let added = 0;
  let removed = 0;
  let inHunk = false;
  for (const line of change.diff.split("\n")) {
    if (line.startsWith("@@ ")) inHunk = true;
    else if (inHunk && line.startsWith("+")) added++;
    else if (inHunk && line.startsWith("-")) removed++;
  }
  return { path: change.path, kind: change.kind, movePath: change.movePath, added, removed };
}

type RepoLocation = NonNullable<Awaited<ReturnType<typeof repoLocation>>>;
type TurnStart = Extract<SessionEvent, { type: "turn.started" }>;
type PendingBefore = { cwd: string; before: Promise<string | null>; dispatchId?: string; receipt?: Promise<string | null> };
type RepoActivity = { snapshots: Set<Promise<unknown>>; maintenance?: Promise<unknown> };

export function turnRefs(sessionId: string, turnId: string): string[] {
  const prefix = `refs/terret/${sessionId}/${turnId}/`;
  return [prefix + "before", prefix + "after"];
}

/**
 * Git snapshots around each turn, so every turn has an exact diff regardless
 * of harness. Snapshots for one session run strictly in order.
 */
export class Checkpointer {
  private readonly repos: Repos;
  private readonly log: Logger;
  private readonly chatsDir?: string;
  private readonly locations = new Map<string, Promise<RepoLocation | null>>();
  private readonly chains = new Map<string, Promise<void>>();
  private readonly activity = new Map<string, RepoActivity>();
  private readonly pending = new Map<string, PendingBefore>();
  private readonly unconfirmed = new Map<string, { turnId: string; dispatchId: string; before: Promise<string | null>; startedAt: number; teamId: string | null }>();

  constructor(repos: Repos, log: Logger, chatsDir?: string) {
    this.repos = repos;
    this.log = log;
    this.chatsDir = chatsDir;
  }

  repo(cwd: string) {
    return this.isPrivateChat(cwd) ? Promise.resolve(null) : repoInfo(cwd).catch(() => null);
  }

  private isPrivateChat(cwd: string) {
    return !!this.chatsDir && insideFolder(this.chatsDir, cwd);
  }

  private location(cwd: string) {
    if (this.isPrivateChat(cwd)) return Promise.resolve(null);
    const key = folderKey(cwd);
    let pending = this.locations.get(key);
    if (!pending) {
      pending = repoLocation(cwd).catch(() => null).then(location => {
        if (!location && this.locations.get(key) === pending) this.locations.delete(key);
        return location;
      });
      this.locations.set(key, pending);
    }
    return pending;
  }

  forget(cwd: string): void {
    this.locations.delete(folderKey(cwd));
  }

  /** Snapshot of the working tree right now (null outside git or on failure). */
  snapshot(sessionId: string, cwd: string, ref?: string): Promise<string | null> {
    return this.capture(sessionId, cwd, () => captureCheckpoint(cwd, ref));
  }

  async beforeDispatch(sessionId: string, cwd: string, dispatchId: string): Promise<void> {
    if (this.repos.queue.queueItemForMessage(sessionId, dispatchId)?.operation === "compact") {
      this.pending.delete(sessionId);
      return;
    }
    const before = this.snapshot(sessionId, cwd);
    this.pending.set(sessionId, { cwd, before, dispatchId });
    await before;
  }

  /** An ordinary harness can queue the send or start an unrelated turn while git is running. */
  async send(sessionId: string, cwd: string, idle: boolean, send: () => Promise<{ turnId: string | null }>) {
    if (!idle || this.pending.has(sessionId)) return send();
    const before = this.snapshot(sessionId, cwd);
    const sent = before.then(send);
    const receipt = sent.then(r => r.turnId, () => null);
    const pending = { cwd, before, receipt };
    this.pending.set(sessionId, pending);
    if (!await receipt && this.pending.get(sessionId) === pending) this.pending.delete(sessionId);
    return sent;
  }

  assign(sessionId: string, cwd: string, event: TurnStart): void {
    const startedAt = Date.now();
    const teamId = this.repos.teams.getTeamMember(sessionId)?.teamId ?? null;
    const pending = this.pending.get(sessionId);
    this.pending.delete(sessionId);
    this.unconfirmed.delete(sessionId);
    const dispatch = pending?.dispatchId;
    const matches = pending && pending.cwd === cwd && (!dispatch || dispatch === event.dispatchId);
    const before = matches ? pending.before : this.snapshot(sessionId, cwd);
    const confirmed = !!dispatch && matches && event.kind !== "other" && !event.dispatchPending;
    if (pending?.cwd === cwd && dispatch && !confirmed && (!event.dispatchId || dispatch === event.dispatchId)) {
      this.unconfirmed.set(sessionId, { turnId: event.turnId, dispatchId: dispatch, before: pending.before, startedAt, teamId });
    }
    const pretaken = pending?.receipt ? pending.receipt.then(id => id === event.turnId) : !!confirmed;
    this.writeBefore(sessionId, cwd, event.turnId, before, startedAt, pretaken, teamId);
  }

  /** A team's opening notification can precede the echo or belong to an autonomous turn. */
  bind(sessionId: string, cwd: string, event: Extract<SessionEvent, { type: "turn.kind" | "turn.completed" }>): void {
    const pending = this.unconfirmed.get(sessionId);
    if (!pending || pending.turnId !== event.turnId) return;
    if (event.kind !== "other" && event.dispatchId === pending.dispatchId) {
      this.unconfirmed.delete(sessionId);
      this.writeBefore(sessionId, cwd, event.turnId, pending.before, pending.startedAt, true, pending.teamId);
    } else if (event.type === "turn.completed") this.unconfirmed.delete(sessionId);
  }

  private writeBefore(sessionId: string, cwd: string, turnId: string, before: Promise<string | null>, startedAt: number, pretaken: boolean | Promise<boolean>, teamId: string | null): void {
    void this.capture(sessionId, cwd, async () => {
      const commit = await before;
      if (!commit) return;
      const taskBranch = teamId && (await this.repo(cwd))?.branch;
      this.repos.checkpoints.setCheckpointBefore(sessionId, turnId, commit, startedAt, await pretaken, teamId, cwd,
        taskBranch?.startsWith("terret/task-") ? taskBranch : null);
      await this.keepAlive(cwd, sessionId, turnId, "before", commit);
    });
  }

  /** A claim inside an existing turn starts its task-folder interval before the tool returns. */
  enterFolder(sessionId: string, turnId: string, cwd: string, teamId: string) {
    this.unconfirmed.delete(sessionId);
    this.writeBefore(sessionId, cwd, turnId, this.snapshot(sessionId, cwd), Date.now(), false, teamId);
    return this.settled(sessionId);
  }

  /** Snapshots the end of `turnId` and returns what the turn changed. */
  finish(sessionId: string, cwd: string, turnId: string, planning?: { periodId: string; dataDir: string }) {
    const endedAt = Date.now();
    return this.capture(sessionId, cwd, async () => {
      const row = this.repos.checkpoints.getCheckpoint(sessionId, turnId);
      if (!row || (row.after && (row.planning || !planning))) return null;
      if (!row.after) this.repos.checkpoints.setCheckpointEnded(sessionId, turnId, endedAt);
      const after = row.after ?? await captureCheckpoint(cwd);
      if (!row.after) await this.keepAlive(cwd, sessionId, turnId, "after", after);
      const preview = row.after ? undefined : await diffPreview(cwd, row.before, after);
      const files = preview ? preview.files.map(statOf) : row.files as FileStat[];
      let flag: PlanningCheckpoint | undefined;
      if (planning && row.teamId && !row.discarded && row.startedAt !== null && files.length) {
        try {
          const paths = await planningFiles(cwd, row.before, after, planning.dataDir);
          if (paths.length) flag = { periodId: planning.periodId, files: paths,
            concurrent: this.repos.checkpoints.concurrentTurn(cwd, sessionId, row.startedAt, row.endedAt ?? endedAt) };
        } catch (err) {
          this.log.warn("could not classify Planning changes", { sessionId, turnId, err: String(err) });
        }
      }
      if (row.after && !flag) return null;
      this.repos.checkpoints.setCheckpointAfter(sessionId, turnId, after, files, preview?.truncated ?? row.overlapUnknown, flag);
      return row.discarded ? null : { files, planningPeriod: flag?.periodId };
    });
  }

  async turnDiff(sessionId: string, cwd: string, turnId: string, team = false, planningOnly = false): Promise<{ files: FileChange[]; truncated: boolean; concurrent?: true }> {
    const row = this.repos.checkpoints.getCheckpoint(sessionId, turnId);
    if (!row?.after || (planningOnly ? !row.planning : row.discarded)) return { files: [], truncated: false };
    // The pinned objects survive removal. Keep their display paths in the original checkout.
    const project = !existsSync(cwd) && this.repos.sessions.getSession(sessionId);
    const source = project && (project.worktreeSource ?? this.repos.projects.getProject(project.projectId)?.path);
    const paths = planningOnly && row.planning && new Set(row.planning.files.map(path => fileKey(cwd, path)));
    const preview = await diffPreview(source || cwd, row.before, row.after, source ? cwd : undefined, undefined,
      paths ? f => paths.has(fileKey(cwd, f.path)) || !!f.movePath && paths.has(fileKey(cwd, f.movePath)) : undefined);
    const concurrent = (planningOnly && row.planning?.concurrent) || ((team || planningOnly) && row.startedAt !== null && row.endedAt !== null &&
      this.repos.checkpoints.concurrentTurn(cwd, sessionId, row.startedAt, row.endedAt));
    return { ...preview, ...(concurrent && { concurrent: true }) };
  }

  async workingTreeDiff(cwd: string, target: ParamsOf<"diff.workingTree">["target"]): Promise<DiffResult> {
    const diff = await this.inRepo(cwd, async () => {
      if (target.kind !== "uncommitted") {
        return diffWorkingTree(cwd, target);
      }
      // Only the repository location is cached. Branch and HEAD belong to this comparison.
      const info = await repoInfo(cwd);
      if (!info) return { files: [], truncated: false };
      const result = await diffUncommitted(cwd, info);
      if (!info.branch) return result;
      const entries = await commitCandidates(cwd, info.root);
      const paths = result.files.flatMap(f => f.movePath ? [f.path, f.movePath] : [f.path]).filter(path => entries.has(path));
      return { ...result, commitSelection: { branch: info.branch, head: info.head, paths } };
    });
    if (diff) return diff;
    if (target.kind === "uncommitted") return { files: [], truncated: false };
    throw new RpcError(ErrorCode.InvalidParams, "Comparisons need a Git working tree.");
  }

  /** Pin the commits in the fork's namespace before the parent can discard its refs. */
  async inherit(parentId: string, childId: string, cwd: string, turns: Map<string, string>): Promise<void> {
    await this.settled(parentId);
    await this.inRepo(cwd, async () => {
      const copies = [...turns].flatMap(([from, to]) => {
        const row = this.repos.checkpoints.getCheckpoint(parentId, from);
        return row?.after && !row.discarded && (!row.cwd || row.cwd === cwd) ? [{ to, row }] : [];
      });
      if (!copies.length) return;
      const refs = copies.flatMap(({ to, row }): [string, string][] => {
        const [before, after] = turnRefs(childId, to);
        return [[before!, row.before], [after!, row.after!]];
      });
      await createRefs(cwd, refs);
      this.repos.transaction(() => {
        for (const { to, row } of copies) this.repos.checkpoints.inheritCheckpoint(childId, to, row);
      });
    });
  }

  /** Interrupted turns can have checkpoints without any timeline items, and imports can have only items. */
  async rewoundTurns(sessionId: string, turnId: string, timeline: string[]): Promise<string[]> {
    await this.chains.get(sessionId);
    const checkpoints = this.repos.checkpoints.checkpointTurns(sessionId).map(t => t.turnId);
    const dropped = new Set([turnId]);
    for (const order of [timeline, checkpoints]) {
      const first = order.indexOf(turnId);
      if (first < 0) continue;
      for (const id of order.slice(first)) dropped.add(id);
    }
    return [...dropped];
  }

  /** Queue behind the turn's final snapshot so it cannot recreate a discarded ref. */
  discard(sessionId: string, cwd: string, turnIds?: string[]): Promise<void> {
    const provisional = this.unconfirmed.get(sessionId);
    if (!turnIds || (provisional && turnIds.includes(provisional.turnId))) this.unconfirmed.delete(sessionId);
    if (!turnIds) this.pending.delete(sessionId);
    return this.enqueue(sessionId, async () => {
      const turns = this.repos.checkpoints.checkpointTurns(sessionId);
      this.repos.checkpoints.markDiscarded(sessionId, turnIds);
      if (this.repos.teams.getTeamMember(sessionId)) return;
      const protectedIds = new Set(turns.filter(t => t.protected).map(t => t.turnId));
      const dropped = (turnIds ?? turns.map(t => t.turnId)).filter(id => !protectedIds.has(id));
      const refs = !turnIds && !protectedIds.size ? `refs/terret/${sessionId}/` : dropped.flatMap(id => turnRefs(sessionId, id));
      await this.removeRefs(cwd, refs);
      this.repos.checkpoints.deleteCheckpoints(sessionId, dropped);
    });
  }

  async drain(sessionId: string): Promise<void> {
    await this.chains.get(sessionId);
    this.pending.delete(sessionId);
    this.unconfirmed.delete(sessionId);
  }

  /** A tool call can arrive while the turn's confirming checkpoint write is still queued. */
  async settled(sessionId: string): Promise<void> {
    for (let work = this.chains.get(sessionId); work; work = this.chains.get(sessionId)) await work;
  }

  awaitingEcho(sessionId: string, turnId: string | null): boolean {
    return this.unconfirmed.get(sessionId)?.turnId === turnId;
  }

  removeRefs(cwd: string, refs: string | string[]): Promise<void> {
    return this.maintenance(cwd, () => deleteRefs(cwd, refs));
  }

  async maintenance(cwd: string, remove: () => Promise<number>): Promise<void> {
    await this.inRepo(cwd, async () => {
      if (await remove()) await packRefs(cwd).catch(err =>
        this.log.warn("could not pack refs after cleanup", { cwd, err: String(err) }));
    }, true);
  }

  /** Linked worktrees share packed-refs. Snapshots can overlap each other, but never a pack. */
  async inRepo<T>(cwd: string, task: (info: RepoLocation) => Promise<T>, exclusive = false): Promise<T | null> {
    const info = await this.location(cwd);
    if (!info) return null;
    return this.inCheckoutLock(`repo:${folderKey(info.commonDir)}`, () => task(info), exclusive);
  }

  async restoreFiles<T>(cwd: string, task: (git: boolean) => Promise<T>): Promise<T> {
    const info = await this.location(cwd);
    const key = info ? `repo:${folderKey(info.commonDir)}` : `folder:${folderKey(realpathSync.native(cwd))}`;
    return this.inCheckoutLock(key, () => task(!!info), true);
  }

  private async inCheckoutLock<T>(key: string, task: () => Promise<T>, exclusive: boolean): Promise<T> {
    const state: RepoActivity = this.activity.get(key) ?? { snapshots: new Set() };
    this.activity.set(key, state);
    const wait = exclusive ? [...state.snapshots] : [];
    if (state.maintenance) wait.push(state.maintenance);
    const work = Promise.allSettled(wait).then(task);
    if (exclusive) state.maintenance = work;
    else state.snapshots.add(work);
    try {
      return await work;
    } finally {
      state.snapshots.delete(work);
      if (state.maintenance === work) delete state.maintenance;
      if (!state.snapshots.size && !state.maintenance) this.activity.delete(key);
    }
  }

  /** Commits only live while a ref points at them; gc would drop them otherwise. */
  private async keepAlive(cwd: string, sessionId: string, turnId: string, which: string, commit: string): Promise<void> {
    await updateRef(cwd, `refs/terret/${sessionId}/${turnId}/${which}`, commit);
  }

  private capture<T>(sessionId: string, cwd: string, task: () => Promise<T>): Promise<T | null> {
    return this.enqueue(sessionId, () => this.inRepo(cwd, task)).catch((err: unknown) => {
      this.log.warn("checkpoint failed", { sessionId, err: String(err) });
      return null;
    });
  }

  private enqueue<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const next = (this.chains.get(sessionId) ?? Promise.resolve()).then(task);
    const settled = next.then(() => {}, () => {});
    this.chains.set(sessionId, settled);
    void settled.then(() => {
      if (this.chains.get(sessionId) === settled) this.chains.delete(sessionId);
    });
    return next;
  }
}
