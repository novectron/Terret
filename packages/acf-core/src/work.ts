import { decisionOps } from "./decisions.ts";
import { claim, release } from "./claims.ts";
import { reviewCoverage, reviewShortage } from "./review-coverage.ts";
import type { Store } from "./store.ts";
import { submit } from "./submissions.ts";
import { workspaceOps } from "./task-workspaces.ts";
import { refreshOffers, reopenTask } from "./tasks.ts";
import { refuse, query, type Operation } from "./types.ts";
import { chunkById, clearCard, invalid, missing, nonempty, reviewById, showCard, stringList, submissionById, submissionValue, taskById, taskResult, taskValue, terminal, type Submission, type Task } from "./work-records.ts";

function acceptanceCard(store: Store, id: string) {
  const row = store.db.prepare("SELECT payload FROM work_cards WHERE kind = 'changed_since_review' AND subject = ?").get(id);
  return row && JSON.parse(row.payload as string) as {
    submissionId: string; revisionId: string; reviewedTree: string; tree: string;
  };
}

export const workOps: Record<string, Operation> = {
  ...workspaceOps,
  claim: (store, actor, args) => claim(store, actor, args, decisionOps.raise),
  release, submit,
  "work.waitForAgent"(store, actor, { id, submissionId }) {
    if (actor.kind !== "user") return refuse("forbidden", "Only the user can defer a review.");
    const task = nonempty(id) && taskById(store, id);
    if (!task || !nonempty(submissionId) || task.submission !== submissionId || task.state !== "in_review" ||
        !store.db.prepare("SELECT 1 FROM work_cards WHERE kind = 'review_needed' AND subject = ?").get(id)) {
      return refuse("stale_approval", "This submission no longer needs a user review.");
    }
    store.db.prepare("UPDATE submissions SET wait_for_agent = 1 WHERE id = ?").run(submissionId);
    reviewShortage(store, task, submissionById(store, submissionId)!, true);
    return { ok: true, value: id };
  },
  "tasks.get": query((store, _actor, { id }) => nonempty(id) ? taskResult(store, id) : invalid("Supply the task id.")),
  "tasks.list": query(store => ({ ok: true, value: (store.db.prepare("SELECT * FROM tasks ORDER BY rowid").all() as Task[])
    .map(t => taskValue(store, t)) })),
  "submissions.get": query((store, _actor, { id }) => {
    if (!nonempty(id)) return invalid("Supply the submission id.");
    const s = submissionById(store, id) ?? store.db.prepare("SELECT * FROM submissions WHERE revision_id = ? ORDER BY rowid DESC LIMIT 1").get(id) as Submission | undefined;
    return s ? { ok: true, value: submissionValue(s) } : missing("submission");
  }),
  "host.reviewCheckoutCurrent": query((store, actor, { id, reviewer }) => {
    if (actor.kind !== "host" || !nonempty(id)) return invalid("Supply the review id.");
    if (reviewer !== null && !nonempty(reviewer)) return invalid("Supply the checkout owner.");
    const current = store.db.prepare(`SELECT 1 FROM reviews r
      JOIN tasks t ON t.id = r.task
      JOIN submissions current ON current.id = t.submission
      JOIN submissions reviewed ON reviewed.id = r.submission
      WHERE r.id = ? AND r.state = 'claimed' AND r.reviewer IS ? AND current.content_key = reviewed.content_key`).get(id, reviewer);
    return { ok: true, value: !!current };
  }),
  "host.reviewOfferCurrent": query((store, actor, { notice }) => {
    if (actor.kind !== "host" || typeof notice !== "number") return invalid("Supply a review offer receipt.");
    const row = store.db.prepare(`SELECT i.agent, i.task FROM inbox i JOIN tasks t ON t.id = i.task
      WHERE i.id = ? AND i.kind = 'review.available' AND t.state = 'in_review'
      AND i.id = (SELECT max(id) FROM inbox WHERE agent = i.agent AND task = i.task AND kind = i.kind)`).get(notice);
    if (!row) return { ok: true, value: false };
    const task = taskById(store, row.task as string)!;
    return { ok: true, value: reviewCoverage(store, task, submissionById(store, task.submission!)!).audience.includes(row.agent as string) };
  }),
  "work.approvals": query((store, actor) => actor.kind === "agent" ? refuse("forbidden", "Work approvals belong to the user.") :
    { ok: true, value: store.db.prepare("SELECT payload, created_at FROM work_cards ORDER BY rowid").all().map(c =>
      ({ work: JSON.parse(c.payload as string), createdAt: Number(c.created_at) })) }),
  "host.workContext": query((store, actor, { id, kind, agent }) => {
    if (actor.kind !== "host" || !nonempty(id) || !nonempty(agent)) return invalid("Supply the work id and member.");
    const chunk = kind === "chunk" ? chunkById(store, id) : undefined;
    const taskId = chunk?.task ?? (kind === "review" ? reviewById(store, id)?.task : id);
    const task = taskId && taskById(store, taskId);
    if (!task || (kind === "chunk" && !chunk)) return missing("task");
    const claims = store.db.prepare("SELECT task, claimed_at FROM task_implementors WHERE agent = ? AND active ORDER BY claimed_at DESC, rowid DESC")
      .all(agent) as { task: string; claimed_at: number | null }[];
    const claim = claims.find(c => c.task === task.id);
    // Concurrent claims by one implementor are confined to a corrective family.
    const familyClaims = claims.length < 2 ? [] : claims.map(c => ({
      current: c.task === task.id, claimedAt: Number(c.claimed_at ?? 0),
      declared: store.db.prepare(`SELECT declared FROM submissions WHERE id IN
        (SELECT submission FROM tasks WHERE id = ? UNION SELECT submission FROM chunks WHERE task = ?)`)
        .all(c.task, c.task).flatMap(s => stringList(s.declared as string)),
    }));
    const parent = task.parent ? taskById(store, task.parent) : undefined;
    const base = task.baseline ? submissionById(store, task.baseline) : undefined;
    // A later submitter or chunk owner need not be the agent whose turn established the baseline.
    const origin = task.base_commit || task.baseline ? null : store.db.prepare(
      `SELECT agent, claim_turn AS turnId, claimed_at AS at FROM task_implementors
       WHERE task = ? AND assignment_notice IS ? AND claimed_at >= ? ORDER BY claimed_at, rowid LIMIT 1`)
      .get(task.id, task.base_assignment, task.started_at) as { agent: string; turnId: string | null; at: number } | undefined;
    return { ok: true, value: { task: taskValue(store, task), baseAt: base?.created_at ?? task.base_at, assignment: task.base_assignment,
      origin: origin ?? null,
      claimedAt: chunk?.claimed_at ?? Number(claim?.claimed_at ?? task.started_at ?? store.clock()), familyClaims,
      parent: parent && base ? { claimedAt: parent.started_at ?? 0, files: JSON.parse(base.files) } : null } };
  }),
  "host.assignmentBaseline"(store, actor, { id, notice, agent, turnId, commit, at }) {
    if (actor.kind !== "host" || !nonempty(id) || !nonempty(agent) || (turnId !== null && !nonempty(turnId)) || typeof notice !== "number" ||
        typeof at !== "number" || (commit !== null && !nonempty(commit))) return invalid("Supply the assignment notice and its baseline.");
    const receipt = store.db.prepare("SELECT task FROM inbox WHERE id = ? AND agent = ? AND kind = 'assignment'").get(notice, agent);
    if (receipt?.task !== id) return invalid("Unknown assignment receipt.");
    if (commit !== null) store.db.prepare("UPDATE tasks SET base_commit = ?, base_at = ? WHERE id = ? AND base_assignment = ? AND base_commit IS NULL")
      .run(commit, at, id, notice);
    if (turnId !== null) store.db.prepare("UPDATE task_implementors SET claim_turn = ? WHERE task = ? AND agent = ? AND active AND assignment_notice = ? AND claim_turn IS NULL")
      .run(turnId, id, agent, notice);
    return { ok: true, value: id };
  },
  "host.acceptanceCandidate": query((store, actor, { id, submissionId, tree }) => {
    if (actor.kind !== "host" || !nonempty(id)) return invalid("Supply the task id.");
    const card = acceptanceCard(store, id);
    if (!card || card.submissionId !== submissionId || card.tree !== tree) return refuse("stale_acceptance", "Refresh the task before reviewing these changes.");
    return { ok: true, value: { revisionId: card.revisionId, reviewedTree: card.reviewedTree } };
  }),
  "work.acceptAnyway"(store, actor, { id, submissionId, tree }) {
    if (actor.kind !== "user" || !nonempty(id)) return invalid("Only the user can accept a changed revision.");
    const card = acceptanceCard(store, id);
    if (!card || card.submissionId !== submissionId || card.tree !== tree) return refuse("stale_acceptance", "Refresh the task before accepting this change.");
    acceptRevision(store, id, card.revisionId);
    return taskResult(store, id);
  },
  "tasks.reopen"(store, actor, { id }) {
    if (actor.kind !== "user") return refuse("forbidden", "Only the user can reopen a task.");
    if (!nonempty(id)) return invalid("Supply the task id.");
    let t = taskById(store, id);
    if (!t) return missing("task");
    if (!terminal(t)) return refuse("task_open", "Choose a completed or dismissed task to reopen.");
    reopenTask(store, t);
    while (t.parent) {
      store.db.prepare("UPDATE findings SET state = 'open' WHERE child = ?").run(t.id);
      t = taskById(store, t.parent)!;
      if (t.state === "dismissed") reopenTask(store, t);
      else if (t.state === "complete") {
        store.db.prepare("UPDATE tasks SET state = 'in_review', acceptance_request = NULL, accepted_revision = NULL WHERE id = ?").run(t.id);
        store.db.prepare("UPDATE task_dependencies SET flagged = 1 WHERE prerequisite = ?").run(t.id);
        if (t.thread) store.db.prepare("UPDATE threads SET closed = 0 WHERE name = ?").run(t.thread);
        clearCard(store, "changed_since_review", t.id);
      }
    }
    refreshOffers(store);
    return taskResult(store, id);
  },
  "host.acceptanceChecked"(store, actor, { taskId, requestId, revisionId, reviewedTree, tree }) {
    if (actor.kind !== "host") return refuse("forbidden", "Only the host can report the acceptance snapshot.");
    if (!nonempty(taskId) || !nonempty(requestId) || !nonempty(revisionId) || !nonempty(reviewedTree) || !nonempty(tree)) {
      return invalid("Supply the acceptance request and captured revision.");
    }
    const t = taskById(store, taskId);
    if (!t) return missing("task");
    if (t.state !== "complete" || t.acceptance_request !== requestId || !t.submission) {
      return refuse("stale_acceptance", "The task has a different acceptance snapshot request.");
    }
    const changedSinceReview = tree !== reviewedTree;
    if (!t.accepted_revision) {
      if (changedSinceReview) showCard(store, taskId, { kind: "changed_since_review", taskId,
        submissionId: t.submission, reviewedTree, tree, revisionId });
      else acceptRevision(store, taskId, revisionId);
    }
    return { ok: true, value: { taskId, changedSinceReview } };
  },
};

function acceptRevision(store: Store, id: string, revision: string) {
  store.db.prepare("INSERT INTO accepted_work VALUES (?, ?)").run(revision, id);
  store.db.prepare("UPDATE tasks SET accepted_revision = ? WHERE id = ?").run(revision, id);
  store.changed = store.workChanged = true;
  clearCard(store, "changed_since_review", id);
  refreshOffers(store);
}

export function workStatus(store: Store, agent: string) {
  const assignments = store.db.prepare("SELECT kind, id, task FROM open_claims WHERE agent = ?").all(agent) as { kind: string; id: string; task: string }[];
  const offers = store.db.prepare("SELECT task FROM inbox WHERE kind = 'offer' AND agent = ? AND obligation = 'open'").all(agent);
  const availableReviews = (store.db.prepare("SELECT * FROM tasks WHERE state = 'in_review'").all() as Task[]).filter(t =>
    reviewCoverage(store, t, submissionById(store, t.submission!)!).audience.includes(agent));
  const tasks = new Set([...assignments.map(a => a.task), ...offers.map(r => r.task as string), ...availableReviews.map(t => t.id)]);
  const submissions = store.db.prepare("SELECT id FROM submissions WHERE author = ? ORDER BY rowid").all(agent).map(s => s.id as string);
  return { assignments, submissions, availableReviews: availableReviews.map(t => t.id),
    tasks: [...tasks].map(id => taskValue(store, taskById(store, id)!)) };
}
