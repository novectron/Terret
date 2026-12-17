import { roster } from "./participants.ts";
import { availableForReview, getPresence } from "./presence.ts";
import { addNotice, type Store } from "./store.ts";
import { clearCard, reviewRequirement, showCard, stringList, type Review, type Submission, type Task, effectiveJudgments, currentReviews, independent } from "./work-records.ts";

export function passingReviews(store: Store, task: Task, s: Submission, members = reviewRequirement(store, task).members): Review[] {
  const required = stringList(task.criteria);
  return currentReviews(store, task, s, members).filter(review => {
    const criteria = effectiveJudgments(store, review);
    return required.every(name => criteria.some(c => c.criterion === name && c.passed));
  });
}

/** A claim reserves its review slot even while its owner is temporarily unavailable. */
export function reviewCoverage(store: Store, task: Task, s: Submission) {
  const { count, members } = reviewRequirement(store, task);
  const covered = new Set(passingReviews(store, task, s, members).map(r => r.reviewer));
  const claims = store.db.prepare("SELECT reviewer FROM reviews WHERE task = ? AND state = 'claimed'").all(task.id) as { reviewer: string | null }[];
  for (const claim of claims) if (claim.reviewer === null || !members || members.includes(claim.reviewer)) covered.add(claim.reviewer);
  const potential = roster(store).filter(p => p.permissions.includes("review") && !covered.has(p.id) &&
    independent(store, task.id, s, p.id)).map(p => p.id);
  const available = potential.filter(id => availableForReview(getPresence(store, id)));
  // A corrective task whose finding came from the user goes back to the same reviewer by default.
  const userReview = task.parent && task.default_reviewer === null && !covered.has(null) && !s.wait_for_agent;
  const remaining = members && covered.has(null) ? available.length : count - covered.size;
  const missing = remaining > 0 ? Math.max(userReview ? 1 : 0, remaining - available.length) : 0;
  const audience = userReview || remaining <= 0 ? [] :
    task.default_reviewer && available.includes(task.default_reviewer) ? [task.default_reviewer] : available;
  return { audience, missing, canWait: potential.length > 0 };
}

export function reviewShortage(store: Store, task: Task, s: Submission, offerTo?: string | true): void {
  const { audience, missing, canWait } = reviewCoverage(store, task, s);
  if (missing > 0 && !(s.wait_for_agent && canWait)) {
    showCard(store, task.id, { kind: "review_needed", taskId: task.id, submissionId: s.id, missing, canWait });
  } else {
    clearCard(store, "review_needed", task.id);
  }
  store.db.prepare(`UPDATE inbox SET pending = NULL WHERE kind = 'review.available' AND task = ? AND pending IS NOT NULL
    AND agent NOT IN (SELECT value FROM json_each(?))`).run(task.id, JSON.stringify(audience));
  if (!offerTo) return;
  for (const agent of audience) {
    if (offerTo !== true && offerTo !== agent) continue;
    if (store.db.prepare("INSERT OR IGNORE INTO review_offers (task, agent) VALUES (?, ?)").run(task.id, agent).changes) {
      addNotice(store, agent, "review.available", `Review ${task.title} (task ${task.id}).`, null, null, task.id);
    }
  }
}
