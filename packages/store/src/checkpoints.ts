import type { FileStat } from "@terret/protocol";
import type { DatabaseSync } from "node:sqlite";

export type PlanningCheckpoint = { periodId: string; files: string[]; concurrent: boolean };
export type CheckpointRow = {
  turnId: string; before: string; after: string | null; files: unknown; teamId: string | null; cwd: string | null; checkoutBranch: string | null;
  planning: Omit<PlanningCheckpoint, "periodId"> | null;
  startedAt: number | null; endedAt: number | null; beforePretaken: boolean; discarded: boolean; overlapUnknown: boolean;
};

export type EditRecord = { sessionId: string; turnId: string; path: string; at: number };
export type TurnFiles = {
  sessionId: string; turnId: string; startedAt: number | null; endedAt: number | null;
  files: Pick<FileStat, "path" | "movePath">[]; overlapUnknown: boolean;
};

const sameFolder = process.platform === "win32" ? "replace(COALESCE(c.cwd,s.cwd), '/', char(92)) = replace(?, '/', char(92)) COLLATE NOCASE" : "COALESCE(c.cwd,s.cwd) = ?";

export class CheckpointRepo {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) { this.db = db; }

  /** Preserve the order even when checkpoint capture fails. */
  recordTeamTurn(sessionId: string, turnId: string): void {
    this.db.prepare("INSERT OR IGNORE INTO fabric_turns (session_id, turn_id) VALUES (?, ?)").run(sessionId, turnId);
  }

  discardTeamTurns(sessionId: string, turns: readonly string[] | "all"): void {
    this.db.prepare("DELETE FROM fabric_turns WHERE session_id = ? AND (? OR turn_id IN (SELECT value FROM json_each(?)))")
      .run(sessionId, Number(turns === "all"), JSON.stringify(turns));
  }

  /** One row per edit item and path so replay cannot move an old edit into a new claim. */
  recordTeamEdits(sessionId: string, turnId: string, itemId: string, paths: string[], at: number, cwd: string | null = null): void {
    this.db.prepare(`INSERT OR IGNORE INTO team_edits (session_id, turn_id, item_id, path, at, cwd)
      SELECT m.session_id, ?, ?, p.value, ?, ? FROM team_members m, json_each(?) p WHERE m.session_id = ?`)
      .run(turnId, itemId, at, cwd, JSON.stringify(paths), sessionId);
  }

  editsInFolder(cwd: string, since: number): EditRecord[] {
    return this.db.prepare(`SELECT e.session_id AS sessionId, e.turn_id AS turnId, e.path, e.at
      FROM team_edits e JOIN sessions s ON s.id = e.session_id WHERE ${sameFolder.replace("c.cwd", "e.cwd")} AND e.at >= ?
      ORDER BY e.at, e.rowid`).all(cwd, since) as EditRecord[];
  }

  /** A discarded turn still changed the shared folder. */
  turnFilesInFolder(cwd: string, since: number): TurnFiles[] {
    const rows = this.db.prepare(`SELECT c.session_id AS sessionId, c.turn_id AS turnId, c.started_at AS startedAt,
      c.ended_at AS endedAt, c.files, c.overlap_unknown AS overlapUnknown
      FROM turn_checkpoints c JOIN sessions s ON s.id = c.session_id
      WHERE ${sameFolder} AND NOT c.inherited AND c.started_at IS NOT NULL AND (c.ended_at IS NULL OR c.ended_at >= ?) AND (c.files IS NOT NULL OR c.overlap_unknown)
      ORDER BY c.rowid`).all(cwd, since) as (Omit<TurnFiles, "files" | "overlapUnknown"> & { files: string | null; overlapUnknown: number })[];
    return rows.map(r => ({ ...r, files: r.files ? JSON.parse(r.files) : [], overlapUnknown: !!r.overlapUnknown }));
  }

  previousCheckpoint(sessionId: string, turnId: string | null, startedAt?: number, cwd?: string): CheckpointRow | undefined {
    const anchor = this.db.prepare("SELECT rowid FROM turn_checkpoints WHERE session_id = ? AND turn_id = ?").get(sessionId, turnId);
    const folder = cwd ? " AND " + sameFolder : "";
    const args = cwd ? [cwd] : [];
    let row;
    if (anchor) {
      row = this.db.prepare(`SELECT c.turn_id FROM turn_checkpoints c JOIN sessions s ON s.id = c.session_id
        WHERE c.session_id = ? AND NOT c.inherited AND c.rowid < ? AND c.after IS NOT NULL ${folder} ORDER BY c.rowid DESC LIMIT 1`).get(sessionId, anchor.rowid!, ...args);
    } else {
      // A failed capture may still have a turn receipt. A later checkpoint must never become an earlier assignment's baseline.
      row = this.db.prepare(`SELECT f.turn_id FROM fabric_turns f JOIN turn_checkpoints c USING (session_id, turn_id) JOIN sessions s ON s.id = c.session_id
        WHERE f.session_id = ? AND NOT c.inherited AND c.after IS NOT NULL AND f.rowid < (SELECT rowid FROM fabric_turns WHERE session_id = ? AND turn_id = ?)
        ${folder} ORDER BY f.rowid DESC LIMIT 1`).get(sessionId, sessionId, turnId, ...args);
      if (!row && startedAt !== undefined) row = this.db.prepare(`SELECT c.turn_id FROM turn_checkpoints c JOIN sessions s ON s.id = c.session_id WHERE c.session_id = ?
        AND NOT c.inherited AND c.after IS NOT NULL AND c.ended_at <= ? ${folder} ORDER BY c.ended_at DESC, c.rowid DESC LIMIT 1`).get(sessionId, startedAt, ...args);
    }
    return row && this.getCheckpoint(sessionId, String(row.turn_id));
  }

  pathsBeforeClaim(sessionId: string, claimedAt: number, cwd: string): string[] {
    const rows = this.db.prepare(`SELECT DISTINCT f.value ->> 'path' AS path, f.value ->> 'movePath' AS moved
      FROM turn_checkpoints c JOIN sessions s ON s.id = c.session_id, json_each(c.files) f
      WHERE c.session_id = ? AND NOT c.inherited AND c.ended_at < ? AND ${sameFolder}`).all(sessionId, claimedAt, cwd);
    return [...new Set(rows.flatMap(r => [r.path, r.moved].filter((p): p is string => typeof p === "string")))];
  }

  concurrentTurn(cwd: string, sessionId: string, startedAt: number, endedAt: number): boolean {
    return !!this.db.prepare(`SELECT 1 FROM turn_checkpoints c JOIN sessions s ON s.id = c.session_id WHERE ${sameFolder}
      AND c.session_id != ? AND c.started_at <= ? AND (c.ended_at >= ? OR c.ended_at IS NULL) LIMIT 1`)
      .get(cwd, sessionId, endedAt, startedAt);
  }

  setCheckpointBefore(sessionId: string, turnId: string, before: string, startedAt = Date.now(), beforePretaken = false, teamId: string | null = null,
    cwd: string | null = null, branch: string | null = null): void {
    this.db
      .prepare(`INSERT INTO turn_checkpoints (session_id, turn_id, before, started_at, before_pretaken, team_id, cwd, checkout_branch)
        VALUES (?, ?, ?, ?, ?, COALESCE(?, (SELECT team_id FROM team_members WHERE session_id = ?)), ?, ?)
        ON CONFLICT(session_id, turn_id) DO UPDATE SET before = excluded.before, before_pretaken = excluded.before_pretaken,
        cwd = excluded.cwd, checkout_branch = excluded.checkout_branch`)
      .run(sessionId, turnId, before, startedAt, Number(beforePretaken), teamId, sessionId, cwd, branch);
  }

  setCheckpointEnded(sessionId: string, turnId: string, endedAt: number): void {
    this.db.prepare("UPDATE turn_checkpoints SET ended_at = ? WHERE session_id = ? AND turn_id = ?").run(endedAt, sessionId, turnId);
  }

  /** A fork owns the same snapshots without recording a second interval of work in the checkout. */
  inheritCheckpoint(sessionId: string, turnId: string, row: CheckpointRow): void {
    this.db.prepare(`INSERT INTO turn_checkpoints (session_id, turn_id, before, after, files, cwd, checkout_branch, ended_at, inherited)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`).run(sessionId, turnId, row.before, row.after, JSON.stringify(row.files), row.cwd, row.checkoutBranch, Date.now());
  }

  setCheckpointAfter(sessionId: string, turnId: string, after: string, files: unknown, overlapUnknown = false,
    planning?: PlanningCheckpoint): void {
    this.db.prepare(`UPDATE turn_checkpoints SET after = ?, files = ?, overlap_unknown = ?, ended_at = COALESCE(ended_at, ?),
      planning_period = COALESCE(planning_period, ?), planning_changes = COALESCE(planning_changes, ?)
      WHERE session_id = ? AND turn_id = ?`)
      .run(after, JSON.stringify(files), Number(overlapUnknown), Date.now(), planning?.periodId ?? null,
        planning ? JSON.stringify({ files: planning.files, concurrent: planning.concurrent }) : null, sessionId, turnId);
  }

  getCheckpoint(sessionId: string, turnId: string): CheckpointRow | undefined {
    const r = this.db.prepare(`SELECT turn_id AS turnId, before, after, files, cwd, checkout_branch AS checkoutBranch, team_id AS teamId, planning_changes AS planning, started_at AS startedAt,
      ended_at AS endedAt, before_pretaken AS beforePretaken, discarded, overlap_unknown AS overlapUnknown
      FROM turn_checkpoints WHERE session_id = ? AND turn_id = ?`).get(sessionId, turnId) as
      | (Omit<CheckpointRow, "files" | "planning" | "beforePretaken" | "discarded" | "overlapUnknown"> &
        { files: string | null; planning: string | null; beforePretaken: number; discarded: number; overlapUnknown: number }) | undefined;
    return r && { ...r, files: r.files ? JSON.parse(r.files) : null, planning: r.planning ? JSON.parse(r.planning) : null,
      beforePretaken: !!r.beforePretaken, discarded: !!r.discarded, overlapUnknown: !!r.overlapUnknown };
  }

  /** Insertion order also covers inherited checkpoints and turns with no transcript items. */
  checkpointHistory(sessionId: string) {
    return this.db.prepare(`SELECT c.turn_id AS turnId, c.before, c.after, COALESCE(c.cwd, s.cwd) AS cwd, c.checkout_branch AS checkoutBranch
      FROM turn_checkpoints c JOIN sessions s ON s.id = c.session_id
      WHERE c.session_id = ? AND c.discarded = 0 ORDER BY c.rowid`).all(sessionId) as
      (Pick<CheckpointRow, "turnId" | "before" | "after" | "checkoutBranch"> & { cwd: string })[];
  }

  /** Turn id → file stats, for rebuilding a session's view. */
  listTurnFiles(sessionId: string): Record<string, unknown> {
    const rows = this.db.prepare("SELECT turn_id, files FROM turn_checkpoints WHERE session_id = ? AND discarded = 0 AND files IS NOT NULL").all(sessionId) as { turn_id: string; files: string }[];
    return Object.fromEntries(rows.map((r) => [r.turn_id, JSON.parse(r.files)]));
  }

  markDiscarded(sessionId: string, turnIds?: string[]): void {
    const ids = turnIds ? JSON.stringify(turnIds) : null;
    this.db.prepare(`UPDATE turn_checkpoints SET discarded = 1,
      team_id = COALESCE(team_id, (SELECT team_id FROM team_members WHERE session_id = ?))
      WHERE session_id = ? AND (? IS NULL OR turn_id IN (SELECT value FROM json_each(?)))`).run(sessionId, sessionId, ids, ids);
  }

  checkpointTurns(sessionId: string): { turnId: string; protected: boolean }[] {
    const rows = this.db.prepare(`SELECT turn_id, c.team_id IS NOT NULL AS protected FROM turn_checkpoints c WHERE session_id = ? ORDER BY rowid`).all(sessionId);
    return rows.map(r => ({ turnId: String(r.turn_id), protected: !!r.protected }));
  }

  expiredCheckpointTurns(sessionId: string, cutoff: number): string[] {
    return this.db.prepare(`SELECT c.turn_id FROM turn_checkpoints c JOIN sessions s ON s.id = c.session_id
      WHERE s.id = ? AND s.archived = 1 AND c.team_id IS NULL AND COALESCE(c.ended_at, c.started_at) < ?
        AND NOT EXISTS (SELECT 1 FROM team_members WHERE session_id = s.id)`)
      .all(sessionId, cutoff).map(r => String(r.turn_id));
  }

  deleteCheckpoints(sessionId: string, turnIds: string[]): void {
    this.db.prepare("DELETE FROM turn_checkpoints WHERE session_id = ? AND turn_id IN (SELECT value FROM json_each(?))").run(sessionId, JSON.stringify(turnIds));
  }
}
