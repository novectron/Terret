import { getDispute } from "./disputes.ts";
import { roster } from "./participants.ts";
import { availableForReview, getPresence } from "./presence.ts";
import { addNotice, type Store } from "./store.ts";
import { cancelTimer, startTimer } from "./timers.ts";
import { voteDurationMs } from "./votes.ts";
import { implementors } from "./work-records.ts";
import type { DecisionKind } from "@terret/acf-agent";

type Proposal = { id: string; kind: DecisionKind; raiser_agent: string | null; body: string };
export const approvalDeadline = "approval.deadline";

export function approvers(store: Store, id: string): string[] {
  return store.db.prepare(`SELECT a.agent FROM decision_approvers a JOIN participants p ON p.id = a.agent
    WHERE a.decision = ? ORDER BY p.rowid`).all(id).map(r => r.agent as string);
}

/** Single approvers need current authority. An implementor stays involved in a dispute even after release. */
function candidates(store: Store, row: Proposal): string[] {
  const members = roster(store).filter(p => p.id !== row.raiser_agent);
  if (row.kind === "dispute") {
    const dispute = getDispute(store, row.id)!;
    const involved = new Set(store.db.prepare(`SELECT agent FROM task_implementors WHERE task = ?
      UNION SELECT agent FROM dispute_parties WHERE decision = ?`).all(dispute.task, row.id).map(r => r.agent));
    return members.filter(p => (dispute.arbitrator === null || dispute.arbitrator === p.id) &&
      !involved.has(p.id) &&
      (p.permissions.includes("review") || p.permissions.includes("supervise"))).map(p => p.id);
  }
  const body = JSON.parse(row.body);
  if (row.kind === "dismiss_task") {
    const owners = implementors(store, body.task);
    return members.filter(p => (!owners.length || owners.includes(p.id)) && availableForReview(getPresence(store, p.id))).map(p => p.id);
  }
  const subjects = new Set<string>(body.subjects);
  if (typeof body.agent === "string") subjects.add(body.agent);
  const owners = row.kind === "change_task" ? implementors(store, body.task) : [];
  return members.filter(p => !subjects.has(p.id) && (p.permissions.includes("supervise") ||
    (p.permissions.includes("implement") && owners.includes(p.id)))).map(p => p.id);
}

export function withdrawApprovals(store: Store, decision: string): void {
  store.db.prepare(`UPDATE inbox SET obligation = 'answered', pending = NULL
    WHERE kind = 'decision.approval' AND decision = ? AND obligation = 'open'`).run(decision);
  cancelTimer(store, approvalDeadline, decision);
}

function inviteApprovers(store: Store, row: Proposal, eligible: string[]): void {
  const invited = approvers(store, row.id);
  for (const agent of invited) {
    if (!eligible.includes(agent)) store.db.prepare(`UPDATE inbox SET obligation = 'answered', pending = NULL
      WHERE decision = ? AND agent = ? AND kind = 'decision.approval' AND obligation = 'open'`).run(row.id, agent);
  }
  const summary = row.kind === "dispute" ? `Claim dispute ${row.id} to arbitrate the finding.` :
    `${row.kind} decision ${row.id} awaits your ruling. The first eligible yes or no settles it.`;
  for (const agent of eligible) {
    if (!invited.includes(agent)) addNotice(store, agent, "decision.approval", summary, row.id);
  }
}

export function openApproval(store: Store, row: Proposal): void {
  const eligible = candidates(store, row);
  if (!eligible.length) {
    store.emit("approval.requested", { decisionId: row.id });
    return;
  }
  inviteApprovers(store, row, eligible);
  startTimer(store, approvalDeadline, row.id, voteDurationMs);
}

/** No candidates goes straight to the user. Offline candidates get their active-time window to return. */
export function refreshApprovals(store: Store, decision?: string): void {
  const rows = store.db.prepare(`SELECT d.*, t.remaining_ms FROM decisions d LEFT JOIN timers t ON t.subject = d.id AND t.kind = ?
    WHERE d.id IN (SELECT decision FROM decision_approvers) AND (? IS NULL OR d.id = ?) ORDER BY d.rowid`)
    .all(approvalDeadline, decision ?? null, decision ?? null) as (Proposal & { remaining_ms: number | null })[];
  for (const row of rows) {
    const eligible = candidates(store, row);
    if (!eligible.length || (row.remaining_ms === null && eligible.every(id => getPresence(store, id) === "offline"))) {
      withdrawApprovals(store, row.id);
      store.emit("approval.requested", { decisionId: row.id });
    } else inviteApprovers(store, row, eligible);
  }
}
