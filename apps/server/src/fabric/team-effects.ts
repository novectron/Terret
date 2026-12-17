import { removeTeamMember, hold, resume } from "../session-team.ts";
import type { OutboxEffect } from "@terret/acf-core";
import { TeamDecision } from "@terret/protocol";
import type { Logger } from "../log.ts";
import type { SessionCore } from "../session-core.ts";
import type { Repos } from "@terret/store";
import type { TeamPlanning } from "./team-planning.ts";
import type { TeamWork } from "./team-work.ts";
import { value, type Notify, type LiveTeam } from "./live-team.ts";
import { workCard } from "./work-approvals.ts";

/** A delivery is accepted once SQLite owns it. Removing a member can take until their private turn finishes. */
export class TeamEffects {
  private readonly repos: Repos;
  private readonly sessions: SessionCore;
  private readonly notify: Notify;
  private readonly log: Logger;
  private readonly draining = new Set<string>();
  private readonly removals = new Map<string, { teamId: string; pending: Promise<void> }>();
  private readonly checks = new Map<string, { teamId: string; pending: Promise<void> }>();
  private readonly work: TeamWork;
  private readonly planning: TeamPlanning;
  private readonly assignFolder: (team: LiveTeam, agent: string, task: string) => Promise<void>;
  constructor(repos: Repos, sessions: SessionCore, notify: Notify, log: Logger, work: TeamWork, planning: TeamPlanning,
    assignFolder: (team: LiveTeam, agent: string, task: string) => Promise<void>) {
    this.assignFolder = assignFolder;
    this.planning = planning;
    this.work = work;
    this.repos = repos;
    this.sessions = sessions;
    this.notify = notify;
    this.log = log;
  }

  removal(sessionId: string) { return this.removals.get(sessionId)?.pending; }
  async settled(teamId: string) {
    await Promise.allSettled([...this.removals.values(), ...this.checks.values()].filter(r => r.teamId === teamId).map(r => r.pending));
  }

  drain(team: LiveTeam, changed = false): void {
    if (this.draining.has(team.id)) return;
    this.draining.add(team.id);
    try {
      // A presence change caused by Hold can itself produce an outbox effect.
      for (;;) {
        const effects = team.kernel.drainOutbox().filter(e => !this.checks.has(e.id) && (e.kind !== "participant.removed" || !this.removals.has(e.payload.participantId)));
        if (!effects.length) break;
        for (const effect of effects) {
          this.log.info("team effect", { teamId: team.id, kind: effect.kind, effectId: effect.id });
          if (effect.kind === "participant.removed") {
            const id = effect.payload.participantId;
            const pending = this.remove(team, id, effect.id).finally(() => this.removals.delete(id));
            this.removals.set(id, { teamId: team.id, pending });
            void pending.catch(err => this.log.error("team member removal failed", { teamId: team.id, err: String(err) }));
          } else if (effect.kind === "work.acceptanceRequested" || effect.kind === "work.folderAssigned") {
            const check = effect.kind === "work.folderAssigned" ? this.assignFolder(team, effect.payload.agent, effect.payload.taskId) :
              this.work.acceptance(team, effect.payload);
            const pending = check.then(() => team.kernel.ackOutbox([effect.id]))
              .finally(() => this.checks.delete(effect.id));
            this.checks.set(effect.id, { teamId: team.id, pending });
            void pending.catch(err => this.log.error("task checkpoint failed", { teamId: team.id, err: String(err) }));
          } else {
            this.apply(team, effect);
            team.kernel.ackOutbox([effect.id]);
          }
          changed = true;
        }
      }
    } finally {
      this.draining.delete(team.id);
      if (changed) this.notify("team.updated", { teamId: team.id });
    }
  }

  private async remove(team: LiveTeam, id: string, effectId: string): Promise<void> {
    if (this.repos.teams.group(id)?.teamId === team.id) await removeTeamMember(this.sessions, id);
    team.kernel.ackOutbox([effectId]);
    this.notify("team.updated", { teamId: team.id });
  }

  private apply(team: LiveTeam, effect: Exclude<OutboxEffect, { kind: "participant.removed" }>): void {
    switch (effect.kind) {
      case "deliver": {
        const d = effect.payload;
        if (this.repos.teams.group(d.agent)?.teamId !== team.id) return;
        const input = d.items.map(item => ({ type: "text" as const, text: item.text }));
        const sender = d.items[0]?.sender ?? null;
        const oneAgent = sender && d.items.every(i => i.kind === "message" && !i.fromUser && i.sender === sender);
        this.sessions.turnQueue.record(d.agent, { origin: "fabric", clientMessageId: d.dispatchId, input,
          mode: d.mode === "steer" ? "steer" : "queue", sender: oneAgent ? sender : undefined,
          recorded: () => this.repos.teamDeliveries.recordDelivery(d) });
        this.sessions.turnQueue.wake(d.agent);
        return;
      }
      case "approval.requested": {
        if (!("decisionId" in effect.payload)) {
          this.notify("needsYou.updated", workCard(team, effect.payload, effect.created_at));
          return;
        }
        const decision = TeamDecision.parse(value(team.dispatch({ actor: { kind: "user" }, op: "decisions.get", args: { id: effect.payload.decisionId } })));
        if (decision.state !== "open" || (decision.kind === "finish" && !decision.readyForApproval)) return;
        const { body, kind, raiser } = decision;
        const fields = body && typeof body === "object" && !Array.isArray(body) ? body : {};
        const detail = [fields.text, fields.answer, fields.summary, fields.title, fields.reason, typeof body === "string" ? body : undefined]
          .find((v): v is string => typeof v === "string") ?? JSON.stringify(body);
        const item = { id: effect.id, teamId: team.id, decisionId: decision.id,
          sessionId: raiser.kind === "agent" ? raiser.id : this.repos.teams.members(team.id)[0]?.sessionId ?? null,
          kind, summary: `${kind}: ${detail.replace(/\s+/g, " ").trim().slice(0, 240)}`, createdAt: effect.created_at, resolvedAt: null,
          ...(kind === "finish" && { unmergedTasks: decision.unmergedTasks }) };
        if (this.repos.teams.request(item)) this.notify("needsYou.updated", item);
        return;
      }
      case "decision.closed": {
        const card = this.repos.teams.resolve(team.id, effect.payload.decisionId, effect.created_at);
        if (card) this.notify("needsYou.updated", card);
        return;
      }
      case "approval.withdrawn": {
        const card = this.repos.teams.resolve(team.id, effect.payload.decisionId, effect.created_at);
        if (card) this.notify("needsYou.updated", card);
        return;
      }
      case "team.modeChanged":
        this.planning.modeChanged(team.id, effect.payload.mode === "planning" ? effect.payload.decisionId : null, effect.created_at);
        return;
      case "work.approvalCleared":
        this.notify("needsYou.updated", workCard(team, effect.payload, effect.created_at, effect.created_at));
        return;
      case "message.posted":
        if (effect.payload.sender.kind === "agent") this.repos.teams.recordUnread(team.id, effect.payload.thread, effect.payload.number);
        return;
      case "team.stopDeliveries":
        this.repos.teams.markHeldByFinish(team.id);
        for (const member of this.repos.teams.members(team.id)) hold(this.sessions, member.sessionId);
        return;
      case "team.reopened":
        for (const id of this.repos.teams.heldByFinish(team.id)) resume(this.sessions, id);
        this.repos.teams.reopen(team.id);
        return;
      case "team.done":
        this.repos.teams.finish(team.id);
        return;
      default:
        return;
    }
  }
}
