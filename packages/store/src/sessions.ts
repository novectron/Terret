import { relativePath } from "@terret/platform";
import { isAbsolute, join, sep } from "node:path";
import type { NativeHistoryRepo } from "./native-history.ts";
import type { DelegationRepo } from "./delegation.ts";
import type { Store } from "./store.ts";

export type SessionRow = {
  id: string;
  projectId: string;
  harness: string;
  nativeId: string | null;
  /** Null until delivered, then "system" for a first-launch append or the carrying turn's id. */
  coreTextSource: string | null;
  cwd: string;
  title: string;
  titleChosen: boolean;
  nativeGone?: boolean;
  settings: unknown;
  usage: unknown;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  autoResume: boolean;
  /** Zero when clear, null when exhausted without a reported reset. */
  rateLimitResetAt: number | null;
  /** The reset awaiting an explicit Resume, including after a card is dismissed. */
  limitResumeAt: number | null;
  worktree: { path: string; branch: string } | null;
  sharedWorktree: SessionRow["worktree"];
  worktreeSource: string | null;
};

export type NewSessionRow = Omit<SessionRow, "autoResume" | "rateLimitResetAt" | "limitResumeAt" | "coreTextSource" | "titleChosen" | "sharedWorktree" | "worktreeSource"> &
  { autoResume?: boolean; coreTextSource?: string | null; titleChosen?: boolean; sharedWorktree?: SessionRow["worktree"] };

type RawSession = {
  id: string;
  project_id: string;
  harness: string;
  native_id: string | null;
  core_text_source: string | null;
  cwd: string;
  title: string;
  title_chosen: number;
  native_gone: number;
  settings: string;
  usage: string | null;
  created_at: number;
  updated_at: number;
  archived: number;
  auto_resume: number;
  rate_limit_reset_at: number | null;
  limit_resume_at: number | null;
  worktree_path: string | null;
  worktree_branch: string | null;
  worktree_source: string | null;
  shared_worktree_path: string | null;
  shared_worktree_branch: string | null;
};

const toSession = (r: RawSession): SessionRow => ({
  id: r.id,
  projectId: r.project_id,
  harness: r.harness,
  nativeId: r.native_id,
  coreTextSource: r.core_text_source,
  cwd: r.cwd,
  title: r.title,
  titleChosen: !!r.title_chosen,
  nativeGone: !!r.native_gone,
  settings: JSON.parse(r.settings),
  usage: r.usage ? JSON.parse(r.usage) : null,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  archived: r.archived === 1,
  autoResume: !!r.auto_resume,
  rateLimitResetAt: r.rate_limit_reset_at,
  limitResumeAt: r.limit_resume_at,
  worktree: r.worktree_path && r.worktree_branch ? { path: r.worktree_path, branch: r.worktree_branch } : null,
  worktreeSource: r.worktree_source,
  sharedWorktree: r.shared_worktree_path && r.shared_worktree_branch ? { path: r.shared_worktree_path, branch: r.shared_worktree_branch } : null,
});

export class SessionsRepo {
  private readonly store: Store;
  private readonly native: NativeHistoryRepo;
  private readonly delegation: DelegationRepo;

  constructor(store: Store, native: NativeHistoryRepo, delegation: DelegationRepo) {
    this.store = store;
    this.native = native;
    this.delegation = delegation;
  }

  stopGeneration(id: string): number {
    return (this.db.prepare("SELECT stop_generation FROM sessions WHERE id = ?").get(id)?.stop_generation as number | undefined) ?? 0;
  }

  /** Keep final receipts and ordinary queued root messages. Retire dispatches and continuations. */
  stopInputs(id: string, all: boolean) {
    this.db.prepare("UPDATE sessions SET stop_generation = stop_generation + 1 WHERE id = ?").run(id);
    this.db.prepare(`UPDATE turn_queue SET state = 'failed' WHERE session_id = ? AND
      (state IN ('dispatched', 'bound') OR (state = 'queued' AND (? OR delegated = 1 OR resume_of IS NOT NULL)))`).run(id, Number(all));
    // Ordinary queued root messages stay in the composer and can still be sent explicitly.
    if (!all) this.db.prepare(`UPDATE turn_queue SET stop_generation = ? WHERE session_id = ? AND state = 'queued'`).run(this.stopGeneration(id), id);
    this.db.prepare("DELETE FROM solo_restart_markers WHERE session_id = ?").run(id);
  }

  private get db() { return this.store.db; }

  recordContinuation(sessionId: string, sourceId: string, requestId: string) {
    this.db.prepare("INSERT INTO session_continuations VALUES (?,?,?)").run(sessionId, sourceId, requestId);
  }

  continuedFrom(id: string) {
    const row = this.db.prepare("SELECT source_id FROM session_continuations WHERE session_id=?").get(id);
    return row ? String(row.source_id) : undefined;
  }

  continuation(requestId: string) {
    const row = this.db.prepare("SELECT session_id FROM session_continuations WHERE request_id=?").get(requestId);
    return row ? String(row.session_id) : undefined;
  }

  listSessions(includeArchived = false): SessionRow[] {
    const sql = `SELECT * FROM sessions ${includeArchived ? "" : "WHERE archived = 0"} ORDER BY updated_at DESC`;
    return (this.db.prepare(sql).all() as RawSession[]).map(toSession);
  }

  rebindNativeSession(id: string, nativeId: string, cwd: string): void {
    this.store.transaction(() => {
      const dismissedAt = this.teamSuggestionDismissedAt(id);
      this.updateSession(id, { nativeId, cwd });
      if (dismissedAt !== null) this.dismissTeamSuggestion(id, dismissedAt);
    });
  }

  teamSuggestionDismissedAt(id: string): number | null {
    const row = this.db.prepare(`SELECT COALESCE(MAX(s.team_suggestion_dismissed_at, d.dismissed_at),
      s.team_suggestion_dismissed_at, d.dismissed_at) AS at FROM sessions s
      LEFT JOIN native_team_suggestion_dismissals d ON d.harness = s.harness AND d.native_id = s.native_id
      WHERE s.id = ?`).get(id) as { at: number | null } | undefined;
    return row?.at ?? null;
  }

  dismissTeamSuggestion(id: string, at: number): void {
    this.db.prepare("UPDATE sessions SET team_suggestion_dismissed_at = ? WHERE id = ?").run(at, id);
    // Keep the native record when Terret's local copy is deleted.
    this.db.prepare(`INSERT INTO native_team_suggestion_dismissals (harness, native_id, dismissed_at)
      SELECT harness, native_id, ? FROM sessions WHERE id = ? AND native_id IS NOT NULL
      ON CONFLICT (harness, native_id) DO UPDATE SET dismissed_at = MAX(dismissed_at, excluded.dismissed_at)`).run(at, id);
  }

  getSession(id: string): SessionRow | undefined {
    const r = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as RawSession | undefined;
    return r ? toSession(r) : undefined;
  }

  /** Reserve before the RPC so a concurrent deletion or process restart cannot orphan its file. */
  retainDocumentCopy(id: string, path: string, remove: (path: string) => void, existingOnly = false) {
    if (existingOnly && !this.db.prepare("SELECT 1 FROM document_copies WHERE path = ?").get(path)) return;
    this.db.prepare(`INSERT INTO document_copies(session_id, path) VALUES (?, ?)
      ON CONFLICT(session_id, path) DO UPDATE SET uses = uses + 1`).run(id, path);
    return () => this.store.transaction(() => {
      this.db.prepare("UPDATE document_copies SET uses = uses - 1 WHERE session_id = ? AND path = ?").run(id, path);
      this.db.prepare("DELETE FROM document_copies WHERE session_id = ? AND path = ? AND uses = 0").run(id, path);
      if (!this.db.prepare("SELECT 1 FROM document_copies WHERE path = ?").get(path)) remove(path);
    });
  }

  inheritDocumentCopies(parent: string, child: string) {
    this.db.prepare("INSERT INTO document_copies(session_id, path) SELECT ?, path FROM document_copies WHERE session_id = ?").run(child, parent);
  }

  releaseDocumentCopies(id: string, remove: (path: string) => void) {
    this.store.transaction(() => {
      const unused = this.db.prepare(`SELECT path FROM document_copies WHERE session_id = ?
        EXCEPT SELECT path FROM document_copies WHERE session_id <> ?`).all(id, id);
      for (const row of unused) remove(String(row.path));
      this.db.prepare("DELETE FROM document_copies WHERE session_id = ?").run(id);
    });
  }

  deleteSessions(ids: readonly string[]): void {
    this.store.transaction(() => {
      for (const id of ids) {
        this.native.rememberRemoved("id", id, Date.now());
        this.delegation.state(id, "deleted");
        this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
      }
    });
  }

  insertSession(s: NewSessionRow): void {
    this.db
      .prepare(
        `INSERT INTO sessions (id, project_id, harness, native_id, cwd, title, title_chosen, settings, usage, created_at, updated_at, archived,
          worktree_path, worktree_branch, shared_worktree_path, shared_worktree_branch, core_text_source, auto_resume)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(s.id, s.projectId, s.harness, s.nativeId, s.cwd, s.title, Number(s.titleChosen ?? false), JSON.stringify(s.settings), s.usage ? JSON.stringify(s.usage) : null,
        s.createdAt, s.updatedAt, Number(s.archived), s.worktree?.path ?? null, s.worktree?.branch ?? null,
        s.sharedWorktree?.path ?? null, s.sharedWorktree?.branch ?? null, s.coreTextSource ?? null, Number(s.autoResume ?? true));
  }

  handoffSession(id: string, cwd: string, tree: { path: string; branch: string }, settings: SessionRow["settings"], source: string) {
    const session = this.getSession(id)!;
    this.store.transaction(() => {
      this.db.prepare("UPDATE sessions SET cwd = ?, worktree_path = ?, worktree_branch = ?, worktree_source = ? WHERE id = ?")
        .run(cwd, tree.path, tree.branch, source, id);
      this.updateSession(id, { settings });
      for (const row of this.db.prepare("SELECT rowid, files FROM turn_checkpoints WHERE session_id = ? AND (cwd = ? OR cwd IS NULL)").all(id, session.cwd)) {
        const files = row.files && JSON.parse(String(row.files), (key, value) => {
          if ((key !== "path" && key !== "movePath") || typeof value !== "string" || !isAbsolute(value)) return value;
          const path = relativePath(session.cwd, value);
          return isAbsolute(path) || path === ".." || path.startsWith(".." + sep) ? value : join(cwd, path);
        });
        this.db.prepare("UPDATE turn_checkpoints SET cwd = ?, files = ? WHERE rowid = ?").run(cwd, files ? JSON.stringify(files) : null, row.rowid!);
      }
      if (session.nativeId) this.native.setWorktreeLocation(session.harness, session.nativeId, cwd);
    });
  }

  relocatePaths(id: string, cwd: string, worktree: string | null, sharedWorktree: string | null, source: string | null): void {
    this.db.prepare("UPDATE sessions SET cwd = ?, worktree_path = ?, shared_worktree_path = ?, worktree_source = ? WHERE id = ?")
      .run(cwd, worktree, sharedWorktree, source, id);
  }

  updateSession(id: string, patch: Partial<Omit<SessionRow, "id" | "projectId" | "harness" | "createdAt" | "worktree" | "sharedWorktree" | "worktreeSource">>): void {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    const put = (col: string, v: string | number | null) => {
      sets.push(`${col} = ?`);
      values.push(v);
    };
    if (patch.nativeId !== undefined) {
      // The first handle inherits edits made during launch. A replacement after rewind needs its own first push.
      for (const [field, replacement] of [["title_sync", "3 * title_chosen"], ["archive_sync", "3 * archived"], ["native_gone", "0"]]) {
        sets.push(`${field} = CASE WHEN native_id IS NULL OR native_id IS ? THEN ${field} ELSE ${replacement} END`);
        values.push(patch.nativeId);
      }
      put("native_id", patch.nativeId);
    }
    if (patch.coreTextSource !== undefined) put("core_text_source", patch.coreTextSource);
    if (patch.cwd !== undefined) put("cwd", patch.cwd);
    if (patch.title !== undefined) put("title", patch.title);
    if (patch.titleChosen !== undefined) put("title_chosen", Number(patch.titleChosen));
    if (patch.nativeGone !== undefined) put("native_gone", Number(patch.nativeGone));
    if (patch.settings !== undefined) put("settings", JSON.stringify(patch.settings));
    if (patch.usage !== undefined) put("usage", patch.usage === null ? null : JSON.stringify(patch.usage));
    if (patch.updatedAt !== undefined) put("updated_at", patch.updatedAt);
    if (patch.archived !== undefined) put("archived", patch.archived ? 1 : 0);
    if (patch.autoResume !== undefined) put("auto_resume", Number(patch.autoResume));
    if (patch.rateLimitResetAt !== undefined) put("rate_limit_reset_at", patch.rateLimitResetAt);
    if (patch.limitResumeAt !== undefined) put("limit_resume_at", patch.limitResumeAt);
    if (!sets.length) return;
    this.db.prepare(`UPDATE sessions SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
  }
}
