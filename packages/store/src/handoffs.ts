import type { DatabaseSync } from "node:sqlite";

export type HandoffRecord = {
  id: string; sessionId: string; source: string; destination: string; worktree: string; gitDir: string;
  phase: "preparing" | "cleaning" | "retained";
  backup: { commonDir: string; path: string; marker: string } | null;
};

type RawHandoffRow = Omit<HandoffRecord, "backup"> & { backup: string | null };
const columns = `id, session_id AS sessionId, source, destination, worktree, git_dir AS gitDir, phase, backup`;
const decode = (row: RawHandoffRow): HandoffRecord => ({ ...row, backup: row.backup && JSON.parse(row.backup) });

export class HandoffRepo {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) { this.db = db; }

  beginHandoff(record: HandoffRecord) {
    const { id, sessionId, source, destination, worktree, gitDir, phase, backup } = record;
    this.db.prepare(`INSERT INTO handoff_recovery (id, session_id, source, destination, worktree, git_dir, phase, backup)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, sessionId, source, destination, worktree, gitDir, phase, backup && JSON.stringify(backup));
  }

  handoffs(): HandoffRecord[] {
    return (this.db.prepare(`SELECT ${columns} FROM handoff_recovery`).all() as RawHandoffRow[]).map(decode);
  }

  retainedForSession(sessionId: string): HandoffRecord[] {
    return (this.db.prepare(`SELECT ${columns} FROM handoff_recovery WHERE session_id = ? AND phase = 'retained'`)
      .all(sessionId) as RawHandoffRow[]).map(decode);
  }

  getHandoff(id: string): HandoffRecord | undefined {
    const row = this.db.prepare(`SELECT ${columns} FROM handoff_recovery WHERE id = ?`).get(id) as RawHandoffRow | undefined;
    return row && decode(row);
  }

  setHandoffPhase(id: string, phase: HandoffRecord["phase"]) {
    this.db.prepare("UPDATE handoff_recovery SET phase = ? WHERE id = ?").run(phase, id);
  }

  endHandoff(id: string) {
    this.db.prepare("DELETE FROM handoff_recovery WHERE id = ?").run(id);
  }
}
