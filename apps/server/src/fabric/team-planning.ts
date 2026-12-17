import { ErrorCode, RpcError, type PlanningFlag } from "@terret/protocol";
import type { Repos } from "@terret/store";
import type { Notify } from "./live-team.ts";

/** The switch decision identifies a period across restarts and late checkpoint writes. */
export class TeamPlanning {
  private readonly repos: Repos;
  private readonly dataDir: string;
  private readonly notify: Notify;
  constructor(repos: Repos, dataDir: string, notify: Notify) {
    this.repos = repos;
    this.dataDir = dataDir;
    this.notify = notify;
  }

  checkpoint(sessionId: string) {
    const periodId = this.repos.planning.memberPeriod(sessionId);
    if (periodId !== undefined) return { periodId, dataDir: this.dataDir };
  }

  modeChanged(teamId: string, periodId: string | null, at: number): void {
    const closing = this.list(teamId).filter(card => card.planning.periodId !== periodId);
    this.repos.planning.setPeriod(teamId, periodId);
    for (const card of closing) this.notify("needsYou.updated", { ...card, resolvedAt: at });
  }

  list(teamId?: string, sessionId?: string, includeDismissed = false): PlanningFlag[] {
    const rows = this.repos.planning.listChangedTurns(teamId, sessionId, includeDismissed);
    const cards = new Map<string, PlanningFlag>();
    for (const row of rows) {
      const id = [row.teamId, "planning_changes", row.periodId, row.sessionId].join("/");
      let card = cards.get(id);
      if (!card) {
        card = { id, teamId: row.teamId, sessionId: row.sessionId, decisionId: null, kind: "planning_changes",
          summary: "Project files changed during Planning", createdAt: row.endedAt, resolvedAt: row.resolvedAt,
          planning: { periodId: row.periodId, files: [], turns: [], concurrent: false } };
        cards.set(id, card);
      }
      const { files, concurrent: observed } = JSON.parse(row.changes) as { files: string[]; concurrent: boolean };
      // A peer's before snapshot or a child edit receipt can arrive after the final checkpoint.
      const concurrent = observed || this.repos.checkpoints.concurrentTurn(row.cwd, row.sessionId, row.startedAt, row.endedAt);
      card.planning.turns.push({ turnId: row.turnId, files, concurrent });
      card.planning.concurrent ||= concurrent;
    }
    for (const card of cards.values()) {
      card.planning.files = [...new Set(card.planning.turns.flatMap(t => t.files))].sort();
      if (card.planning.concurrent) card.summary += " · may include changes by others";
    }
    return [...cards.values()];
  }

  updated(sessionId: string, periodId: string, turnId: string): void {
    const card = this.list(undefined, sessionId).find(c => c.planning.periodId === periodId && c.planning.turns.some(t => t.turnId === turnId));
    if (card) this.notify("needsYou.updated", card);
  }

  dismiss(id: string) {
    const [teamId, , , sessionId] = id.split("/");
    const card = this.list(teamId, sessionId, true).find(c => c.id === id);
    if (!card) throw new RpcError(ErrorCode.NotFound, "Unknown Planning flag");
    if (card.resolvedAt === null) {
      const at = Date.now();
      this.repos.planning.dismissChanges(card.teamId, card.planning.periodId, card.sessionId, at);
      this.notify("needsYou.updated", { ...card, resolvedAt: at });
    }
    return { ok: true as const };
  }
}
