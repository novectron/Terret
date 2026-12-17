import { relativePath } from "@terret/platform";
import { requireTeamSuggestion, acceptTeamSuggestion, dismissTeamSuggestion, settleTeamSuggestion } from "../session-team-suggestions.ts";
import { setRateLimits } from "../session-rate-limit.ts";
import { registerTeamSession, prepareTeamJoin, insertTeamMember, activateTeamMember } from "../session-team.ts";
import { projectForSession } from "../projects.ts";
import { probeHarness } from "../harness-registry.ts";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { isReservedName, sanitizeName } from "@terret/acf-agent";
import { ErrorCode, RpcError, type ParamsOf, type TeamAgent, type TeamDetail, type TeamSuggestionItem } from "@terret/protocol";
import type { NewSessionRow, Repos, SessionRow, TeamRow } from "@terret/store";
import type { SessionCore } from "../session-core.ts";
import type { SettingsService } from "../settings.ts";
import { value, type LiveTeam } from "./live-team.ts";
import type { TeamTurns } from "./team-turns.ts";

type Options = {
  sessions: SessionCore; settings: SettingsService; dataDir: string;
  repos: Repos; turns: TeamTurns; teams: Map<string, LiveTeam>;
  team(id: string): LiveTeam; enabled(): boolean; drain(team: LiveTeam): void; detail(id: string): TeamDetail;
  report(team: LiveTeam, id: string): void;
};
const user = { kind: "user" } as const;
const hostActor = { kind: "host" } as const;

export class TeamRoster {
  private readonly options: Options;
  constructor(options: Options) { this.options = options; }

  initialize(teamId: string): void {
    const team = this.options.team(teamId);
    const members = this.options.repos.teams.members(teamId);
    const roster = value(team.dispatch({ actor: hostActor, op: "participants.list", args: {} })) as { id: string }[];
    for (const p of roster) {
      if (!members.some(m => m.sessionId === p.id)) {
        value(team.dispatch({ actor: hostActor, op: "participants.remove", args: { id: p.id } }));
      }
    }
    for (const m of members) {
      const p = team.dispatch({ actor: hostActor, op: "participants.get", args: { id: m.sessionId } });
      if (!p.ok && p.error.code === "not_found") this.join(teamId, m.sessionId, m.displayName);
    }
    for (const m of members) {
      this.options.turns.interruptOrphan(m.sessionId, team, "restart");
      this.options.report(team, m.sessionId);
    }
    this.options.drain(team);
  }

  /** The Terret membership transaction owns the new identity. Its first presence report drains after commit. */
  join(teamId: string, id: string, displayName: string): void {
    const args = { id, displayName, userName: this.options.settings.get().profile.name || "User" };
    value(this.options.team(teamId).kernel.dispatch({ actor: hostActor, op: "participants.add", args }));
  }

  shared(teamId: string, sessionId: string): boolean {
    const members = this.options.repos.teams.members(teamId);
    const cwd = members.find(m => m.sessionId === sessionId)?.cwd;
    if (!cwd) return false;
    const project = this.options.repos.projects.getProject(this.options.repos.teams.getTeam(teamId)!.projectId)!;
    return relativePath(project.path, cwd) === "" || members.some(m => m.sessionId !== sessionId && relativePath(m.cwd, cwd) === "");
  }

  private async checkAgents(agents: TeamAgent[], existingName?: string): Promise<void> {
    if (!this.options.enabled()) throw new RpcError(ErrorCode.Conflict, "Enable Terret integrations to create team members");
    const names = new Set<string>();
    for (const displayName of [...agents.map(a => a.displayName), ...(existingName === undefined ? [] : [existingName])]) {
      const name = sanitizeName(displayName);
      if (!name || isReservedName(name, this.options.settings.get().profile.name) || names.has(name.toLowerCase())) {
        throw new RpcError(ErrorCode.InvalidParams, "Choose distinct agent names that are separate from the user's name");
      }
      names.add(name.toLowerCase());
    }
    for (const harness of new Set(agents.map(a => a.harness))) {
      const { team } = await probeHarness(this.options.sessions, harness);
      if (!team.capable) throw new RpcError(ErrorCode.Conflict, team.reason ?? `${harness} does not support teams`);
    }
  }

  private newSession(team: TeamRow, agent: TeamAgent): SessionRow {
    const id = randomUUID(), now = Date.now(), displayName = sanitizeName(agent.displayName);
    const row: NewSessionRow = { id, projectId: team.projectId, harness: agent.harness, nativeId: null, coreTextSource: null, autoResume: agent.autoResume,
      cwd: projectForSession(this.options.sessions, team.projectId).path, title: displayName, usage: null, archived: false, worktree: null,
      settings: { model: agent.model, effort: agent.effort, suspendedControls: agent.suspendedControls, mode: agent.mode, planMode: false }, createdAt: now, updatedAt: now };
    this.options.repos.sessions.insertSession(row);
    this.options.repos.teams.insertTeamMember({ sessionId: id, teamId: team.id, displayName, held: false, joinedAt: now });
    this.inheritLimit(id);
    return this.options.repos.sessions.getSession(id)!;
  }

  async create(projectId: string, goal: string, agents: TeamAgent[], name?: string, defaultWorkspace?: "shared" | "worktree") {
    await this.checkAgents(agents);
    return this.createRoster(projectId, name ?? goal.slice(0, 60), agents, { goal }, defaultWorkspace);
  }

  async fromSession(sessionId: string, displayName: string, agents: TeamAgent[], defaultWorkspace?: "shared" | "worktree", autoResume?: boolean,
    suggestion?: ParamsOf<"team.fromSession">["suggestion"]) {
    await this.checkAgents(agents, displayName);
    const session = await prepareTeamJoin(this.options.sessions, sessionId);
    if (this.options.repos.sessions.getSession(sessionId)?.archived) throw new RpcError(ErrorCode.Conflict, "The session is archived");
    const proposal = suggestion && requireTeamSuggestion(this.options.sessions, sessionId, suggestion.id);
    return this.createRoster(session.projectId, session.title, agents, { sessionId, displayName: sanitizeName(displayName), autoResume,
      ...(suggestion && proposal && { goal: suggestion.goal, proposal }) }, defaultWorkspace);
  }

  acceptSuggestion(sessionId: string, id: string) { return acceptTeamSuggestion(this.options.sessions, sessionId, id); }

  dismissSuggestion(sessionId: string, id: string) {
    dismissTeamSuggestion(this.options.sessions, sessionId, id);
    return { ok: true as const };
  }

  private async createRoster(projectId: string, name: string, agents: TeamAgent[],
    brief: { goal: string } | { sessionId: string; displayName: string; autoResume?: boolean;
      goal?: string; proposal?: TeamSuggestionItem }, defaultWorkspace?: "shared" | "worktree") {
    if (!this.options.enabled()) throw new RpcError(ErrorCode.Conflict, "Enable Terret integrations to create a team");
    projectForSession(this.options.sessions, projectId);
    const team = { id: randomUUID(), projectId, name, createdAt: Date.now() };
    // Publish the Terret roster only after its kernel can open and accept the Goal. Effects wait for that commit.
    let rows: SessionRow[];
    try {
      rows = this.options.repos.transaction(() => {
        this.options.repos.teams.insertTeam(team);
        const live = this.options.team(team.id);
        if (defaultWorkspace) value(live.kernel.dispatch({ actor: user, op: "work.setWorkspace", args: { workspace: defaultWorkspace } }));
        if ("sessionId" in brief) {
          insertTeamMember(this.options.sessions, brief.sessionId, team.id, brief.displayName);
          if (brief.autoResume !== undefined) this.options.repos.sessions.updateSession(brief.sessionId, { autoResume: brief.autoResume });
          if (!brief.goal) this.options.sessions.turnQueue.record(brief.sessionId, { origin: "private", input: [{ type: "text",
            text: "Draft the team's Goal from this chat. Include what's been done, key files, decisions so far and open questions. Raise a goal decision with the draft in body.text so I can edit and approve it in Needs you." }] });
        }
        const sessions = agents.map(a => this.newSession(team, a));
        for (const s of sessions) this.join(team.id, s.id, s.title);
        if (brief.goal) value(live.kernel.dispatch({ actor: user, op: "raise", args: { kind: "goal", body: { text: brief.goal } } }));
        return sessions;
      });
    } catch (err) {
      const failed = this.options.teams.get(team.id);
      if (failed) {
        failed.kernel.close();
        this.options.teams.delete(team.id);
        rmSync(join(this.options.dataDir, "teams", team.id + ".sqlite"), { force: true });
      }
      throw err;
    }
    const checkpoints = rows.map(row => registerTeamSession(this.options.sessions, row));
    if ("sessionId" in brief) {
      if (brief.proposal) settleTeamSuggestion(this.options.sessions, brief.sessionId, brief.proposal, "created");
      checkpoints.push(activateTeamMember(this.options.sessions, brief.sessionId));
      this.options.sessions.turnQueue.reconsider(brief.sessionId);
    }
    await Promise.all(checkpoints);
    const live = this.options.team(team.id);
    for (const row of rows) this.options.report(live, row.id);
    return this.options.detail(team.id);
  }

  inheritLimit(id: string): void {
    const group = this.options.repos.teams.group(id);
    if (!group) return;
    const limit = this.options.repos.teams.accountLimit(group.harness, Date.now());
    if (limit) {
      const own = this.options.repos.sessions.getSession(id)!.rateLimitResetAt;
      const latest = Math.max(limit.resetAt ?? 0, own ?? 0);
      this.options.repos.sessions.updateSession(id, { rateLimitResetAt: latest > Date.now() ? latest : null, limitResumeAt: null });
    }
  }

  rateLimit(id: string, resetAt: number | null, record?: () => void): void {
    const group = this.options.repos.teams.group(id);
    if (!group) return;
    const teams = this.options.repos.teams;
    setRateLimits(this.options.sessions, teams.membersUsingHarness(group.harness), resetAt, () => {
      teams.setAccountLimit(group.harness, resetAt);
      record?.();
    });
  }
}
