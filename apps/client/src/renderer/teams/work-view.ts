import type { MessageRef } from "@terret/acf-agent";
import type { TeamDecision, TeamTask } from "@terret/protocol";

export const stateLabel: Record<TeamTask["state"], string> = {
  open: "Open", in_progress: "In progress", in_review: "In review", complete: "Complete", dismissed: "Dismissed",
};

/** Resolve links against the Board's current records, including work created by an approved plan. */
export function linkedTask(ref: MessageRef, tasks: TeamTask[], decisions: TeamDecision[]) {
  if (ref.kind === "thread") return tasks.find(t => t.thread === ref.name);
  if (ref.kind !== "decision") return;
  const d = decisions.find(d => d.id === ref.id);
  if (!d || (d.kind === "dispute" && d.thread)) return;
  const body = d.body && typeof d.body === "object" && !Array.isArray(d.body) ? d.body : {};
  return tasks.find(t => d.tasks?.includes(t.id) || t.id === body.task || t.id === body.id ||
    t.chunks.some(c => c.id === body.id || d.chunks?.includes(c.id)) || t.reviews.some(r => r.id === body.id) ||
    t.findings.some(f => f.id === body.finding));
}

type Judgment = { passed?: boolean; evidence: string; finding: string };
type DraftReview = Record<string, Judgment>;
export function editJudgment(draft: DraftReview, action: { criterion: string; patch: Partial<Judgment> }): DraftReview {
  const prior = Object.hasOwn(draft, action.criterion) ? draft[action.criterion] : undefined;
  return { ...draft, [action.criterion]: { evidence: "", finding: "", ...prior, ...action.patch } };
}
export function reviewCriteria(names: string[], draft: DraftReview) {
  const criteria = [];
  for (const criterion of names) {
    const row = Object.hasOwn(draft, criterion) ? draft[criterion] : undefined;
    if (row?.passed === undefined || !row.evidence.trim()) return null;
    criteria.push({ criterion, passed: row.passed, evidence: row.evidence.trim(),
      ...!row.passed && row.finding.trim() && { findings: [row.finding.trim()] } });
  }
  return criteria;
}
