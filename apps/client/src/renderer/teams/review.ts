import { DismissTaskBody, type BrowserPrompt, type NeedsYouItem, type PlanningFlag, type TeamDecision, type TeamDetail, type WorkApproval } from "@terret/protocol";

export type Member = TeamDetail["members"][number];
type Need = { kind: "decision"; card: NeedsYouItem; decision: TeamDecision } | { kind: "work"; card: NeedsYouItem; work: WorkApproval }
  | { kind: "planning"; card: PlanningFlag }
  | { kind: "limit"; card: NeedsYouItem; sessionId: string }
  | { kind: "folder"; card: NeedsYouItem; taskId: string }
  | { kind: "browser"; member: Member; prompt: BrowserPrompt }
  | { kind: "request"; member: Member; request: Member["requests"][number] };

export function awaitsRuling(decision: TeamDecision) {
  if (decision.state !== "open") return false;
  if (decision.kind === "finish") return decision.readyForApproval === true;
  return decision.vote?.state !== "open";
}

function directNeed(card: NeedsYouItem): Need | undefined {
  if ((card.kind === "merge_first" || card.kind === "main_copy") && card.taskId) return { kind: "folder", card, taskId: card.taskId };
  if (card.kind === "usage_limit_reset" && card.sessionId) return { kind: "limit", card, sessionId: card.sessionId };
  if (card.planning) return { kind: "planning", card };
  if (card.work) return { kind: "work", card, work: card.work };
}

/** Keep resolved decisions and votes out of the badge. Each native request has its own destination. */
export function reviewItems(team: TeamDetail, cards: NeedsYouItem[], decisions: TeamDecision[],
  browser: Record<string, BrowserPrompt | "allowed" | undefined> = {}) {
  const needs: Need[] = [];
  const seenCards = new Set<string>();
  const pending = new Set<string>();
  const actionable = new Map(decisions.filter(awaitsRuling).map(d => [d.id, d]));
  for (const card of cards.filter(c => c.teamId === team.id && c.resolvedAt === null).sort((a, b) => a.createdAt - b.createdAt)) {
    const need = directNeed(card);
    if (need) {
      if (!seenCards.has(card.id)) needs.push(need);
      seenCards.add(card.id);
      continue;
    }
    if (!card.decisionId) continue;
    const decision = actionable.get(card.decisionId);
    if (!decision || pending.has(card.decisionId)) continue;
    pending.add(card.decisionId);
    needs.push({ kind: "decision", card, decision });
  }
  for (const member of team.members) {
    for (const request of member.requests) needs.push({ kind: "request", member, request });
    const prompt = browser[member.sessionId];
    if (prompt && prompt !== "allowed") needs.push({ kind: "browser", member, prompt });
  }
  return { needs, count: needs.length, open: decisions.filter(d => d.state === "open"), recent: decisions.filter(d => d.state !== "open").reverse() };
}

/** Only an approved finish belongs to the completed Goal pinned in General. */
export function finalAnswer(team: TeamDetail, decisions: TeamDecision[]) {
  if (team.goal.state === "done") return decisions.findLast(d => d.kind === "finish" && d.state === "approved");
}

export function memberName(team: TeamDetail, id: string) {
  return team.members.find(m => m.sessionId === id)?.displayName ?? team.formerNames[id] ?? "Former member";
}

export function decisionTitle(d: Pick<TeamDecision, "kind">) {
  const names: Record<string, string> = { goal: "Goal draft", finish: "Final answer", switch_mode: "Planning",
    plan: "Plan", new_task: "New task", dismiss_task: "Dismiss task", change_task: "Change task", role: "Role change" };
  return names[d.kind] ?? d.kind.charAt(0).toUpperCase() + d.kind.slice(1).replaceAll("_", " ");
}

export function decisionText(team: TeamDetail, d: TeamDecision): string {
  if (d.kind === "dismiss_task") {
    const dismissal = DismissTaskBody.safeParse(d.body).data;
    if (dismissal) {
      const task = team.tasks.find(t => t.id === dismissal.task);
      return [task?.title, dismissal.reason].filter(Boolean).join("\n");
    }
  }
  const body = d.body;
  if (typeof body === "string") return body;
  if (body && typeof body === "object" && !Array.isArray(body)) {
    if (d.kind === "finish" && typeof body.answer === "string") return body.answer;
    const agent = body.agent;
    if (d.kind === "role" && typeof agent === "string" && typeof body.role === "string") return memberName(team, agent) + " → " + body.role;
    for (const field of ["text", "answer", "summary", "title"]) if (typeof body[field] === "string") return body[field];
    if (d.kind === "switch_mode") return (body.on ? "Enable" : "End") + " Planning " + (body.scope === "thread" ? "in #" + body.thread : "for the team");
  }
  return JSON.stringify(body, null, 2);
}
