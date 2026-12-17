import { isAbsolute, sep } from "node:path";
import type { Store } from "./store.ts";

type TaskWorktree = { task: string; folder: string; branch: string; generation: number; base: string; baseline: string | null;
  createdAt: number; finalCheckpoint: string | null; folderIdentity: string | null; state: "creating" | "ready" | "removing" | "removed" };
type ReviewWorktree = { task: string; review: string; folder: string; reviewer: string | null; folderIdentity: string | null };
export const transcriptMovesKey = "native-folder-moves";

export class WorktreeRepo {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  private get db() { return this.store.db; }

  taskAt(team: string, folder: string): string | undefined {
    return this.db.prepare("SELECT task FROM task_worktrees WHERE team_id = ? AND folder = ?").get(team, folder)?.task as string | undefined;
  }

  task(team: string, task: string): TaskWorktree | undefined {
    return this.db.prepare(`SELECT task, folder, branch, generation, base, baseline, created_at AS createdAt,
      final_checkpoint AS finalCheckpoint, folder_identity AS folderIdentity, state FROM task_worktrees WHERE team_id = ? AND task = ?`)
      .get(team, task) as TaskWorktree | undefined;
  }

  hasReadyTask(team: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM task_worktrees WHERE team_id = ? AND state = 'ready' LIMIT 1").get(team);
  }

  beginTask(team: string, task: string, folder: string, branch: string, generation: number, base: string, at: number): void {
    this.db.prepare(`INSERT INTO task_worktrees(team_id, task, folder, branch, generation, base, created_at, state)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'creating') ON CONFLICT(team_id, task) DO UPDATE SET branch = excluded.branch,
      generation = excluded.generation, base = excluded.base, created_at = excluded.created_at, baseline = NULL,
      state = 'creating', final_checkpoint = NULL, folder_identity = NULL`).run(team, task, folder, branch, generation, base, at);
  }

  readyTask(team: string, task: string, baseline: string): void {
    this.db.prepare("UPDATE task_worktrees SET baseline = ?, state = 'ready' WHERE team_id = ? AND task = ?").run(baseline, team, task);
  }

  checkpointTask(team: string, task: string, checkpoint: string, identity: string | null): void {
    this.db.prepare("UPDATE task_worktrees SET final_checkpoint = ?, folder_identity = ? WHERE team_id = ? AND task = ?")
      .run(checkpoint, identity, team, task);
  }

  setTaskRemovalState(team: string, task: string, state: "removing" | "removed"): void {
    this.db.prepare("UPDATE task_worktrees SET state = ? WHERE team_id = ? AND task = ?").run(state, team, task);
  }

  removingTasks(team: string): string[] {
    return this.db.prepare("SELECT task FROM task_worktrees WHERE team_id = ? AND state = 'removing'").all(team).map(row => String(row.task));
  }

  selectedReviews(team: string, reviewer: string) {
    return this.db.prepare(`SELECT task, review, folder FROM review_worktrees WHERE team_id = ? AND reviewer = ?
      AND selected_at IS NOT NULL ORDER BY selected_at DESC, rowid DESC`).all(team, reviewer) as Pick<ReviewWorktree, "task" | "review" | "folder">[];
  }

  hasReview(team: string, review: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM review_worktrees WHERE team_id = ? AND review = ?").get(team, review);
  }

  hasReviewForMember(sessionId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM review_worktrees WHERE reviewer = ?").get(sessionId);
  }

  beginReview(team: string, review: string, task: string, reviewer: string | null, folder: string): void {
    this.db.prepare("INSERT INTO review_worktrees(team_id, review, task, reviewer, folder) VALUES (?, ?, ?, ?, ?)")
      .run(team, review, task, reviewer, folder);
  }

  selectReview(team: string, review: string, at: number): void {
    this.db.prepare("UPDATE review_worktrees SET selected_at = ? WHERE team_id = ? AND review = ?").run(at, team, review);
  }

  selectedReviewFolder(team: string, review: string): string | undefined {
    return this.db.prepare("SELECT folder FROM review_worktrees WHERE team_id = ? AND review = ? AND selected_at IS NOT NULL")
      .get(team, review)?.folder as string | undefined;
  }

  reviews(team: string): ReviewWorktree[] {
    return this.db.prepare("SELECT task, review, folder, reviewer, folder_identity AS folderIdentity FROM review_worktrees WHERE team_id = ?")
      .all(team) as ReviewWorktree[];
  }

  saveReviewIdentity(team: string, review: string, identity: string | null): void {
    this.db.prepare("UPDATE review_worktrees SET folder_identity = ? WHERE team_id = ? AND review = ?").run(identity, team, review);
  }

  deleteReview(team: string, review: string): void {
    this.db.prepare("DELETE FROM review_worktrees WHERE team_id = ? AND review = ?").run(team, review);
  }

  location(): { path: string; retryGit: boolean } | undefined {
    const row = this.db.prepare("SELECT path, retry_git FROM worktree_location WHERE singleton = 1").get();
    return row && { path: String(row.path), retryGit: !!row.retry_git };
  }

  saveLocation(path: string, retryGit = false): void {
    this.db.prepare("INSERT OR REPLACE INTO worktree_location (singleton, path, retry_git) VALUES (1, ?, ?)").run(path, Number(retryGit));
  }

  linkedFolders(): { projectId: string; folder: string }[] {
    return this.db.prepare(`SELECT t.project_id AS projectId, w.folder FROM teams t JOIN
      (SELECT team_id, folder FROM task_worktrees WHERE state <> 'removed' UNION ALL SELECT team_id, folder FROM review_worktrees) w
      ON w.team_id = t.id`).all() as { projectId: string; folder: string }[];
  }

  pendingTranscriptMoves(): Map<string, string> {
    return new Map(this.store.getJson(transcriptMovesKey) as [string, string][] | undefined);
  }

  saveTranscriptMoves(moves: ReadonlyMap<string, string>): void {
    this.store.setJson(transcriptMovesKey, [...moves]);
  }

  /** Called in the same transaction that updates session paths and queues transcript moves. */
  relocateRecordedPaths(previous: string, current: string, relocate: (path: string) => string): void {
    const copies = this.db.prepare("SELECT session_id, path, uses FROM document_copies").all()
      .flatMap(row => {
        const path = relocate(String(row.path));
        return path === row.path ? [] : [{ sessionId: row.session_id!, previous: row.path!, path, uses: row.uses! }];
      });
    const removeCopy = this.db.prepare("DELETE FROM document_copies WHERE session_id = ? AND path = ?");
    const retainCopy = this.db.prepare(`INSERT INTO document_copies(session_id, path, uses) VALUES (?, ?, ?)
      ON CONFLICT(session_id, path) DO UPDATE SET uses = uses + excluded.uses`);
    for (const copy of copies) removeCopy.run(copy.sessionId, copy.previous);
    for (const copy of copies) retainCopy.run(copy.sessionId, copy.path, copy.uses);

    const updateEdit = this.db.prepare("UPDATE team_edits SET cwd = ?, path = ? WHERE rowid = ?");
    for (const row of this.db.prepare("SELECT rowid, cwd, path FROM team_edits").iterate()) {
      const path = relocate(String(row.path));
      if (path !== row.path) updateEdit.run(row.cwd ? relocate(String(row.cwd)) : null, path, row.rowid!);
    }
    const updateCheckpoint = this.db.prepare("UPDATE turn_checkpoints SET cwd = ?, files = ? WHERE rowid = ?");
    for (const row of this.db.prepare("SELECT rowid, cwd, files FROM turn_checkpoints").iterate()) {
      const files = row.files && JSON.parse(String(row.files), (key, value) =>
        (key === "path" || key === "movePath") && typeof value === "string" && isAbsolute(value) ? relocate(value) : value);
      updateCheckpoint.run(row.cwd ? relocate(String(row.cwd)) : null, files ? JSON.stringify(files) : null, row.rowid!);
    }
    this.db.prepare("UPDATE worktree_alerts SET summary = replace(summary, ?, ?) WHERE kind = 'main_copy'").run(previous + sep, current + sep);
  }
}
