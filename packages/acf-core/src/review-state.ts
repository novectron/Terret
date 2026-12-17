import { roster } from "./participants.ts";
import { availableForReview, getPresence } from "./presence.ts";
import { reviewShortage, passingReviews } from "./review-coverage.ts";
import { addNotice, type Store } from "./store.ts";
import { flagDependents, refreshOffers } from "./tasks.ts";
import { closeSourceThread } from "./threads.ts";
import { clearCard, reviewRequirement, stringList, submissionById, taskById, terminal, type Review, type Submission, type Task, independent } from "./work-records.ts";

function deliverReviewsPending(store: Store, task: Task, submission: Submission, members: string[], passed: Review[]): boolean {
  const covered = new Set(passed.map(review => review.reviewer));
  const canReview = roster(store).filter(p => p.permissions.includes("review") && availableForReview(getPresence(store, p.id)) &&
    independent(store, task.id, submission, p.id)).map(p => p.id);
  return members.some(agent => !covered.has(agent) && (!covered.has(null) || canReview.includes(agent)));
}

export function taskFamily(store: Store, root: string): Task[] {
  return store.db.prepare(`WITH RECURSIVE family(id) AS (VALUES (?) UNION ALL
    SELECT t.id FROM tasks t JOIN family f ON t.parent = f.id)
    SELECT t.* FROM tasks t JOIN family f ON f.id = t.id ORDER BY t.rowid`).all(root) as Task[];
}

function requestAcceptance(store: Store, root: Task): void {
  const files = new Set<string>();
  const revisions: string[] = [];
  for (const t of taskFamily(store, root.id)) {
    if (!t.submission || (t.id !== root.id && t.state !== "complete")) continue;
    const s = submissionById(store, t.submission)!;
    if (!s.revision_id) continue;
    revisions.push(s.revision_id);
    for (const path of stringList(s.files)) files.add(path);
  }
  const [initial, ...fixes] = revisions;
  if (!initial) return;
  const requestId = store.ids();
  store.db.prepare("UPDATE tasks SET acceptance_request = ? WHERE id = ?").run(requestId, root.id);
  store.emit("work.acceptanceRequested", { taskId: root.id, requestId, submissionId: root.submission!, revisions: [initial, ...fixes], files: [...files] });
}

export function closeTaskClaims(store: Store, task: Task): void {
  store.db.prepare("UPDATE task_implementors SET active = 0 WHERE task = ? AND active").run(task.id);
  store.db.prepare("UPDATE reviews SET state = 'released' WHERE task = ? AND state = 'claimed'").run(task.id);
  if (task.thread) closeSourceThread(store, "task", task.thread);
  clearCard(store, "review_needed", task.id);
  withdrawReviewOffers(store, task.id);
}

export function withdrawReviewOffers(store: Store, id: string): void {
  store.db.prepare("DELETE FROM review_offers WHERE task = ?").run(id);
  store.db.prepare("UPDATE inbox SET pending = NULL WHERE kind = 'review.available' AND task = ? AND pending IS NOT NULL").run(id);
}

export function dismissTask(store: Store, id: string): void {
  store.workChanged = true;
  const family = taskFamily(store, id);
  for (const task of family) {
    closeTaskClaims(store, task);
    store.db.prepare("UPDATE tasks SET state = 'dismissed', acceptance_request = NULL, accepted_revision = NULL WHERE id = ?").run(task.id);
    store.db.prepare("UPDATE chunks SET owner = NULL, dismissed = 1 WHERE task = ?").run(task.id);
    store.db.prepare("UPDATE findings SET state = 'dismissed' WHERE child = ? OR task = ?").run(task.id, task.id);
    store.db.prepare("UPDATE inbox SET pending = NULL WHERE task = ? AND pending IS NOT NULL").run(task.id);
    clearCard(store, "changed_since_review", task.id);
    clearCard(store, "all_declined", task.id);
    flagDependents(store, task, "dismissed");
  }
  if (family[0]?.parent) deriveCompletion(store, family[0].parent);
  refreshOffers(store);
}

/** Recompute up the corrective chain in the same dispatch as the ruling or review. */
export function deriveCompletion(store: Store, id: string, offerReviews?: true): void {
  const t = taskById(store, id)!;
  if (t.state === "dismissed" || !t.submission || (t.state === "complete" && t.required_reviews !== null)) return;
  const s = submissionById(store, t.submission)!;
  const { count, members } = reviewRequirement(store, t);
  const passed = passingReviews(store, t, s, members);
  const reviewsPending = members ? deliverReviewsPending(store, t, s, members, passed) : passed.length < count;
  if (store.db.prepare("SELECT 1 FROM chunks WHERE task = ? AND submission IS NULL").get(id) ||
      store.db.prepare("SELECT 1 FROM findings WHERE task = ? AND state = 'open'").get(id) ||
      reviewsPending) {
    if (t.state === "complete") store.db.prepare("UPDATE tasks SET state = 'in_review' WHERE id = ?").run(id);
    reviewShortage(store, t, s, offerReviews);
    return;
  }
  if (terminal(t)) return;
  store.workChanged = true;
  store.db.prepare("UPDATE tasks SET state = 'complete' WHERE id = ?").run(id);
  const implementors = store.db.prepare("SELECT agent FROM task_implementors WHERE task = ?").all(id) as { agent: string }[];
  for (const { agent } of implementors) addNotice(store, agent, "task.complete", `Task ${id} (“${t.title}”) is complete.`, null, null, id);
  closeTaskClaims(store, t);
  if (t.parent) {
    store.db.prepare("UPDATE findings SET state = 'resolved' WHERE child = ?").run(id);
    deriveCompletion(store, t.parent);
  } else if (t.required_reviews !== null) requestAcceptance(store, t);
  refreshOffers(store);
}
