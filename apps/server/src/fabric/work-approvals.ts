import { type NeedsYouItem, type WorkApproval } from "@terret/protocol";
import { value, type LiveTeam } from "./live-team.ts";

export function workCard(team: LiveTeam, work: WorkApproval, createdAt: number, resolvedAt: number | null = null): NeedsYouItem {
  if (work.kind === "idle_team") return { id: `${team.id}/idle_team`, decisionId: null, teamId: team.id, sessionId: null,
    kind: work.kind, summary: "The team is waiting for " + work.waitingOn + ".", work, createdAt, resolvedAt };
  const task = value(team.kernel.dispatch({ actor: { kind: "host" }, op: "tasks.get", args: { id: work.taskId } })) as {
    title: string; implementors: string[];
  };
  const subject = work.kind === "stuck_claim" ? [work.target, work.id, work.agent] : [work.taskId];
  const labels = { all_declined: "Everyone declined", review_needed: "Independent review needed",
    changed_since_review: "Changed since review", stuck_claim: "Stuck claim" };
  return { id: [team.id, work.kind, ...subject].join("/"), decisionId: null, teamId: team.id, kind: work.kind, work,
    sessionId: work.kind === "stuck_claim" ? work.agent : task.implementors[0] ?? null,
    summary: labels[work.kind] + " · " + task.title, createdAt, resolvedAt };
}

/** The kernel owns the live set, including withdrawals when a reviewer becomes available again. */
export function workNeeds(team: LiveTeam) {
  const rows = value(team.kernel.dispatch({ actor: { kind: "user" }, op: "work.approvals", args: {} })) as
    { work: WorkApproval; createdAt: number }[];
  return rows.map(row => workCard(team, row.work, row.createdAt));
}
