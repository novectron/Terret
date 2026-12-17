import { chunkScope } from "./chunks.ts";
import { deriveCompletion, withdrawReviewOffers } from "./review-state.ts";
import { submitReview } from "./reviews.ts";
import type { Store } from "./store.ts";
import { addImplementor, checkStart, insertTask, recordClaimBaseline } from "./tasks.ts";
import { refuse, type Operation, type Result } from "./types.ts";
import { independent, chunkById, clearCard, implementors, invalid, missing, nonempty, object, strings, submissionById, submissionValue, taskById, type Submission, type Task, type WorkSnapshot } from "./work-records.ts";
import { createHash } from "node:crypto";

export function isWorkSnapshot(value: unknown): value is WorkSnapshot {
  return object(value) && nonempty(value.revisionId) && nonempty(value.tree) && strings(value.files) && strings(value.undeclared) &&
    (value.suggestions === undefined || strings(value.suggestions)) && (value.beforeClaim === undefined || strings(value.beforeClaim)) &&
    (value.unknownOverlaps === undefined || (Array.isArray(value.unknownOverlaps) && value.unknownOverlaps.every(o => object(o) && nonempty(o.sessionId) && nonempty(o.turnId)))) &&
    Array.isArray(value.overlaps) && [...value.overlaps].every(o => object(o) && nonempty(o.path) && nonempty(o.agent) &&
      (o.certainty === "certain" || o.certainty === "possible"));
}

function submissionResult(row: Submission): Result {
  return { ok: true, value: submissionValue(row) };
}

function contentKey(text: string, files: string[], snapshot?: WorkSnapshot, deliver = false): string {
  if (snapshot && !deliver) return `tree:${snapshot.tree}`;
  const content = [text, snapshot?.tree ?? [...new Set(files)].sort()];
  return `text:${createHash("sha256").update(JSON.stringify(content)).digest("hex")}`;
}

function recordSubmission(store: Store, task: string, chunk: string | null, author: string | null, text: string,
  files: string[], id: string, turn: string | null, key: string, snapshot?: WorkSnapshot): void {
  store.db.prepare(`INSERT INTO submissions (id, task, chunk, author, text, declared, revision_id, tree, files, undeclared, overlaps,
    suggestions, before_claim, unknown_overlaps, created_at, turn_id, content_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, task, chunk, author, text, JSON.stringify(files),
    snapshot?.revisionId ?? null, snapshot?.tree ?? null, JSON.stringify(snapshot?.files ?? files), JSON.stringify(snapshot?.undeclared ?? []),
    JSON.stringify(snapshot?.overlaps ?? []), JSON.stringify(snapshot?.suggestions ?? []), JSON.stringify(snapshot?.beforeClaim ?? []),
    JSON.stringify(snapshot?.unknownOverlaps ?? []), store.clock(), turn, key);
}

export function createDeliverTask(store: Store, decision: string, author: string | null, answer: string): void {
  const id = insertTask(store, { title: "Deliver the Final answer", acceptanceCriteria: ["The answer meets the Goal"],
    expectedPaths: [], dependencies: [], requiredReviews: null }, decision);
  store.db.prepare("UPDATE tasks SET workspace_override = 'shared' WHERE id = ?").run(id);
  if (author) addImplementor(store, taskById(store, id)!, author);
  const submission = store.ids();
  recordSubmission(store, id, null, author, answer, [], submission, null, contentKey(answer, []));
  publishSubmission(store, taskById(store, id)!, submission);
}

function publishSubmission(store: Store, task: Task, submission: string, prior?: Submission): void {
  store.db.prepare("UPDATE tasks SET submission = ?, state = 'in_review' WHERE id = ?").run(submission, task.id);
  const current = submissionById(store, submission)!;
  const claims = store.db.prepare(`SELECT r.id, r.reviewer, s.content_key FROM reviews r JOIN submissions s ON s.id = r.submission
    WHERE r.task = ? AND r.state = 'claimed'`).all(task.id) as { id: string; reviewer: string | null; content_key: string }[];
  for (const claim of claims) {
    if (claim.content_key !== current.content_key || !independent(store, task.id, current, claim.reviewer)) {
      store.db.prepare("UPDATE reviews SET state = 'released' WHERE id = ?").run(claim.id);
    }
  }
  if (prior?.content_key !== current.content_key) withdrawReviewOffers(store, task.id);
  else if (prior.wait_for_agent) store.db.prepare("UPDATE submissions SET wait_for_agent = 1 WHERE id = ?").run(submission);
  deriveCompletion(store, task.id, true);
}

/** Only the final task snapshot is reviewable. Chunk revisions describe their individual scopes. */
const submitOne: Operation = (store, actor, args) => {
  const { kind, id, files = [], text = "", snapshot } = args;
  if (!nonempty(id)) return invalid("Supply the id of the work or review.");
  if (kind === "review") return submitReview(store, actor, id, args);
  if (kind !== "task" && kind !== "chunk") return invalid("Choose task, chunk or review.");
  if (actor.kind !== "agent") return refuse("forbidden", "Submit work as its implementor.");
  if (!strings(files) || typeof text !== "string" || (snapshot !== undefined && !isWorkSnapshot(snapshot))) {
    return invalid("Supply the declared files and optional text. A host snapshot needs revisionId, tree, files, undeclared and overlaps.");
  }
  if (!snapshot && !text.trim()) return invalid("Describe your work for a text-only submission.");
  const chunk = kind === "chunk" ? chunkById(store, id) : undefined;
  if (kind === "chunk" && !chunk) return missing("chunk");
  const t = taskById(store, chunk?.task ?? id);
  if (!t) return missing("task");
  const scope = snapshot?.files ?? files;
  // Without a host tree, the reported text and scope are the only content a reviewer can judge.
  const key = contentKey(text, files, snapshot, t.required_reviews === null);
  const priorId = chunk ? chunk.submission : t.submission;
  const prior = priorId ? submissionById(store, priorId) : undefined;
  if (t.state === "dismissed") return checkStart(store, t)!;
  if (prior?.author === actor.id && (args.submissionId || prior.revision_id === (snapshot?.revisionId ?? null)) && prior.content_key === key &&
      prior.text === text && prior.declared === JSON.stringify(files) && prior.files === JSON.stringify(scope) &&
      prior.suggestions === JSON.stringify(snapshot?.suggestions ?? []) && prior.before_claim === JSON.stringify(snapshot?.beforeClaim ?? []) &&
      prior.unknown_overlaps === JSON.stringify(snapshot?.unknownOverlaps ?? []) &&
      prior.undeclared === JSON.stringify(snapshot?.undeclared ?? []) && prior.overlaps === JSON.stringify(snapshot?.overlaps ?? [])) {
    return submissionResult(prior);
  }
  const denied = checkStart(store, t);
  if (denied) return denied;
  if (!implementors(store, t.id).includes(actor.id) || (chunk && chunk.owner !== actor.id)) {
    return refuse("claim_required", "Claim this work before submitting it.");
  }
  if (!chunk) {
    if (store.db.prepare("SELECT 1 FROM chunks WHERE task = ? AND submission IS NULL").get(t.id)) {
      return refuse("chunks_pending", "Submit all chunks before the final task snapshot.");
    }
    if (chunkScope(store, t.id).some(path => !scope.includes(path))) return refuse("incomplete_scope", "The final task submission must cover every chunk's files.");
  }
  if (snapshot) recordClaimBaseline(store, t, args.baseline);
  store.workChanged = store.progressed = true;
  const submission = nonempty(args.submissionId) ? args.submissionId : store.ids();
  recordSubmission(store, t.id, chunk?.id ?? null, actor.id, text, files, submission,
    nonempty(args.turnId) ? args.turnId : null, key, snapshot);
  if (chunk) {
    store.db.prepare("UPDATE chunks SET submission = ? WHERE id = ?").run(submission, chunk.id);
    store.db.prepare("UPDATE tasks SET submission = NULL, state = 'in_progress' WHERE id = ?").run(t.id);
    clearCard(store, "review_needed", t.id);
  } else publishSubmission(store, t, submission, prior);
  return submissionResult(submissionById(store, submission)!);
};

/** A host that prepared both snapshots publishes the last chunk and its reviewable task together. */
export const submit: Operation = (store, actor, args) => {
  if (args.kind !== "chunk" || !object(args.finalTask)) return submitOne(store, actor, args);
  store.db.exec("SAVEPOINT final_chunk");
  const chunk = submitOne(store, actor, args);
  if (!chunk.ok) { store.db.exec("RELEASE final_chunk"); return chunk; }
  const record = chunk.value as ReturnType<typeof submissionValue>;
  const task = submitOne(store, actor, { ...args.finalTask, kind: "task", id: record.task });
  if (!task.ok) store.db.exec("ROLLBACK TO final_chunk");
  store.db.exec("RELEASE final_chunk");
  if (!task.ok) return task;
  const final = task.value as ReturnType<typeof submissionValue>;
  return { ok: true, value: { ...record, taskSubmissionId: final.id } };
};
