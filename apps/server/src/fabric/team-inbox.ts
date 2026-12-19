import { memberActivity } from "../session-team.ts";
import { chatInput } from "@terret/acf-agent";
import { ErrorCode, Item, RpcError, TeamDecision, TeamDetail, TeamMessage, TeamTask, TeamThread, type ResultOf } from "@terret/protocol";
import type { Participant } from "@terret/acf-core";
import type { Repos } from "@terret/store";
import type { SessionCore } from "../session-core.ts";
import { value, type LiveTeam, type Notify } from "./live-team.ts";
import type { TeamPlanning } from "./team-planning.ts";
import type { TaskWorktrees } from "./task-worktrees.ts";
import { workNeeds } from "./work-approvals.ts";

function limitNotice(teamId: string, sessionId: string, name: string, createdAt: number, resolvedAt: number | null = null) {
  return { id: [teamId, "limit", sessionId, createdAt].join("/"), teamId, sessionId, createdAt, resolvedAt,
    kind: "usage_limit_reset", summary: name + "'s usage limit has reset", decisionId: null };
}

type Options = {
  sessions: SessionCore; notify: Notify; repos: Repos; planning: TeamPlanning; folders: TaskWorktrees;
  team(id: string): LiveTeam; enabled(): boolean; activeFolder(id: string): string | undefined;
};

export class TeamInbox {
  private readonly options: Options;
  constructor(options: Options) { this.options = options; }

  private read(teamId: string, op: string, args: object = {}) {
    return value(this.options.team(teamId).dispatch({ actor: { kind: "user" }, op, args }));
  }

  listTurns(teamId: string, before?: number): ResultOf<"team.turns"> {
    return this.options.repos.teamDeliveries.listActivity(teamId, before);
  }

  readTurn(teamId: string, sessionId: string, turnId: string): Item[] {
    const { items, teamDeliveries } = this.options.repos;
    if (!teamDeliveries.hasActivity(teamId, sessionId, turnId)) throw new RpcError(ErrorCode.NotFound, "Unknown team turn");
    return items.listTurnItems(sessionId, turnId).flatMap<Item>(row => {
      const item = Item.parse(row);
      if (item.kind !== "user_message") return [item];
      const input = chatInput(item);
      return input.length ? [{ ...item, input }] : [];
    });
  }

  threads(teamId: string) {
    return TeamThread.omit({ unreadCount: true }).array().parse(this.read(teamId, "threads.list"))
      .map(thread => ({ ...thread, unreadCount: this.options.repos.teams.unread(teamId, thread.name) }));
  }

  get(teamId: string) {
    const team = this.options.repos.teams.getTeam(teamId);
    if (!team) throw new RpcError(ErrorCode.NotFound, "Unknown team");
    const { goal, teamMode } = TeamDetail.pick({ goal: true, teamMode: true }).parse(this.read(teamId, "team.status"));
    const roster = this.read(teamId, "participants.list", { includeRemoved: true }) as Participant[];
    const participants = new Map(roster.map(p => [p.id, p]));
    const project = this.options.enabled() ? this.options.repos.projects.getProject(team.projectId) : undefined;
    const members = this.options.repos.teams.members(teamId).map(m => {
      const s = this.options.sessions.publicSummary(this.options.sessions.entry(m.sessionId));
      const participant = participants.get(s.id);
      const workFolder = this.options.activeFolder(s.id);
      return { sessionId: s.id, displayName: m.displayName, harness: s.harness, model: s.settings.model, mode: s.settings.mode, workFolder,
        effort: s.settings.effort, autoResume: s.autoResume, held: !!m.held, presence: s.presence ?? "offline" as const,
        role: participant?.role, permissions: participant?.permissions ?? [], ...memberActivity(this.options.sessions, s.id, s.team && project?.path, workFolder) };
    });
    const threads = this.threads(teamId);
    const formerNames = Object.fromEntries(roster.filter(p => p.removed).map(p => [p.id, p.displayName]));
    const listed = TeamTask.array().parse(this.read(teamId, "tasks.list"));
    const worktrees = new Map(listed.filter(t => !t.parent).map(t => [t.id, this.options.folders.describe(this.options.team(teamId), t.id)]));
    const tasks = listed.map(t => ({ ...t, worktree: worktrees.get(t.workspaceTaskId),
      reviews: t.reviews.map(r => ({ ...r, checkoutFolder: r.state === "claimed" && !r.stale ? this.options.folders.reviewFolder(teamId, r.id, r.reviewer) : undefined })) }));
    const plan = teamMode === "planning" ? TeamDetail.pick({ planStatus: true, planDecisionId: true }).parse(this.read(teamId, "team.planStatus")) : { planStatus: null };
    const defaultWorkspace = this.read(teamId, "work.workspaceDefault") as "shared" | "worktree";
    const unconfirmed = this.options.repos.teamDeliveries.unconfirmed(teamId)
      .map(({ sessionId, dispatchId, thread, number }) => ({ sessionId, dispatchId, thread, number }));
    return { ...team, ...(unconfirmed.length && { unconfirmed }), defaultWorkspace, state: goal.state, goal, members, formerNames, threads, tasks, teamMode, ...plan };
  }

  readThread(teamId: string, thread: string, after?: number, limit?: number, before?: number) {
    const messages = TeamMessage.array().parse(this.read(teamId, "messages.read", { thread, after, limit, before }));
    const last = messages.at(-1);
    if (last && this.options.repos.teams.markReadThrough(teamId, last.thread, last.number)) this.options.notify("team.updated", { teamId });
    return messages;
  }

  decisions(teamId: string) { return TeamDecision.array().parse(this.read(teamId, "decisions.list")); }

  needs(teamId?: string) {
    const ids = teamId ? [teamId] : this.options.repos.teams.list().map(t => t.id);
    const decisions = this.options.repos.teams.listNeeds(teamId).map(card => card.kind === "finish" ? { ...card,
      unmergedTasks: TeamDecision.parse(this.read(card.teamId, "decisions.get", { id: card.decisionId })).unmergedTasks } : card);
    return [...decisions, ...this.limitNotices(teamId), ...ids.flatMap(id => this.options.folders.needs(this.options.team(id))), ...this.options.planning.list(teamId),
      ...ids.flatMap(id => workNeeds(this.options.team(id)))].sort((a, b) => a.createdAt - b.createdAt);
  }

  private limitNotices(teamId?: string) {
    return this.options.repos.teams.limitNotices(teamId).map(r => limitNotice(r.teamId, r.sessionId, r.name, r.createdAt));
  }

  dismiss(id: string) {
    const [teamId, kind] = id.split("/");
    if (kind !== "limit") return this.options.folders.alerts.dismiss(id) ? { ok: true as const } : this.options.planning.dismiss(id);
    const card = this.limitNotices(teamId).find(c => c.id === id);
    if (card) {
      this.options.repos.teams.clearLimitNotice(card.sessionId);
      this.options.notify("needsYou.updated", { ...card, resolvedAt: Date.now() });
    }
    return { ok: true as const };
  }

  limitNoticeChanged(id: string, previous: number | null, next: number | null): void {
    const m = this.options.repos.teams.getTeamMember(id);
    if (!m) return;
    if (previous !== null) this.options.notify("needsYou.updated", limitNotice(m.teamId, id, m.displayName, previous, Date.now()));
    if (next !== null) this.options.notify("needsYou.updated", limitNotice(m.teamId, id, m.displayName, next));
  }
}
