import type { SyncedConversation, UserInput } from "@terret/protocol";
import type { DatabaseSync } from "node:sqlite";
import { agentReplyCondition } from "./items.ts";

export type NativeEntry = Omit<SyncedConversation, "hidden" | "sessionId" | "needsTrust">;
export type PendingNativeLocation = { entry: NativeEntry; cwd: string; committed: boolean };
const identity = `n.harness, n.native_id AS nativeId, n.project_id AS projectId, n.cwd, n.created_at AS createdAt, n.removed_at AS removedAt`;
const hasReply = `EXISTS (SELECT 1 FROM items WHERE session_id = s.id AND ${agentReplyCondition})`;
type RawEntry = Omit<NativeEntry, "archived"> & { archived: number };
type SyncField = "title" | "archived";
const syncColumn = (field: SyncField) => field === "title" ? "title_sync" : "archive_sync";

export class NativeHistoryRepo {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) { this.db = db; }

  list(projectId?: string, includeRemoved = false): SyncedConversation[] {
    const rows = this.db.prepare(`SELECT ${identity}, coalesce(s.title, n.title) AS title,
      CASE WHEN s.id IS NULL THEN n.custom_title WHEN s.title_chosen THEN s.title END AS customTitle,
      max(n.updated_at, coalesce(s.updated_at, n.updated_at)) AS updatedAt, coalesce(s.archived, n.archived) AS archived,
      coalesce(p.hidden, 0) AS hidden, s.id AS sessionId
      FROM native_entries n LEFT JOIN projects p ON p.id = n.project_id
      LEFT JOIN sessions s ON s.harness = n.harness AND s.native_id = n.native_id
      WHERE (? IS NULL OR n.project_id = ?) AND (? OR (n.removed_at IS NULL AND NOT p.hidden))
      AND NOT EXISTS (SELECT 1 FROM team_members WHERE session_id = s.id) ORDER BY updatedAt DESC`)
      .all(projectId ?? null, projectId ?? null, Number(includeRemoved)) as (RawEntry & { hidden: number; sessionId: string | null })[];
    return rows.map(r => ({ ...r, archived: !!r.archived, hidden: !!r.hidden }));
  }

  get(harness: string, id: string): NativeEntry | undefined {
    const r = this.db.prepare(`SELECT ${identity}, title, custom_title AS customTitle, updated_at AS updatedAt, archived
      FROM native_entries n WHERE harness = ? AND native_id = ?`).get(harness, id) as RawEntry | undefined;
    return r && { ...r, archived: !!r.archived };
  }

  location(harness: string, id: string): string | undefined {
    return this.db.prepare("SELECT cwd FROM native_locations WHERE harness = ? AND native_id = ?")
      .get(harness, id)?.cwd as string | undefined;
  }

  pendingLocations(): PendingNativeLocation[] {
    const rows = this.db.prepare("SELECT entry, cwd, committed FROM native_location_moves ORDER BY harness, native_id")
      .all() as { entry: string; cwd: string; committed: number }[];
    return rows.map(row => ({ entry: JSON.parse(row.entry), cwd: row.cwd, committed: !!row.committed }));
  }

  prepareLocation(move: PendingNativeLocation) {
    this.db.prepare(`INSERT INTO native_location_moves (harness, native_id, entry, cwd, committed) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(harness, native_id) DO UPDATE SET entry = excluded.entry, cwd = excluded.cwd, committed = excluded.committed`)
      .run(move.entry.harness, move.entry.nativeId, JSON.stringify(move.entry), move.cwd, Number(move.committed));
  }

  commitLocation(move: PendingNativeLocation, projectId: string) {
    const { harness, nativeId } = move.entry;
    const current = this.get(harness, nativeId) ?? move.entry;
    this.save({ ...current, projectId, cwd: move.cwd });
    this.db.prepare(`UPDATE sessions SET project_id = ?, cwd = ?, worktree_path = NULL, worktree_branch = NULL,
      shared_worktree_path = NULL, shared_worktree_branch = NULL WHERE harness = ? AND native_id = ?`)
      .run(projectId, move.cwd, harness, nativeId);
    this.saveLocation(harness, nativeId, move.cwd);
    this.prepareLocation({ ...move, committed: true });
  }

  setWorktreeLocation(harness: string, id: string, cwd: string) {
    this.saveLocation(harness, id, cwd);
    this.db.prepare("UPDATE native_entries SET cwd = ? WHERE harness = ? AND native_id = ?").run(cwd, harness, id);
  }

  private saveLocation(harness: string, id: string, cwd: string) {
    this.db.prepare(`INSERT INTO native_locations (harness, native_id, cwd) VALUES (?, ?, ?)
      ON CONFLICT(harness, native_id) DO UPDATE SET cwd = excluded.cwd`).run(harness, id, cwd);
  }

  finishLocation(harness: string, id: string) {
    this.db.prepare("DELETE FROM native_location_moves WHERE harness = ? AND native_id = ?").run(harness, id);
  }

  /** Called inside a page transaction. Unchanged list rows do not dirty the database. */
  save(n: NativeEntry): boolean {
    return !!this.db.prepare(`INSERT INTO native_entries
      (harness, native_id, project_id, cwd, title, custom_title, created_at, updated_at, archived, removed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(harness, native_id) DO UPDATE SET project_id=excluded.project_id, cwd=excluded.cwd,
        title=excluded.title, custom_title=excluded.custom_title, created_at=excluded.created_at,
        updated_at=excluded.updated_at, archived=excluded.archived, removed_at=excluded.removed_at, can_probe=1
      WHERE (project_id, cwd, title, custom_title, created_at, updated_at, archived, removed_at) IS NOT
        (excluded.project_id, excluded.cwd, excluded.title, excluded.custom_title, excluded.created_at,
         excluded.updated_at, excluded.archived, excluded.removed_at)`)
      .run(n.harness, n.nativeId, n.projectId, n.cwd, n.title, n.customTitle, n.createdAt, n.updatedAt, Number(n.archived), n.removedAt).changes;
  }

  candidates(harness: string) {
    // Once Terret has deleted its copy, even an id issued before the first reply can be forgotten on a confirmed miss.
    return this.db.prepare(`SELECT native_id AS nativeId, cwd, archived, updated_at AS updatedAt
      FROM native_entries WHERE harness = ? AND (can_probe OR removed_at IS NOT NULL)`).all(harness) as
      { nativeId: string; cwd: string; archived: number; updatedAt: number }[];
  }

  drop(harness: string, id: string) {
    this.db.prepare("DELETE FROM native_locations WHERE harness = ? AND native_id = ?").run(harness, id);
    return !!this.db.prepare("DELETE FROM native_entries WHERE harness = ? AND native_id = ?").run(harness, id).changes;
  }

  /** Restoring visibility doesn't change the last CLI activity or its eligibility for a deletion check. */
  bringBack(harness: string, id: string, projectId: string) {
    this.db.prepare("UPDATE native_entries SET project_id = ?, removed_at = NULL WHERE harness = ? AND native_id = ? AND removed_at IS NOT NULL")
      .run(projectId, harness, id);
  }

  /** These records have to survive the project's foreign-key cascade. */
  rememberRemoved(by: "project_id" | "id", id: string, at: number) {
    this.db.prepare(`INSERT INTO native_entries
      (harness, native_id, project_id, cwd, title, custom_title, created_at, updated_at, archived, removed_at, can_probe)
      SELECT harness, native_id, project_id, cwd, title, CASE WHEN title_chosen THEN title END, created_at, updated_at, archived, ?,
        ${hasReply}
      FROM sessions s WHERE ${by} = ? AND native_id IS NOT NULL AND NOT native_gone
      ON CONFLICT(harness, native_id) DO UPDATE SET removed_at = excluded.removed_at`).run(at, id);
    if (by === "project_id") this.db.prepare("UPDATE native_entries SET removed_at = coalesce(removed_at, ?) WHERE project_id = ?").run(at, id);
  }

  sessionId(harness: string, nativeId: string): string | undefined {
    return this.db.prepare("SELECT id FROM sessions WHERE harness = ? AND native_id = ?").get(harness, nativeId)?.id as string | undefined;
  }

  unlistedSessions(harness: string) {
    return this.db.prepare(`SELECT native_id AS nativeId, cwd FROM sessions s WHERE s.harness = ? AND s.native_id IS NOT NULL AND NOT s.native_gone
      AND NOT EXISTS (SELECT 1 FROM native_entries n WHERE n.harness = s.harness AND n.native_id = s.native_id)
      AND NOT EXISTS (SELECT 1 FROM team_members WHERE session_id = s.id) AND ${hasReply}`).all(harness) as { nativeId: string; cwd: string }[];
  }

  pendingWrites(harness: string) {
    return this.db.prepare(`SELECT id, native_id AS nativeId, cwd FROM sessions s WHERE harness = ? AND native_id IS NOT NULL
      AND NOT native_gone AND (title_sync >= 2 OR archive_sync >= 2)
      AND NOT EXISTS (SELECT 1 FROM team_members WHERE session_id = s.id)`).all(harness) as
      { id: string; nativeId: string; cwd: string }[];
  }

  state(id: string) {
    const row = this.db.prepare("SELECT title_sync AS title, archive_sync AS archived FROM sessions WHERE id = ?")
      .get(id) as { title: number; archived: number };
    return { titleSynced: row.title === 1, archiveSynced: row.archived === 1,
      titlePending: row.title >= 2, archivePending: row.archived >= 2 };
  }

  edited(id: string, field: SyncField) {
    const col = syncColumn(field);
    this.db.prepare(`UPDATE sessions SET ${col} = CASE ${col} WHEN 0 THEN 3 ELSE 2 END WHERE id = ? AND ${col} < 2`).run(id);
  }

  acknowledge(id: string, field: SyncField, firstSync: boolean) {
    const col = syncColumn(field);
    this.db.prepare(`UPDATE sessions SET ${col} = CASE WHEN ${col} = 3 AND NOT ? THEN 0 ELSE 1 END
      WHERE id = ? AND ${col} ${firstSync ? "<> 1" : ">= 2"}`).run(Number(firstSync), id);
  }

  firstInput(id: string): UserInput | undefined {
    const r = this.db.prepare(`SELECT json_extract(json, '$.input') AS input FROM items WHERE session_id = ?
      AND json_extract(json, '$.kind') = 'user_message' ORDER BY position LIMIT 1`).get(id);
    return r?.input ? JSON.parse(String(r.input)) : undefined;
  }

  /** Called in the catch-up transaction. Keep the saved items and their attribution while ordering the recovered turns. */
  resolveHistoryGap(id: string, noticeId: string, followingIds: string[]) {
    const row = this.db.prepare("DELETE FROM items WHERE session_id = ? AND item_id = ? RETURNING position").get(id, noticeId);
    if (!row) throw new Error("The history notice was removed while catching up");
    const move = this.db.prepare("UPDATE items SET position = ? WHERE session_id = ? AND item_id = ?");
    let position = Number(row.position);
    for (const itemId of followingIds) move.run(position++, id, itemId);
  }
}
