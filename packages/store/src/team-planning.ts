import type { DatabaseSync } from "node:sqlite";

type TurnRow = {
  teamId: string; periodId: string; sessionId: string; turnId: string; cwd: string;
  startedAt: number; endedAt: number; changes: string; resolvedAt: number | null;
};

export class TeamPlanningRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  memberPeriod(sessionId: string): string | undefined {
    return this.db.prepare(`SELECT t.planning_period FROM teams t JOIN team_members m ON m.team_id = t.id
      WHERE m.session_id = ? AND t.planning_period IS NOT NULL`).get(sessionId)?.planning_period as string | undefined;
  }

  setPeriod(teamId: string, periodId: string | null): void {
    this.db.prepare("UPDATE teams SET planning_period = ? WHERE id = ? AND planning_period IS NOT ?")
      .run(periodId, teamId, periodId);
  }

  listChangedTurns(teamId?: string, sessionId?: string, includeDismissed = false): TurnRow[] {
    return this.db.prepare(`SELECT t.id AS teamId, c.planning_period AS periodId, c.session_id AS sessionId,
      c.turn_id AS turnId, COALESCE(c.cwd, s.cwd) AS cwd, c.started_at AS startedAt, c.ended_at AS endedAt, c.planning_changes AS changes,
      d.resolved_at AS resolvedAt FROM turn_checkpoints c JOIN teams t ON t.id = c.team_id AND t.planning_period = c.planning_period
      JOIN sessions s ON s.id = c.session_id LEFT JOIN planning_dismissals d
      ON d.team_id = t.id AND d.period_id = c.planning_period AND d.session_id = c.session_id
      WHERE c.planning_period IS NOT NULL AND (? IS NULL OR t.id = ?) AND (? IS NULL OR c.session_id = ?)
      AND (? OR d.resolved_at IS NULL) ORDER BY c.ended_at, c.rowid`)
      .all(teamId ?? null, teamId ?? null, sessionId ?? null, sessionId ?? null, Number(includeDismissed)) as TurnRow[];
  }

  dismissChanges(teamId: string, periodId: string, sessionId: string, at: number): void {
    this.db.prepare("INSERT INTO planning_dismissals (team_id, period_id, session_id, resolved_at) VALUES (?, ?, ?, ?)")
      .run(teamId, periodId, sessionId, at);
  }
}
