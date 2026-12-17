import type { NeedsYouItem } from "@terret/protocol";
import type { TurnQueueRepo } from "./turn-queue.ts";
import type { Store } from "./store.ts";

export type TeamRow = { id: string; projectId: string; name: string; createdAt: number };
export type TeamMemberRow = {
  teamId: string; sessionId: string; displayName: string; held: boolean; joinedAt: number;
  /** Zero when clear, null when exhausted without a reported reset. */
  rateLimitResetAt: number | null;
};

const cardColumns = `id, team_id AS teamId, decision_id AS decisionId, session_id AS sessionId,
  kind, summary, created_at AS createdAt, resolved_at AS resolvedAt`;

export class TeamRepo {
  private readonly store: Store;
  private readonly queue: TurnQueueRepo;

  constructor(store: Store, queue: TurnQueueRepo) {
    this.store = store;
    this.queue = queue;
  }

  private get db() { return this.store.db; }

  insertTeam(team: TeamRow): void {
    this.db.prepare("INSERT INTO teams (id, project_id, name, created_at) VALUES (?, ?, ?, ?)").run(team.id, team.projectId, team.name, team.createdAt);
  }

  list(projectId?: string) {
    return this.db.prepare(`SELECT id, project_id AS projectId, name, created_at AS createdAt, state FROM teams
      WHERE (? IS NULL OR project_id = ?) ORDER BY created_at, rowid`).all(projectId ?? null, projectId ?? null) as
      (TeamRow & { state: "active" | "done" })[];
  }

  getTeam(id: string): TeamRow | undefined {
    return this.db.prepare("SELECT id, project_id AS projectId, name, created_at AS createdAt FROM teams WHERE id = ?").get(id) as TeamRow | undefined;
  }

  projectTeamIds(projectId: string): string[] {
    return this.db.prepare("SELECT id FROM teams WHERE project_id = ?").all(projectId).map(r => String(r.id));
  }

  hasTeamHistory(sessionId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM team_membership_history WHERE session_id = ? LIMIT 1").get(sessionId);
  }

  insertTeamMember(m: Omit<TeamMemberRow, "rateLimitResetAt">): void {
    this.db.prepare("INSERT INTO team_members (team_id, session_id, display_name, held, joined_at) VALUES (?, ?, ?, ?, ?)").run(m.teamId, m.sessionId, m.displayName, Number(m.held), m.joinedAt);
  }

  getTeamMember(sessionId: string): TeamMemberRow | undefined {
    const r = this.db.prepare(`SELECT team_id AS teamId, session_id AS sessionId, display_name AS displayName,
      held, joined_at AS joinedAt, rate_limit_reset_at AS rateLimitResetAt FROM team_members JOIN sessions ON sessions.id = session_id WHERE session_id = ?`).get(sessionId) as
      | (Omit<TeamMemberRow, "held"> & { held: number }) | undefined;
    return r && { ...r, held: r.held === 1 };
  }

  setMemberHeld(sessionId: string, held: boolean): void {
    this.db.prepare("UPDATE team_members SET held = ? WHERE session_id = ?").run(Number(held), sessionId);
  }

  holdAfterLimit(sessionId: string, at: number): void {
    this.db.prepare("UPDATE team_members SET held = 1, limit_notice_at = ? WHERE session_id = ?").run(at, sessionId);
  }

  clearLimitNotice(sessionId: string): void {
    this.db.prepare("UPDATE team_members SET limit_notice_at = NULL WHERE session_id = ?").run(sessionId);
  }

  accountLimit(harness: string, now: number): { resetAt: number | null } | undefined {
    return this.db.prepare(`SELECT reset_at AS resetAt FROM fabric_account_limits WHERE harness = ?
      AND (reset_at IS NULL OR reset_at > ?)`).get(harness, now) as { resetAt: number | null } | undefined;
  }

  setAccountLimit(harness: string, resetAt: number | null): void {
    if (resetAt === 0) this.db.prepare("DELETE FROM fabric_account_limits WHERE harness = ?").run(harness);
    else this.db.prepare(`INSERT INTO fabric_account_limits (harness, reset_at) VALUES (?, ?) ON CONFLICT (harness)
      DO UPDATE SET reset_at = excluded.reset_at`).run(harness, resetAt);
  }

  membersUsingHarness(harness: string): string[] {
    return this.db.prepare("SELECT session_id FROM team_members JOIN sessions ON sessions.id = session_id WHERE harness = ?")
      .all(harness).map(row => String(row.session_id));
  }

  markHeldByFinish(teamId: string): void {
    this.db.prepare("UPDATE team_members SET held_by_finish = 1 WHERE team_id = ? AND held = 0").run(teamId);
  }

  heldByFinish(teamId: string): string[] {
    return this.db.prepare("SELECT session_id FROM team_members WHERE team_id = ? AND held_by_finish = 1")
      .all(teamId).map(row => String(row.session_id));
  }

  reopen(teamId: string): void {
    this.store.transaction(() => {
      this.db.prepare("UPDATE team_members SET held_by_finish = 0 WHERE team_id = ?").run(teamId);
      this.db.prepare("UPDATE teams SET state = 'active' WHERE id = ?").run(teamId);
    });
  }

  finish(teamId: string): void {
    this.db.prepare("UPDATE teams SET state = 'done' WHERE id = ?").run(teamId);
  }

  removeTeamMember(sessionId: string, limited = false, keepSoloMessages = false): void {
    this.store.transaction(() => {
      this.queue.removeMemberInputs(sessionId, limited, keepSoloMessages);
      this.db.prepare("DELETE FROM team_members WHERE session_id = ?").run(sessionId);
    });
  }

  members(teamId: string) {
    return this.db.prepare(`SELECT m.session_id AS sessionId, m.display_name AS displayName, m.held,
      s.rate_limit_reset_at AS resetAt, s.harness, s.cwd FROM team_members m JOIN sessions s ON s.id = m.session_id
      WHERE m.team_id = ? ORDER BY m.joined_at, m.rowid`).all(teamId) as
      { sessionId: string; displayName: string; held: number; resetAt: number | null; harness: string; cwd: string }[];
  }

  group(id: string) {
    return this.db.prepare(`SELECT m.team_id AS teamId, s.harness FROM team_members m
      JOIN sessions s ON s.id = m.session_id WHERE s.id = ?`).get(id) as { teamId: string; harness: string } | undefined;
  }

  unread(teamId: string, thread: string): number {
    return Number(this.db.prepare("SELECT count(*) AS n FROM team_unread WHERE team_id = ? AND thread = ?").get(teamId, thread)!.n);
  }

  recordUnread(teamId: string, thread: string, number: number): void {
    this.db.prepare("INSERT OR IGNORE INTO team_unread VALUES (?, ?, ?)").run(teamId, thread, number);
  }

  markReadThrough(teamId: string, thread: string, number: number): boolean {
    return !!this.db.prepare("DELETE FROM team_unread WHERE team_id = ? AND thread = ? AND number <= ?")
      .run(teamId, thread, number).changes;
  }

  listNeeds(teamId?: string) {
    return this.db.prepare(`SELECT ${cardColumns} FROM needs_you WHERE resolved_at IS NULL
      AND (? IS NULL OR team_id = ?) ORDER BY created_at, rowid`).all(teamId ?? null, teamId ?? null) as
        Pick<NeedsYouItem, "id" | "teamId" | "decisionId" | "sessionId" | "kind" | "summary" | "createdAt" | "resolvedAt">[];
  }

  limitNotices(teamId?: string) {
    return this.db.prepare(`SELECT m.session_id AS sessionId, m.team_id AS teamId, m.display_name AS name,
      s.limit_resume_at AS createdAt FROM team_members m JOIN sessions s ON s.id = m.session_id
      WHERE s.rate_limit_reset_at = 0 AND m.limit_notice_at = s.limit_resume_at
      AND (? IS NULL OR team_id = ?)`).all(teamId ?? null, teamId ?? null) as
      { sessionId: string; teamId: string; name: string; createdAt: number }[];
  }

  card(id: string) {
    return this.db.prepare(`SELECT ${cardColumns} FROM needs_you WHERE id = ?`).get(id) as NeedsYouItem | undefined;
  }

  request(item: NeedsYouItem): boolean {
    return !!this.db.prepare(`INSERT INTO needs_you (id, team_id, decision_id, session_id, kind, summary, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (team_id, decision_id) DO UPDATE SET
        id = excluded.id, summary = excluded.summary, created_at = excluded.created_at, resolved_at = NULL
        WHERE needs_you.resolved_at IS NOT NULL`)
      .run(item.id, item.teamId, item.decisionId, item.sessionId, item.kind, item.summary, item.createdAt).changes;
  }

  resolve(teamId: string, decisionId: string, at: number) {
    return this.db.prepare(`UPDATE needs_you SET resolved_at = ? WHERE team_id = ? AND decision_id = ? AND resolved_at IS NULL
      RETURNING ${cardColumns}`).get(at, teamId, decisionId) as NeedsYouItem | undefined;
  }
}
