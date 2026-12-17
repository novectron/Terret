import { checkAcknowledgments } from "./acknowledgments.ts";
import { approvalDeadline, approvers, openApproval, refreshApprovals, withdrawApprovals } from "./approvers.ts";
import { refreshReviewShortages, stuckClaimDue } from "./claims.ts";
import { deliverTask, currentGoal, decisionValue, findDecision, type Goal, type DecisionRow } from "./decision-records.ts";
import { deliveryTimers } from "./deliveries.ts";
import { getDispute, joinOpenDispute, openDispute } from "./disputes.ts";
import { idleCard, idleOffer, idleTimers, teamIsIdle } from "./idle-team.ts";
import { postMessage } from "./messages.ts";
import { applyModeSwitch, awaitingPlan, resolveModeSwitch } from "./modes.ts";
import { findParticipant, hasPermission, roster } from "./participants.ts";
import { availableForReview, getPresence, setPresence } from "./presence.ts";
import { deriveCompletion, dismissTask } from "./review-state.ts";
import { addNotice, type Store } from "./store.ts";
import { createDeliverTask } from "./submissions.ts";
import { addImplementor, refreshOffers, reopenTask } from "./tasks.ts";
import { closeSourceThread, numberedThread, resolveThread } from "./threads.ts";
import { advanceTimers } from "./timers.ts";
import { refuse, query, type ActiveActor, type Actor, type DecisionDecider, type DecisionState, type JsonValue, type Operation, type Result } from "./types.ts";
import { cancelVote, castVote, closeVoteIfReady, openVote, parseBallot, voteState } from "./votes.ts";
import { workDecision } from "./work-decisions.ts";
import { submissionById, type Task } from "./work-records.ts";
import { decisionKinds, type DecisionKind } from "@terret/acf-agent";

function isKind(value: unknown): value is DecisionKind {
  return decisionKinds.some(kind => kind === value);
}

/** Reject values that JSON would silently drop or turn into null before storing a proposal. */
function encodeBody(body: unknown): string | undefined {
  try {
    return JSON.stringify(body, (_key, value: unknown) => {
      if (value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value) ||
          Array.isArray(value) || (typeof value === "object" &&
            (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null))) return value;
      throw new TypeError("Expected a JSON value.");
    });
  } catch {
    return undefined;
  }
}

function textField(body: JsonValue, key: string): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  const field = body[key];
  return typeof field === "string" && field.trim() ? field : undefined;
}

function decisionResult(store: Store, id: string): Result {
  const value = decisionValue(store, findDecision(store, id)!);
  return { ok: true, value };
}

function notifyDecision(store: Store, id: string, kind: string, summary: string): void {
  const members = store.db.prepare(`
    SELECT raiser_agent AS agent FROM decisions WHERE id = ? AND raiser_agent IS NOT NULL
    UNION SELECT agent FROM vote_voters WHERE decision = ?
    UNION SELECT agent FROM decision_approvers WHERE decision = ?
    UNION SELECT agent FROM dispute_parties WHERE decision = ? AND agent IS NOT NULL
  `).all(id, id, id, id) as { agent: string }[];
  for (const { agent } of members) addNotice(store, agent, kind, summary, id);
}

function closeDecision(store: Store, id: string, state: Exclude<DecisionState, "open">, decidedBy: DecisionDecider, reason: string | null) {
  store.db.prepare("UPDATE decisions SET state = ?, decided_by = ?, decided_by_agent = ?, reason = ? WHERE id = ?")
    .run(state, decidedBy === "user" ? "user" : null, decidedBy === "user" ? null : decidedBy?.id ?? null, reason, id);
  store.workChanged = store.progressed = true;
  store.emit("decision.closed", { decisionId: id, state, decidedBy, reason });
  notifyDecision(store, id, "decision.closed", `Decision ${id} ${state}.${reason ? " " + reason : ""}`);
  withdrawApprovals(store, id);
  const dispute = getDispute(store, id);
  const thread = dispute?.thread ?? findDecision(store, id)!.thread;
  if (thread) closeSourceThread(store, "decision", thread);
}

/** Corrective work can resolve a finding while its hearing is open. Retire that hearing with the work change. */
export function refreshWorkDecisions(store: Store): void {
  const obsolete = store.db.prepare(`SELECT d.id FROM decisions d JOIN findings f ON f.id = json_extract(d.body, '$.finding')
    WHERE d.kind = 'dispute' AND d.state = 'open' AND f.state <> 'open' ORDER BY d.rowid`).all();
  for (const row of obsolete) closeDecision(store, row.id as string, "stale", null, "The finding is already resolved or dismissed.");
  const dismissed = store.db.prepare(`SELECT d.id FROM decisions d
    LEFT JOIN chunks c ON d.kind = 'assign' AND json_extract(d.body, '$.kind') = 'chunk' AND c.id = json_extract(d.body, '$.id')
    LEFT JOIN reviews r ON d.kind = 'assign' AND json_extract(d.body, '$.kind') = 'review' AND r.id = json_extract(d.body, '$.id')
    JOIN tasks t ON t.id = coalesce(c.task, r.task, json_extract(d.body, CASE d.kind WHEN 'assign' THEN '$.id' ELSE '$.task' END))
    WHERE d.kind IN ('dismiss_task', 'change_task', 'join', 'chunks', 'assign') AND d.state = 'open' AND t.state = 'dismissed'`).all();
  for (const row of dismissed) {
    cancelVote(store, row.id as string);
    closeDecision(store, row.id as string, "stale", null, "The task was dismissed.");
  }
  refreshApprovals(store);
}

function openFinish(store: Store): DecisionRow | undefined {
  return store.db.prepare("SELECT * FROM decisions WHERE kind = 'finish' AND state = 'open'").get() as DecisionRow | undefined;
}

export function refreshFinish(store: Store, membershipChanged = false): void {
  const finish = openFinish(store);
  if (!finish) return;
  const task = deliverTask(store, finish.id)!;
  if (task.state === "dismissed") {
    closeDecision(store, finish.id, "stale", null, "The deliver task was dismissed.");
    return;
  }
  if (membershipChanged) {
    store.db.prepare("INSERT INTO activity (kind, subject) VALUES ('task', ?)").run(task.id);
  }
  if (task.submission) deriveCompletion(store, task.id, true);
  const ready = !openWork(store, finish.id).length;
  if (ready === !!finish.finish_ready) return;
  store.db.prepare("UPDATE decisions SET finish_ready = ? WHERE id = ?").run(Number(ready), finish.id);
  store.emit(ready ? "approval.requested" : "approval.withdrawn", { decisionId: finish.id });
}

function proposer(store: Store, row: DecisionRow): ActiveActor {
  return row.raiser_agent === null ? { kind: "user" } : { kind: "agent", id: row.raiser_agent, role: findParticipant(store, row.raiser_agent)!.role };
}

function settleDecisionVote(store: Store, decision: string, atDeadline = false): void {
  const outcome = closeVoteIfReady(store, decision, atDeadline);
  if (!outcome) return;
  const row = findDecision(store, decision)!;
  if (row.kind === "join") {
    if (outcome === "failed") store.emit("approval.requested", { decisionId: decision });
    else {
      const join = workDecision(store, proposer(store, row), row.kind, JSON.parse(row.body))!;
      if (join.ok) {
        join.value.apply(decision);
        closeDecision(store, decision, "approved", null, "The implementors approved the join vote.");
      } else closeDecision(store, decision, "stale", null, join.error.message);
    }
    return;
  }
  if (outcome === "passed") store.emit("approval.requested", { decisionId: decision });
  if (outcome === "failed") closeDecision(store, decision, "rejected", null, `The ${row.kind} vote did not pass.`);
}

function reconsiderVotes(store: Store): void {
  for (const v of store.db.prepare("SELECT decision FROM votes WHERE state = 'open' ORDER BY rowid").all()) settleDecisionVote(store, v.decision as string);
}

function applyGoal(store: Store, id: string, text: string): void {
  // A finish awaiting the user's ruling still answers the previous Goal.
  const previousFinish = openFinish(store);
  if (previousFinish) {
    dismissTask(store, deliverTask(store, previousFinish.id)!.id);
    closeDecision(store, previousFinish.id, "stale", null, "The Goal was replaced.");
  }
  const previous = currentGoal(store);
  store.db.prepare("UPDATE inbox SET pending = NULL WHERE kind = 'goal' AND pending IS NOT NULL").run();
  store.db.prepare("UPDATE goal SET text = ?, state = 'active', decision = ? WHERE singleton = 1").run(text, id);
  const planning = store.db.prepare("UPDATE team_identity SET approved_plan = NULL WHERE mode = 'planning'").run();
  if (planning.changes) store.emit("team.modeChanged", { decisionId: id, mode: "planning" });
  store.changed = true;
  for (const { id: agent } of store.db.prepare("SELECT id FROM participants WHERE removed = 0 ORDER BY rowid").all()) {
    addNotice(store, agent as string, "goal", `Current Goal: ${text}`, id);
  }
  if (previous.state === "done") store.emit("team.reopened", { decisionId: id });
}

function openWork(store: Store, except: string | null = null): string[] {
  const decisions = store.db.prepare("SELECT kind, id FROM decisions WHERE state = 'open' AND id IS NOT ? ORDER BY rowid").all(except);
  const work = store.db.prepare(`SELECT 'task' AS kind, id FROM tasks WHERE state NOT IN ('complete','dismissed')
    OR (state = 'complete' AND started_workspace = 'worktree' AND acceptance_request IS NOT NULL AND accepted_revision IS NULL)
    UNION ALL SELECT 'chunk', c.id FROM chunks c WHERE c.submission IS NULL AND NOT c.dismissed
    UNION ALL SELECT 'review', id FROM reviews WHERE state = 'claimed'`).all();
  return [...decisions, ...work].map(row => `${row.kind} (${row.id})`);
}

/** A user ruling and the first eligible agent's answer apply the same effects in the ruling transaction. */
function ruleDecision(store: Store, row: DecisionRow, actor: Exclude<ActiveActor, { kind: "host" }>, approve: boolean, reason: string | null): Result {
  const { id, kind } = row;
  const body = JSON.parse(row.body);
  const work = approve || kind === "dispute" ? workDecision(store, proposer(store, row), kind, body) : undefined;
  if (work && !work.ok) return work;
  const modeSwitch = approve && kind === "switch_mode" ? resolveModeSwitch(store, actor, body) : undefined;
  if (modeSwitch && !modeSwitch.ok) return modeSwitch;
  if (kind === "finish" && !approve) {
    if (!reason?.trim()) return refuse("invalid_args", "Give a reason for declining the Final answer.");
    const task = deliverTask(store, id)!;
    reopenTask(store, task);
    const agent = row.raiser_agent && findParticipant(store, row.raiser_agent);
    if (agent && !agent.removed && !store.db.prepare("SELECT 1 FROM open_claims WHERE agent = ? AND kind = 'task'").get(agent.id)) {
      addImplementor(store, deliverTask(store, id)!, agent.id);
      addNotice(store, agent.id, "deliver.reopened", `The user declined the Final answer. Task ${task.id} is reopened.`, id, null, task.id);
    }
    refreshOffers(store);
    store.db.prepare("UPDATE decisions SET reason = ? WHERE id = ?").run(reason, id);
    const general = resolveThread(store, actor, "general");
    if (general.ok) postMessage(store, general.value, { kind: "user" }, { text: reason, refs: [], needsReply: false, tagged: [] });
    refreshFinish(store);
    return decisionResult(store, id);
  }
  if (kind === "join" || kind === "plan") cancelVote(store, id);
  if (work && (kind === "dispute" ? !approve : approve)) work.value.apply(id);
  const by = actor.kind === "agent" ? { kind: "agent", id: actor.id } as const : "user";
  closeDecision(store, id, approve ? "approved" : "rejected", by, reason);
  if (modeSwitch) applyModeSwitch(store, id, actor, modeSwitch.value);
  if (approve && kind === "goal") applyGoal(store, id, textField(body, "text")!);
  if (approve && kind === "plan") store.db.prepare("UPDATE team_identity SET approved_plan = ? WHERE mode = 'planning'").run(id);
  if (approve && kind === "finish") {
    const submission = deliverTask(store, id)!.submission;
    if (submission) {
      const answer = submissionById(store, submission)!.text;
      store.db.prepare("UPDATE decisions SET body = ? WHERE id = ?").run(JSON.stringify({ answer }), id);
    }
    store.db.prepare("UPDATE goal SET state = 'done' WHERE singleton = 1").run();
    store.db.prepare("DELETE FROM timers WHERE kind = 'attention.wake'").run();
    store.emit("team.stopDeliveries", { decisionId: id });
    store.emit("team.done", { decisionId: id });
  }
  return decisionResult(store, id);
}

export const decisionOps = {
  "team.planStatus": query((store): Result => {
    const open = store.db.prepare("SELECT id FROM decisions WHERE kind = 'plan' AND state = 'open' ORDER BY rowid DESC LIMIT 1").get()?.id as string | undefined;
    const approved = store.db.prepare("SELECT approved_plan FROM team_identity").get()?.approved_plan as string | null;
    return { ok: true, value: open ? { planStatus: "open", planDecisionId: open } : approved
      ? { planStatus: "approved", planDecisionId: approved } : { planStatus: "missing" } };
  }),
  raise(store, actor, { kind, body }) {
    if (actor.kind === "host") return refuse("forbidden", "Only the user or an agent can raise a decision.");
    if (!isKind(kind)) return refuse("invalid_args", "Supply a supported decision kind.");
    const field = kind === "goal" ? "text" : kind === "finish" ? "answer" : undefined;
    const hint = field ? `${kind} needs body: { ${field}: string }. Supply nonempty text.` :
      kind === "switch_mode" ? "switch_mode needs body: { scope, thread?, on }." : `Supply the ${kind} body as JSON.`;
    const json = encodeBody(body);
    if (json === undefined) return refuse("invalid_args", hint);
    const proposal: JsonValue = JSON.parse(json);
    const modeSwitch = kind === "switch_mode" ? resolveModeSwitch(store, actor, proposal) : undefined;
    if (modeSwitch && !modeSwitch.ok) return modeSwitch;
    if (field && !textField(proposal, field)) return refuse("invalid_args", hint);
    if (actor.kind === "agent" && (kind === "new_task" || kind === "finish") && awaitingPlan(store)) {
      return refuse("plan_required", "Use raise plan and wait for the user's approval before starting work in Planning.");
    }
    const work = workDecision(store, actor, kind, proposal);
    if (work && !work.ok) return work;
    const raiser = actor.kind === "agent" ? actor.id : null;
    if (work?.value.finding) {
      const existing = joinOpenDispute(store, work.value.finding.id, raiser);
      if (existing) {
        if (!existing.ok) return existing;
        refreshApprovals(store, existing.value);
        return decisionResult(store, existing.value);
      }
    }
    if (kind === "join" && actor.kind === "agent") {
      const pending = store.db.prepare(`SELECT id FROM decisions WHERE kind = 'join' AND state = 'open'
        AND raiser_agent = ? AND json_extract(body, '$.task') = ?`).get(actor.id, textField(proposal, "task")!);
      if (pending) return decisionResult(store, pending.id as string);
    }
    if (kind === "finish") {
      const work = openWork(store);
      if (work.length) return refuse("open_work", `Resolve ${work.join(", ")} before raising finish.`);
    }

    const id = store.ids();
    const inserted = store.db.prepare("INSERT INTO decisions (id, kind, body, raiser_agent) VALUES (?, ?, ?, ?)").run(id, kind, json, raiser);
    if (kind === "dismiss_task") {
      const members = roster(store).map(p => p.id);
      const name = numberedThread(store, "decision", Number(inserted.lastInsertRowid), members);
      store.db.prepare("UPDATE decisions SET thread = ? WHERE id = ?").run(name, id);
      postMessage(store, {
        name, members, source: "decision", creatorId: null, dm: false, closed: false, planning: false,
      }, actor.kind === "agent" ? { kind: "agent", id: actor.id } : actor,
      { text: textField(proposal, "reason")!, refs: [`decision:${id}`], needsReply: false, tagged: [] });
    }
    if (work?.value.finding) openDispute(store, id, raiser, work.value.finding);
    store.changed = store.workChanged = store.progressed = true;
    notifyDecision(store, id, "decision.opened", `${kind} decision ${id} opened.`);
    if (kind === "goal" && (actor.kind === "user" || hasPermission(actor.role, "supervise"))) {
      closeDecision(store, id, "approved", actor.kind === "user" ? "user" : { kind: "agent", id: actor.id }, null);
      applyGoal(store, id, textField(proposal, "text")!);
    } else if (modeSwitch && (modeSwitch.value.scope === "thread" || actor.kind === "user")) {
      const by: Actor = actor.kind === "agent" ? { kind: "agent", id: actor.id } : actor;
      closeDecision(store, id, "approved", by.kind === "user" ? "user" : by, null);
      applyModeSwitch(store, id, by, modeSwitch.value);
    } else if (work?.value.immediate) {
      work.value.apply(id);
      closeDecision(store, id, "approved", actor.kind === "user" ? "user" : { kind: "agent", id: actor.id }, null);
    } else if (kind === "finish") {
      createDeliverTask(store, id, raiser, textField(proposal, "answer")!);
      refreshFinish(store);
    } else if (work?.value.electorate) {
      openVote(store, id, work.value.electorate);
      settleDecisionVote(store, id);
    } else if (kind === "dismiss_task" || kind === "change_task" || work?.value.finding) {
      openApproval(store, { id, kind, body: json, raiser_agent: raiser });
    } else {
      store.emit("approval.requested", { decisionId: id });
    }
    return decisionResult(store, id);
  },

  "decisions.rule"(store, actor, { id, approve, reason, goalText }) {
    if (actor.kind !== "user") return refuse("forbidden", "Only the user can call decisions.rule. Eligible agents rule with vote.");
    if (typeof id !== "string" || !id || typeof approve !== "boolean" || (reason !== undefined && typeof reason !== "string")) {
      return refuse("invalid_args", "Supply a decision id, a boolean approve and an optional reason.");
    }
    const row = findDecision(store, id);
    if (!row) return refuse("not_found", "No decision has that id.");
    if (row.state !== "open") return refuse("decision_closed", "This decision has already closed.");
    if (goalText !== undefined) {
      if (row.kind !== "goal" || !approve || typeof goalText !== "string" || !goalText.trim()) {
        return refuse("invalid_args", "An edited Goal needs text and an approving ruling on a Goal draft.");
      }
      row.body = JSON.stringify({ ...JSON.parse(row.body), text: goalText.trim() });
      store.db.prepare("UPDATE decisions SET body = ? WHERE id = ?").run(row.body, id);
    }
    if (row.kind === "finish" && !row.finish_ready) {
      return refuse("open_work", "The Final answer waits for the deliver task and remaining work to close.");
    }
    if ((row.kind === "join" || row.kind === "plan") && voteState(store, id) === "open") {
      return refuse("vote_pending", "Wait for the vote or escalate the decision to the user.");
    }
    return ruleDecision(store, row, actor, approve, reason ?? null);
  },

  escalate(store, actor, { id }) {
    if (actor.kind === "host") return refuse("forbidden", "Only a participant can escalate a decision.");
    if (typeof id !== "string" || !id) return refuse("invalid_args", "Supply a decision id.");
    const row = findDecision(store, id);
    if (!row) return refuse("not_found", "No decision has that id.");
    if (row.state !== "open") return refuse("decision_closed", "Only open decisions can be escalated.");
    if (!row.escalated) {
      store.db.prepare("UPDATE decisions SET escalated = 1 WHERE id = ?").run(id);
      if (row.kind !== "finish") store.emit("approval.requested", { decisionId: id, escalated: true });
      notifyDecision(store, id, "decision.escalated", `Decision ${id} escalated to the user.`);
      withdrawApprovals(store, id);
      if (row.kind === "join" || row.kind === "plan") cancelVote(store, id);
    }
    return decisionResult(store, id);
  },

  "decisions.list": query(store => {
    const rows = store.db.prepare("SELECT * FROM decisions ORDER BY rowid").all() as DecisionRow[];
    return { ok: true, value: rows.map(row => decisionValue(store, row)) };
  }),

  "decisions.get": query((store, _actor, { id }) => {
    if (typeof id !== "string" || !id) return refuse("invalid_args", "Supply a decision id.");
    const row = findDecision(store, id);
    if (!row) return refuse("not_found", "No decision has that id.");
    return { ok: true, value: decisionValue(store, row) };
  }),

  vote(store, actor, args) {
    if (actor.kind !== "agent") return refuse("forbidden", "Only an eligible agent can vote.");
    const ballot = parseBallot(actor.id, args);
    if (!ballot.ok) return ballot;
    const { decision, answer, reason } = ballot.value;
    const unread = checkAcknowledgments(store, actor, { decision });
    if (unread) return unread;
    if (voteState(store, decision)) {
      const result = castVote(store, ballot.value);
      if (result.ok) settleDecisionVote(store, decision);
      return result;
    }
    const row = findDecision(store, decision);
    if (!row) return refuse("not_found", "There is no vote for that decision.");
    if (row.state !== "open") {
      if (row.decided_by_agent === actor.id && row.raiser_agent !== actor.id && row.reason === reason &&
          ((row.state === "approved" && answer === "yes") || (row.state === "rejected" && answer === "no"))) return ballot;
      return refuse("decision_closed", "This decision has already closed.");
    }
    if (!approvers(store, decision).includes(actor.id)) return refuse("not_eligible", "Read the decision to see who can rule.");
    if (row.kind === "dispute" && getDispute(store, decision)?.arbitrator !== actor.id) {
      return refuse("claim_required", "Claim this dispute before ruling on the finding.");
    }
    if (answer === "abstain") return refuse("invalid_args", "A single approver rules with yes or no.");
    const ruling = ruleDecision(store, row, actor, answer === "yes", reason);
    return ruling.ok ? ballot : ruling;
  },

  "host.setPresence"(store, actor, args) {
    const previous = typeof args.agent === "string" ? getPresence(store, args.agent) : undefined;
    const result = setPresence(store, actor, args);
    if (result.ok && previous !== undefined && previous !== result.value.state) {
      const { state, agent } = result.value;
      if (state === "offline") reconsiderVotes(store);
      if (availableForReview(previous) !== availableForReview(state)) refreshReviewShortages(store, availableForReview(state) ? agent : undefined);
      refreshApprovals(store);
      refreshFinish(store);
    }
    return result;
  },

  "host.advance": advanceTimers({ ...deliveryTimers, ...idleTimers, "vote.deadline": (store, decision) => settleDecisionVote(store, decision, true),
    [approvalDeadline]: refreshApprovals, "claim.stuck": stuckClaimDue }, store => teamIsIdle(store) ? [] : [idleOffer, idleCard]),
} satisfies Record<string, Operation>;

export function participantRemoved(store: Store, agent: string) {
  const rows = store.db.prepare("SELECT id FROM decisions WHERE state = 'open' AND kind <> 'finish' AND raiser_agent = ? ORDER BY rowid").all(agent);
  for (const row of rows) {
    const id = row.id as string;
    cancelVote(store, id);
    closeDecision(store, id, "stale", null, "The raiser left the team.");
  }
  reconsiderVotes(store);
}
