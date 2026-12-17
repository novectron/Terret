import { hasPermission } from "./participants.ts";
import { passingReviews, reviewCoverage, reviewShortage } from "./review-coverage.ts";
import { deriveCompletion, dismissTask } from "./review-state.ts";
import { addNotice, type Store } from "./store.ts";
import { addImplementor, insertTask, refreshOffers, reopenTask } from "./tasks.ts";
import { refuse, type ActiveActor, type Result } from "./types.ts";
import { independent, clearCard, implementors, missing, nonempty, object, reviewById, reviewRequirement, reviewValue, stringList, strings, submissionById, submissionValue, taskById, terminal, type ChecksState, type Criterion, type Finding, type Judgment, type Review, type Submission, type Task } from "./work-records.ts";

export function reviewOwner(actor: ActiveActor) {
  return actor.kind === "agent" ? actor.id : null;
}
function mayReview(actor: ActiveActor) {
  return actor.kind === "user" || (actor.kind === "agent" && hasPermission(actor.role, "review"));
}
export function claimReview(store: Store, actor: ActiveActor, id: string): Result {
  if (!mayReview(actor)) return refuse("forbidden", "Review permission is required.");
  const t = taskById(store, id);
  if (!t) return missing("task");
  if (terminal(t) || !t.submission) return refuse("not_reviewable", "Wait for an open task with a task submission.");
  const s = submissionById(store, t.submission)!;
  const owner = reviewOwner(actor);
  if (!independent(store, id, s, owner)) return refuse("not_independent", "An implementor or author of a certain overlap cannot review this revision.");
  const held = store.db.prepare("SELECT * FROM reviews WHERE task = ? AND state = 'claimed' ORDER BY rowid").all(id) as Review[];
  let review = held.find(r => r.reviewer === owner);
  if (!review) {
    const { count, members } = reviewRequirement(store, t);
    const passed = passingReviews(store, t, s, members);
    const covered = members ? owner === null && !reviewCoverage(store, t, s).missing : held.length + passed.length >= count;
    if (passed.some(r => r.reviewer === owner) || covered) {
      return refuse("review_covered", "The required reviews are already claimed or passed.");
    }
    store.workChanged = store.progressed = true;
    const reviewId = store.ids();
    store.db.prepare("INSERT INTO reviews (id, task, submission, reviewer, state) VALUES (?, ?, ?, ?, 'claimed')")
      .run(reviewId, id, s.id, owner);
    review = reviewById(store, reviewId)!;
    reviewShortage(store, t, s);
  }
  return { ok: true, value: { ...reviewValue(store, review, s), acceptanceCriteria: stringList(t.criteria), submission: submissionValue(s) } };
}

function judgments(t: Task, input: unknown): Result<Criterion[]> {
  const names = stringList(t.criteria);
  const expected = `The criteria are: ${names.map(name => JSON.stringify(name)).join(", ")}.`;
  if (!Array.isArray(input) || input.length !== names.length)
    return refuse("invalid_args", `Submit one judgment for each of the ${names.length} acceptance criteria. ${expected}`);
  const result: Criterion[] = [];
  for (const c of input) {
    const problem = !object(c) ? "Each judgment must be an object with criterion, passed and evidence."
      : !nonempty(c.criterion) || !names.includes(c.criterion) ? `Unknown criterion ${JSON.stringify(c.criterion)}. Copy each criterion exactly. ${expected}`
      : result.some(r => r.criterion === c.criterion) ? `Criterion ${JSON.stringify(c.criterion)} is judged twice.`
      : typeof c.passed !== "boolean" ? `Set passed to true or false for ${JSON.stringify(c.criterion)}.`
      : !nonempty(c.evidence) ? `Give evidence for ${JSON.stringify(c.criterion)}.`
      : c.findings !== undefined && !strings(c.findings) ? `Findings for ${JSON.stringify(c.criterion)} must be a list of strings.`
      : c.passed && c.findings?.length ? `${JSON.stringify(c.criterion)} passed, so it can't have findings. Fail it, or drop the findings.`
      : null;
    if (problem) return refuse("invalid_args", problem);
    result.push({ criterion: c.criterion, passed: c.passed, evidence: c.evidence, findings: [...new Set((c.findings as string[] | undefined) ?? [])] });
  }
  return { ok: true, value: result };
}

function recordFinding(store: Store, t: Task, r: Review, s: Submission, criterion: Criterion, description: string): string {
  // A failed attempt at the same fix updates its original finding instead of creating another generation of children.
  const existing = store.db.prepare(`SELECT * FROM findings WHERE (task = ? OR child = ?) AND criterion = ?
    AND (description = ? OR id = ?) ORDER BY child = ? DESC, rowid DESC LIMIT 1`)
    .get(t.id, t.id, criterion.criterion, description, description, t.id) as Finding | undefined;
  if (existing) {
    const child = taskById(store, existing.child)!;
    if (terminal(child)) reopenTask(store, child);
    store.db.prepare("UPDATE findings SET review = ?, evidence = ?, state = 'open' WHERE id = ?").run(r.id, criterion.evidence, existing.id);
    if (child.id !== t.id) {
      if (child.submission && child.baseline && submissionById(store, child.baseline)!.content_key !== s.content_key) {
        // The next fix must be captured against the newly reviewed parent before anyone can submit its review.
        const state = implementors(store, child.id).length ? "in_progress" : "open";
        store.db.prepare("UPDATE tasks SET submission = NULL, state = ? WHERE id = ?").run(state, child.id);
        clearCard(store, "review_needed", child.id);
      }
      store.db.prepare("UPDATE tasks SET baseline = ? WHERE id = ?").run(s.id, child.id);
    }
    if (terminal(child)) for (const agent of implementors(store, t.id)) addImplementor(store, child, agent);
    return existing.id;
  }
  const child = insertTask(store, { title: description, acceptanceCriteria: [criterion.criterion],
    expectedPaths: stringList(t.expected_paths), dependencies: [], requiredReviews: 1 }, null, t.id, s.id, r.reviewer);
  const finding = store.ids();
  store.db.prepare(`INSERT INTO findings (id, task, criterion, description, review, author, evidence, child, state)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open')`).run(finding, t.id, criterion.criterion, description, r.id, r.reviewer, criterion.evidence, child);
  for (const agent of implementors(store, t.id)) {
    addImplementor(store, taskById(store, child)!, agent);
    addNotice(store, agent, "finding", `Corrective task ${child} for ${t.title}: ${description}. Evidence: ${criterion.evidence}`, null, null, child);
  }
  return finding;
}

export function isChecksState(value: unknown): value is ChecksState {
  return object(value) && nonempty(value.tree) && strings(value.otherChangedFiles);
}

export function submitReview(store: Store, actor: ActiveActor, id: string, args: Record<string, unknown>): Result {
  if (!mayReview(actor)) return refuse("forbidden", "Review permission is required.");
  const r = reviewById(store, id);
  if (!r || r.reviewer !== reviewOwner(actor)) return refuse("claim_required", "Claim your own review before submitting.");
  const t = taskById(store, r.task)!;
  const s = t.submission ? submissionById(store, t.submission) : undefined;
  const target = submissionById(store, r.submission)!;
  if (!s) return refuse("not_reviewable", "Wait for a new task submission.");
  if (!independent(store, t.id, s, r.reviewer)) return refuse("not_independent", "This revision requires an independent reviewer.");
  const criteria = judgments(t, args.criteria);
  if (!criteria.ok) return criteria;
  const checks = args.checksState ?? null;
  if (checks !== null && !isChecksState(checks)) {
    return refuse("invalid_args", "The host must supply the checks tree and otherChangedFiles.");
  }
  if (r.state === "submitted") {
    const prior: Judgment[] = JSON.parse(r.criteria!);
    if (JSON.stringify(prior.map(({ findingIds, ...c }) => c)) === JSON.stringify(criteria.value) &&
        r.checks_state === (checks === null ? null : JSON.stringify(checks))) return { ok: true, value: reviewValue(store, r, s) };
  }
  if (r.state !== "claimed" || terminal(t)) return refuse("claim_required", "Claim a new review before recording another judgment.");
  store.workChanged = store.progressed = true;
  const recorded = criteria.value.map(c => ({ ...c, findingIds: (c.findings ?? []).map(text => recordFinding(store, t, r, target, c, text)) }));
  store.db.prepare(`UPDATE reviews SET state = 'submitted', criteria = ?, checks_state = ?,
    submitted_order = (SELECT coalesce(max(submitted_order), 0) + 1 FROM reviews) WHERE id = ?`)
    .run(JSON.stringify(recorded), checks === null ? null : JSON.stringify(checks), r.id);
  deriveCompletion(store, t.id);
  refreshOffers(store);
  return { ok: true, value: reviewValue(store, reviewById(store, r.id)!, s) };
}

/** A No on a dispute dismisses the finding and retires work opened solely for that finding. */
export function dismissFinding(store: Store, finding: Finding): void {
  dismissTask(store, finding.child);
}
