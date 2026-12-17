import { FindingDispute, PlanBody, type TeamDecision, type TeamDetail, type TeamTask } from "@terret/protocol";
import { memberName } from "./review.ts";

export function whoCanDecide(team: TeamDetail, d: TeamDecision) {
  if (d.state !== "open") return null;
  if (d.kind === "finish" && !d.readyForApproval) return null;
  if (d.vote?.state === "open") {
    return "Vote: " + d.canDecide.map(id => memberName(team, id)).join(", ");
  }
  if (d.escalated || !d.canDecide.length) return "You";
  return d.canDecide.map(id => id === "user" ? "You" : memberName(team, id)).join(", ");
}

export function ruledBy(team: TeamDetail, d: TeamDecision) {
  if (d.decidedBy) return d.decidedBy === "user" ? "You" : memberName(team, d.decidedBy.id);
  if (d.kind === "join" && d.state === "approved" && d.vote?.state === "passed") return "Implementors’ vote";
  if (d.state === "rejected" && d.vote?.state === "failed") return "Team vote";
  return null;
}

export function voteSummary(team: TeamDetail, vote: NonNullable<TeamDecision["vote"]>) {
  const { yes, no, abstain } = vote.tally;
  const answered = new Set(vote.answers.map(a => a.agent));
  return { tally: `${yes} yes · ${no} no · ${abstain} abstain`,
    unanswered: vote.electorate.filter(id => !answered.has(id)).map(id => memberName(team, id)) };
}

/** Resolve local plan keys before approval gives the proposed tasks durable ids. */
export function planReview(d: TeamDecision, existing: TeamTask[]) {
  if (d.kind !== "plan") return null;
  const plan = PlanBody.safeParse(d.body).data;
  if (!plan) return null;
  const titles = new Map(existing.map(t => [t.id, t.title]));
  const steps = new Map(plan.tasks.flatMap((task, index) => task.key ? [[task.key, index + 1] as const] : []));
  return { text: plan.text, tasks: plan.tasks.map(t => ({ title: t.title, criteria: t.acceptanceCriteria,
    dependencies: (t.dependencies ?? []).map(id => steps.has(id) ? { step: steps.get(id)! } : { title: titles.get(id) ?? id }) })) };
}

export function planningBanner(team: TeamDetail) {
  if (team.teamMode !== "planning") return null;
  if (team.planStatus === "open") return { label: "Plan proposed", decisionId: team.planDecisionId };
  if (team.planStatus === "approved") return { label: "Approved", decisionId: team.planDecisionId };
  return { label: "No plan yet", decisionId: undefined };
}

export function disputedFinding(team: TeamDetail, d: TeamDecision) {
  if (d.kind !== "dispute") return;
  const id = FindingDispute.safeParse(d.body).data?.finding;
  return id ? team.tasks.flatMap(t => t.findings).find(f => f.id === id) : undefined;
}

export function arbitration(team: TeamDetail, d: TeamDecision) {
  if (d.arbitrator === undefined) return null;
  const toUser = d.state === "open" && (d.escalated || d.canDecide.includes("user"));
  if (d.arbitrator) return "Arbitrator: " + memberName(team, d.arbitrator) + (toUser ? " · Comes to you" : "");
  if (d.state !== "open") return null;
  return toUser ? "Comes to you" : "Waiting for an arbitrator";
}
