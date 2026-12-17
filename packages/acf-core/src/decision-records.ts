import { approvers } from "./approvers.ts";
import { disputeStatements, getDispute } from "./disputes.ts";
import { findParticipant } from "./participants.ts";
import type { Store } from "./store.ts";
import { unmergedTasks } from "./task-workspaces.ts";
import type { Actor, DecisionDecider, DecisionState, JsonValue } from "./types.ts";
import { readVote } from "./votes.ts";
import { submissionById, type Task } from "./work-records.ts";
import type { DecisionKind } from "@terret/acf-agent";

export type DecisionRow = {
  id: string; kind: DecisionKind; body: string; raiser_agent: string | null; state: DecisionState;
  decided_by: "user" | null; decided_by_agent: string | null; reason: string | null; escalated: number;
  thread: string | null; finish_ready: number;
};

export type Goal = { text: string; state: "active" | "done"; decisionId: string | null };

export function findDecision(store: Store, id: string): DecisionRow | undefined {
  return store.db.prepare("SELECT * FROM decisions WHERE id = ?").get(id) as DecisionRow | undefined;
}

export function decisionValue(store: Store, row: DecisionRow) {
  const raiser: Actor = row.raiser_agent === null ? { kind: "user" } : { kind: "agent", id: row.raiser_agent };
  const decidedBy: DecisionDecider = row.decided_by_agent === null ? row.decided_by : { kind: "agent", id: row.decided_by_agent };
  const vote = readVote(store, row.id);
  const dispute = row.kind === "dispute" && getDispute(store, row.id);
  const deliver = row.kind === "finish" ? deliverTask(store, row.id) : undefined;
  let canDecide: string[] = [];
  if (row.state === "open") {
    if (vote?.state === "open") canDecide = vote.electorate.filter(agent => !findParticipant(store, agent)!.removed);
    else {
      canDecide = approvers(store, row.id);
      if (!canDecide.length && (row.kind !== "finish" || row.finish_ready)) canDecide = ["user"];
    }
  }
  return {
    id: row.id, kind: row.kind, body: row.state !== "approved" && deliver?.submission ? { answer: submissionById(store, deliver.submission)!.text } :
      JSON.parse(row.body) as JsonValue, raiser, state: row.state,
    ...(deliver && { deliverTaskId: deliver.id, readyForApproval: !!row.finish_ready, unmergedTasks: unmergedTasks(store) }),
    decidedBy, canDecide, reason: row.reason, escalated: !!row.escalated,
    ...(vote && { vote }),
    ...(row.thread && { thread: row.thread }),
    ...(dispute && { thread: dispute.thread, arbitrator: dispute.arbitrator, statements: disputeStatements(store, row.id) }),
    ...((row.kind === "new_task" || row.kind === "plan") && { tasks: store.db.prepare("SELECT id FROM tasks WHERE decision = ? ORDER BY rowid").all(row.id).map(t => t.id as string) }),
    ...(row.kind === "chunks" && { chunks: store.db.prepare("SELECT id FROM chunks WHERE decision = ? ORDER BY rowid").all(row.id).map(t => t.id as string) }),
  };
}

export function readDecision(store: Store, id: string) {
  const row = findDecision(store, id);
  return row && decisionValue(store, row);
}

export function decisionThread(store: Store, id: string): string | undefined {
  return getDispute(store, id)?.thread ?? findDecision(store, id)?.thread ?? undefined;
}

/** A voter may revise a ballot until close, but status asks for action only while their answer is outstanding. */
export function waitingDecisions(store: Store, agent: string) {
  const rows = store.db.prepare(`SELECT * FROM decisions WHERE state = 'open' AND id IN (
    SELECT decision FROM decision_approvers WHERE agent = ?
    UNION SELECT b.decision FROM vote_voters b JOIN votes v ON v.decision = b.decision
      WHERE b.agent = ? AND b.answer IS NULL AND v.state = 'open') ORDER BY rowid`).all(agent, agent) as DecisionRow[];
  return rows.map(row => decisionValue(store, row));
}

export function currentGoal(store: Store): Goal {
  return store.db.prepare("SELECT text, state, decision AS decisionId FROM goal WHERE singleton = 1").get() as Goal;
}

export function deliverTask(store: Store, decision: string): Task | undefined {
  return store.db.prepare("SELECT * FROM tasks WHERE decision = ? AND required_reviews IS NULL").get(decision) as Task | undefined;
}
