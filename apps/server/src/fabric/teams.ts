import { reconcileSteer } from "../team-steer-recovery.ts";
import { interrupt } from "../session-input.ts";
import { releaseTaskFolder, memberPresence, memberBackground, memberActivity, hold } from "../session-team.ts";
import { insideFolder } from "@terret/platform";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { formatItem, sharedFolderLine, teamManual } from "@terret/acf-agent";
import { createHost, createKernel, type Actor, type Envelope } from "@terret/acf-core";
import {
  ErrorCode, RpcError, TeamDecision, TeamMessage, TeamTask, TeamThread,
  type ParamsOf, type Presence, type SessionEvent,
} from "@terret/protocol";
import type { Repos, TeamRow, TurnQueueRow } from "@terret/store";
import type { Logger } from "../log.ts";
import type { SessionCore } from "../session-core.ts";
import type { SettingsService } from "../settings.ts";
import { checkoutIdentity, previewFile, resolveTeamFile, type FileOrigin } from "./file-refs.ts";
import { TeamEffects } from "./team-effects.ts";
import { value, type LiveTeam, type Notify } from "./live-team.ts";
import { TeamPlanning } from "./team-planning.ts";
import { isTeamTurn, TeamTurns } from "./team-turns.ts";
import { teamToolCall, type MemberTools } from "./tool-servers.ts";
import { TeamWork } from "./team-work.ts";
import { workNeeds } from "./work-approvals.ts";
import { TaskWorktrees } from "./task-worktrees.ts";
import { TaskFolderTurns } from "./task-folder-turns.ts";

import { TeamRoster } from "./team-roster.ts";
import { TeamInbox } from "./team-inbox.ts";

type Options = { sessions: SessionCore; settings: SettingsService; dataDir: string; notify: Notify; log: Logger };
const user = { kind: "user" } as const;
const hostActor = { kind: "host" } as const;

export class TeamService {
  readonly planning: TeamPlanning;
  readonly folders: TaskWorktrees;
  readonly folderTurns: TaskFolderTurns;
  private readonly opts: Options;
  readonly repos: Repos;
  private readonly teams = new Map<string, LiveTeam>();
  private readonly turns: TeamTurns;
  private readonly effects: TeamEffects;
  private readonly work: TeamWork;
  private readonly activity = new Map<string, string>();
  readonly roster: TeamRoster;
  readonly inbox: TeamInbox;
  private timer?: NodeJS.Timeout;
  constructor(opts: Options) {
    this.opts = opts;
    this.repos = opts.sessions.repos;
    this.planning = new TeamPlanning(this.repos, opts.dataDir, opts.notify);
    this.turns = new TeamTurns(this.repos);
    this.folders = new TaskWorktrees(this.repos, opts.dataDir, (folder, review) => releaseTaskFolder(opts.sessions, folder, review), opts.notify, agent => {
      const text = formatItem({ kind: "notice", text: "Your detached review checkout is ready." });
      opts.sessions.turnQueue.record(agent, { origin: "fabric", input: [{ type: "text", text }] });
      opts.sessions.turnQueue.wake(agent);
    });
    this.folderTurns = new TaskFolderTurns(this.folders, opts.sessions.checkpoints, this.repos, opts.log);
    this.work = new TeamWork(this.repos, opts.sessions.revisions, this.folders);
    this.effects = new TeamEffects(this.repos, opts.sessions, opts.notify, opts.log, this.work, this.planning, async (team, agent, task) => {
      const turn = team.kernel.turn(agent), tree = this.folders.info(team.id, task);
      if (turn && tree?.state === "ready") await this.folderTurns.claimed(team, agent, turn.turnId, tree.folder);
    });
    this.inbox = new TeamInbox({ ...opts, repos: this.repos, planning: this.planning, folders: this.folders,
      team: id => this.team(id), enabled: () => this.enabled(), activeFolder: id => this.activeFolder(id) });
    this.roster = new TeamRoster({ ...opts, repos: this.repos, turns: this.turns, teams: this.teams,
      team: id => this.team(id), enabled: () => this.enabled(), drain: team => this.effects.drain(team),
      detail: id => this.inbox.get(id), report: (team, id) => this.report(team, id) });
    opts.sessions.fabric = this;
    let enabled = this.enabled();
    opts.settings.onChange(() => {
      const next = this.enabled();
      if (enabled === next) return;
      enabled = next;
      if (enabled) for (const team of this.teams.values()) {
        for (const m of this.repos.teams.members(team.id)) {
          this.report(team, m.sessionId);
          opts.sessions.turnQueue.reconsider(m.sessionId);
        }
      }
    });
  }

  private enabled() {
    const { enabled, agentTeams } = this.opts.settings.get().integrations;
    return enabled && agentTeams;
  }

  start(): void {
    for (const row of this.repos.teams.list()) this.roster.initialize(row.id);
    this.timer = setInterval(() => {
      try { this.advance(1000); } catch (err) { this.opts.log.error("team clock failed", { err: String(err) }); }
    }, 1000).unref();
  }

  stopClock(): void { clearInterval(this.timer); }

  async close(): Promise<void> {
    this.stopClock();
    await Promise.all([...this.teams.keys()].map(id => this.closeTeam(id)));
    await this.folderTurns.settled();
  }

  /** Release the exclusive SQLite handle before removing a project's team files on Windows. */
  async closeTeam(id: string): Promise<void> {
    const team = this.teams.get(id);
    if (!team) return;
    await this.work.settled(id);
    await this.effects.settled(id);
    if (this.teams.get(id) !== team) return;
    team.kernel.close();
    this.teams.delete(id);
  }

  private team(id: string): LiveTeam {
    const row = this.repos.teams.getTeam(id);
    if (!row) throw new RpcError(ErrorCode.NotFound, "Unknown team");
    const existing = this.teams.get(id);
    if (existing) return existing;
    const dir = join(this.opts.dataDir, "teams");
    mkdirSync(dir, { recursive: true });
    let changed: { work: boolean; membership: boolean } | undefined;
    const kernel = createKernel({
      onChanged: change => { changed = change; },
      file: join(dir, id + ".sqlite"),
      prepareWorkspace: (request, agent) => this.folders.prepare(id, request, agent),
      // Keep team steers out of private and unclassified turns.
      canDeliver: (mode, kind) => this.enabled() && (mode !== "steer" || kind === "fabric"),
      fileRefOrigin: (sender, turnId) => this.fileRefOrigin(row, sender, turnId),
      validateFileRef: (path, origin) => this.fileRef(row.id, path, origin) !== undefined,
    });
    const dispatch = (envelope: Envelope) => {
      const result = kernel.dispatch(envelope);
      const refresh = changed;
      changed = undefined;
      if (refresh?.work || refresh?.membership) this.cleanReviews(team);
      if (refresh?.work || refresh?.membership || envelope.op === "work.setWorkspace") this.folders.needs(team);
      this.effects.drain(team, !!refresh);
      return result;
    };
    const team: LiveTeam = { id, kernel, dispatch, host: createHost({ dispatch }) };
    this.teams.set(id, team);
    return team;
  }

  join(teamId: string, id: string, name: string) { this.roster.join(teamId, id, name); }
  get(teamId: string) { return this.inbox.get(teamId); }
  decisions(teamId: string) { return this.inbox.decisions(teamId); }
  needs(teamId?: string) { return this.inbox.needs(teamId); }
  inheritLimit(id: string) { this.roster.inheritLimit(id); }
  rateLimit(id: string, resetAt: number | null, record?: () => void) { this.roster.rateLimit(id, resetAt, record); }
  limitNoticeChanged(id: string, previous: number | null, next: number | null) { this.inbox.limitNoticeChanged(id, previous, next); }

  private fileRefOrigin(team: TeamRow, sender: Actor, turnId?: string) {
    const project = this.repos.projects.getProject(team.projectId)!;
    const cwd = sender.kind === "agent" ? (turnId && this.folderTurns.postingCwd(sender.id, turnId)) || this.repos.sessions.getSession(sender.id)?.cwd : project.path;
    if (!cwd) return null;
    if (!insideFolder(this.opts.dataDir, cwd)) return JSON.stringify({ cwd } satisfies FileOrigin);
    const root = this.folders.registeredRoot(team.id, cwd);
    const identity = root && checkoutIdentity(root);
    return root && identity ? JSON.stringify({ cwd, checkout: { root, identity } } satisfies FileOrigin) : null;
  }

  private fileRef(teamId: string, path: string, stored: string | null) {
    if (!stored) return;
    const origin = JSON.parse(stored) as FileOrigin;
    if (origin.checkout && this.folders.registeredRoot(teamId, origin.cwd) !== origin.checkout.root) return;
    return resolveTeamFile(path, origin, this.opts.dataDir);
  }

  async removeMember(teamId: string, sessionId: string) {
    if (this.repos.teams.group(sessionId)?.teamId !== teamId) throw new RpcError(ErrorCode.NotFound, "Unknown member of this team");
    value(this.team(teamId).dispatch({ actor: user, op: "participants.remove", args: { id: sessionId } }));
    await this.effects.removal(sessionId);
  }

  async stop(teamId: string) {
    this.team(teamId);
    const members = this.repos.teams.members(teamId);
    // Park every delivery lane before an interrupt can release the next wake.
    for (const m of members) hold(this.opts.sessions, m.sessionId);
    await Promise.all(members.map(m => interrupt(this.opts.sessions, m.sessionId)));
  }

  async resend({ teamId, sessionId, dispatchId }: ParamsOf<"team.resend">) {
    const find = () => this.repos.teamDeliveries.unconfirmed(teamId).find(d => d.sessionId === sessionId && d.dispatchId === dispatchId);
    const attempt = find();
    if (!attempt || !this.enabled()) throw new RpcError(ErrorCode.Conflict, "Delivery is no longer available.");
    const sessions = this.opts.sessions;
    const result = await reconcileSteer(sessions, attempt);
    if (result === "delivered") return { ok: true as const };
    if (result === "pending" || result === "other")
      throw new RpcError(ErrorCode.Conflict, "The agent already has this message. Check the conversation.");
    if (!find() || !this.enabled() || this.goalId(teamId) !== attempt.goalId || this.get(teamId).state === "done")
      throw new RpcError(ErrorCode.Conflict, "The team or delivery changed.");
    sessions.turnQueue.resendTeamSteer(sessionId, dispatchId);
    this.memberChanged(sessionId);
    return { ok: true as const };
  }

  deliverySteered(id: string, turnId: string, dispatchId: string) {
    const team = this.memberTeam(id);
    if (!team) return;
    value(team.dispatch({ actor: hostActor, op: "host.deliverySteered", args: { agent: id, turnId, dispatchId } }));
    this.bindAssignments(id, turnId);
  }

  deliveryInput(row: TurnQueueRow) {
    const member = this.repos.teams.getTeamMember(row.sessionId);
    if (!member) return row.input;
    const goalId = this.goalId(member.teamId);
    const source = row.resumeOf ? this.turns.source(this.team(member.teamId), row.sessionId, row.id) : undefined;
    if (source && source.goalId !== goalId) return null;
    const input = this.repos.teamDeliveries.prepareDelivery(row, goalId, notice => value(this.team(member.teamId).kernel.dispatch({
      actor: hostActor, op: "host.reviewOfferCurrent", args: { notice },
    })) === true);
    if (!input.length) return null;
    const folder = this.activeFolder(row.sessionId);
    return folder ? [...input, { type: "text" as const, text: `Work in ${folder}.` }] : input;
  }

  instructions(id: string): readonly string[] | undefined {
    const member = this.repos.teams.getTeamMember(id);
    if (!member) return;
    return [...teamManual, ...(this.roster.shared(member.teamId, id) ? [sharedFolderLine] : [])];
  }

  toolsFor(id: string): MemberTools | undefined {
    const group = this.repos.teams.group(id);
    if (!group || !this.enabled()) return;
    const team = this.team(group.teamId);
    return {
      current: () => this.repos.teams.group(id)?.teamId === team.id,
      shared: () => this.roster.shared(team.id, id),
      call: teamToolCall({ team, id, turns: this.turns, work: this.work, folderTurns: this.folderTurns,
        alerts: this.folders.alerts }),
    };
  }

  private bindAssignments(id: string, turnId: string) {
    for (const { task, notice } of this.repos.teamDeliveries.assignments(id, turnId)) {
      const group = this.repos.teams.group(id);
      if (!group) return;
      const team = this.team(group.teamId);
      void this.work.run(team, () => this.work.bindAssignment(team, id, turnId, task, notice))
        .catch(err => this.opts.log.error("assignment baseline failed", { teamId: team.id, err: String(err) }));
    }
  }

  observe(id: string, event: SessionEvent): void {
    if (event.type === "turn.started" || event.type === "turn.completed" || event.type === "turn.kind") {
      const group = this.repos.teams.group(id);
      if (!group) return;
      const team = this.team(group.teamId);
      this.activity.delete(id);
      this.turns.event(id, team, event, this.goalId(group.teamId),
        event.type === "turn.completed" && this.repos.queue.hasLimitContinuation(id, event.turnId) ? "limit" : undefined);
      if (event.type === "turn.completed" && (event.teamReplyIds?.length || isTeamTurn(event.kind))) {
        this.repos.teamDeliveries.recordActivity(group.teamId, id, event.turnId, event.outcome);
      }
      if (event.type !== "turn.started" || event.dispatchId && !event.dispatchPending) this.bindAssignments(id, event.turnId);
      if (event.type === "turn.kind") this.report(team, id);
      this.opts.notify("team.updated", { teamId: group.teamId });
    } else if (event.type === "session.status" && event.status === "idle" && this.repos.worktrees.hasReviewForMember(id)) {
      const team = this.memberTeam(id);
      if (team) this.cleanReviews(team);
    } else if (event.type === "session.status" && (event.status === "error" || event.status === "closed")) {
      const group = this.repos.teams.group(id);
      if (group) this.turns.interruptOrphan(id, this.team(group.teamId));
    } else if (event.type === "request.opened" || event.type === "request.resolved") {
      this.memberChanged(id);
    } else if ("item" in event && event.item.kind === "tool") {
      const group = this.repos.teams.group(id);
      if (!group) return;
      const activity = memberActivity(this.opts.sessions, id).activity ?? "";
      if (activity === this.activity.get(id)) return;
      this.activity.set(id, activity);
      this.opts.notify("team.memberActivity", { teamId: group.teamId, sessionId: id, activity: activity || null });
    }
  }

  memberChanged(id: string): void {
    this.activity.delete(id);
    const group = this.repos.teams.group(id);
    if (group) this.opts.notify("team.updated", { teamId: group.teamId });
  }

  discard(id: string, turns: readonly string[] | "all"): void {
    const group = this.repos.teams.group(id);
    if (group) this.turns.discard(id, this.team(group.teamId), turns);
  }

  /** Reports what the session holds now. */
  report(team: LiveTeam, id: string): void {
    team.host.setPresence(id, memberPresence(this.opts.sessions, id), memberBackground(this.opts.sessions, id));
  }

  presence(id: string, state: Presence, background: boolean): void {
    const group = this.repos.teams.group(id);
    if (!group) return;
    this.team(group.teamId).host.setPresence(id, state, background);
    this.opts.notify("team.updated", { teamId: group.teamId });
  }

  advance(ms: number): void {
    const now = Date.now();
    for (const row of this.repos.teams.list()) {
      try {
        const team = this.team(row.id);
        this.effects.drain(team);
        const retry = this.reviewRetries.get(team.id);
        if (retry) this.cleanReviews(team, retry);
        if (row.state === "done" || !this.enabled()) continue;
        const members = this.repos.teams.members(row.id);
        if (members.some(m => !m.held && m.resetAt !== null && m.resetAt <= now)) value(team.host.advance(ms));
      } catch (err) {
        this.opts.log.error("team clock failed", { teamId: row.id, err: String(err) });
      }
    }
  }

  private readonly reviewRetries = new Map<string, ReadonlySet<string>>();
  private readonly cleaningReviews = new Map<string, { retry?: ReadonlySet<string> }>();
  private cleanReviews(team: LiveTeam, retry?: ReadonlySet<string>) {
    const pending = this.cleaningReviews.get(team.id);
    if (pending) {
      if (!retry) pending.retry = undefined;
      return;
    }
    const request = { retry };
    this.cleaningReviews.set(team.id, request);
    void this.work.run(team, async () => {
      this.cleaningReviews.delete(team.id);
      this.reviewRetries.delete(team.id);
      this.recordReviewFailures(team, await this.folders.endReviews(team, request.retry));
    }).catch(err => this.opts.log.warn("review checkout cleanup failed", { teamId: team.id, err: String(err) }));
  }

  private recordReviewFailures(team: LiveTeam, { failed, errors }: Awaited<ReturnType<TaskWorktrees["endReviews"]>>) {
    if (failed.size) this.reviewRetries.set(team.id, failed);
    if (errors.length) this.opts.log.warn("review checkout cleanup failed", { teamId: team.id, err: errors.map(String).join("\n") });
  }

  private read(teamId: string, op: string, args: object = {}) {
    return value(this.team(teamId).dispatch({ actor: user, op, args }));
  }

  private goalId(teamId: string): string | null {
    return (this.read(teamId, "team.status") as { goal: { decisionId: string | null } }).goal.decisionId;
  }

  createThread(teamId: string, name: string) {
    const members = this.repos.teams.members(teamId).map(m => m.sessionId);
    const thread = TeamThread.omit({ unreadCount: true }).parse(this.read(teamId, "threads.create", { name, members }));
    return { ...thread, unreadCount: 0 };
  }

  closeThread(teamId: string, thread: string) {
    this.read(teamId, "threads.close", { thread });
  }

  setPlanning({ teamId, ...body }: ParamsOf<"team.setPlanning">) {
    return TeamDecision.parse(value(this.team(teamId).host.userAction({ type: "raise", kind: "switch_mode", body })));
  }

  post(teamId: string, post: Omit<ParamsOf<"team.post">, "teamId">) {
    return TeamMessage.parse(value(this.team(teamId).host.userAction({ ...post, type: "post" })));
  }

  async readFileRef({ teamId, thread, number, path }: ParamsOf<"team.readFileRef">) {
    const origin = value(this.team(teamId).kernel.dispatch({ actor: hostActor, op: "host.fileRefOrigin", args: { thread, number, path } }));
    const file = this.fileRef(teamId, path, origin as string | null);
    if (!file) throw new RpcError(ErrorCode.NotFound, "This message has no available reference to that file.");
    return previewFile(file);
  }

  setRole({ teamId, sessionId, role }: ParamsOf<"team.setRole">) {
    const team = this.team(teamId);
    return this.work.run(team, () => TeamDecision.parse(value(team.host.userAction({
      type: "raise", kind: "role", body: { agent: sessionId, role },
    }))));
  }

  escalate({ teamId, decisionId }: ParamsOf<"team.escalate">) {
    return this.work.run(this.team(teamId), () => TeamDecision.parse(this.read(teamId, "escalate", { id: decisionId })));
  }

  submission(teamId: string, id: string) { return this.work.submission(this.team(teamId), id); }
  revisionDiff(params: ParamsOf<"team.revisionDiff">) {
    const team = this.team(params.teamId);
    return params.acceptance ? this.work.acceptanceDiff(team, params.id, params.acceptance, params.file) : this.work.diff(team, params.id, params.file);
  }

  workAction({ teamId, action }: ParamsOf<"team.workAction">) {
    const team = this.team(teamId);
    return this.work.run(team, async () => {
      if (action.type === "claimReview" && !workNeeds(team).some(({ work }) =>
        work?.kind === "review_needed" && work.taskId === action.id && work.submissionId === action.submissionId)) {
        throw new RpcError(ErrorCode.Conflict, "This submission no longer needs a user review.");
      }
      let checksState;
      const reviewFolder = action.type === "submitReview" && this.folders.reviewFolder(teamId, action.id, null);
      if (reviewFolder) {
        const ctx = value(team.kernel.dispatch({ actor: hostActor, op: "host.workContext", args: { kind: "review", id: action.id, agent: "user" } })) as { task: TeamTask };
        const s = this.work.submission(team, ctx.task.reviews.find(r => r.id === action.id)!.submissionId);
        checksState = s.revisionId ? await this.work.detachedChecks(reviewFolder, s.revisionId, s.files) : undefined;
      }
      value(team.host.userAction({ ...action, ...checksState && { checksState } }));
      if (action.type === "assign" && action.agent) {
        const turn = team.kernel.turn(action.agent);
        if (turn && this.folderTurns.cwd(action.agent, turn.turnId)) await this.folderTurns.ready(action.agent, turn.turnId);
      }
      return { ok: true as const };
    });
  }

  rule(teamId: string, decisionId: string, approve: boolean, reason?: string, goalText?: string) {
    const team = this.team(teamId);
    return this.work.run(team, () => TeamDecision.parse(value(team.host.userAction({
      type: "rule", id: decisionId, approve, reason, goalText,
    }))));
  }

  memberTeam(id: string) {
    const member = this.repos.teams.getTeamMember(id);
    return member && this.team(member.teamId);
  }
  activeFolder(agent: string) {
    const team = this.memberTeam(agent);
    return team && this.folders.active(team, agent);
  }
  async recoverFolders() {
    for (const r of this.repos.teams.list()) {
      try {
        const team = this.team(r.id);
        await this.work.run(team, async () => {
          try { await this.folders.recover(team); }
          finally { this.recordReviewFailures(team, await this.folders.endReviews(team)); }
        });
      }
      catch (err) { this.opts.log.warn("worktree recovery pending", { teamId: r.id, err: String(err) }); }
    }
  }
  setWorkspace(p: ParamsOf<"team.setWorkspace">) {
    const team = this.team(p.teamId);
    return this.work.run(team, () => {
      value(team.dispatch({ actor: user, op: "work.setWorkspace", args: { id: "taskId" in p ? p.taskId : undefined, workspace: p.workspace } }));
      return { ok: true as const };
    });
  }
  estimateWorktree(p: ParamsOf<"team.estimateWorktree">) { return this.folders.estimate(this.team(p.teamId), p.taskId); }
  previewMerge(p: ParamsOf<"team.previewMerge">) { return this.folders.previewMerge(this.team(p.teamId), p.taskId, p.revision); }
  checkoutReview(p: ParamsOf<"team.checkoutReview">) {
    const team = this.team(p.teamId);
    return this.work.run(team, () => this.folders.checkoutReview(team, p.reviewId));
  }
  mergeRevision(p: ParamsOf<"team.mergeAcceptedRevision">) {
    const team = this.team(p.teamId);
    return this.work.run(team, async () => {
      const merged = await this.opts.sessions.checkpoints.inRepo(this.folders.project(team.id), () => this.folders.merge(team, p), true);
      if (!merged) throw new RpcError(ErrorCode.Conflict, "The project checkout is unavailable.");
      return merged;
    });
  }
  removeWorktree(p: ParamsOf<"team.removeWorktree">) {
    const team = this.team(p.teamId);
    return this.work.run(team, () => this.folders.remove(team, p.taskId));
  }
}
