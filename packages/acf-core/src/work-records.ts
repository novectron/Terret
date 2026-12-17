import { roster } from "./participants.ts";
import type { Store } from "./store.ts";
import { refuse, type JsonValue, type Result } from "./types.ts";

export type WorkKind = "task" | "chunk" | "review";
export type WorkSnapshot = {
  revisionId: string; tree: string; files: string[]; undeclared: string[];
  overlaps: { path: string; agent: string; certainty: "certain" | "possible" }[];
  suggestions?: string[]; beforeClaim?: string[]; unknownOverlaps?: { sessionId: string; turnId: string }[];
};
export type ChecksState = { tree: string; otherChangedFiles: string[] };
export type Criterion = { criterion: string; passed: boolean; evidence: string; findings?: string[] };
export type Judgment = Criterion & { findingIds: string[] };
export type Task = {
  id: string; title: string; criteria: string; expected_paths: string; required_reviews: number | null;
  decision: string | null;
  state: "open" | "in_progress" | "in_review" | "complete" | "dismissed";
  parent: string | null; baseline: string | null; default_reviewer: string | null; thread: string | null;
  submission: string | null;
  acceptance_request: string | null; accepted_revision: string | null;
  workspace_override: Workspace | null; started_workspace: Workspace | null; merged_revision: string | null;
  base_commit: string | null; base_at: number | null; base_assignment: number | null; started_at: number | null;
};
export type Chunk = { id: string; task: string; title: string; expected_paths: string; owner: string | null; submission: string | null; claimed_at: number | null; dismissed: number };
export type Submission = {
  id: string; task: string; chunk: string | null; author: string | null; text: string; declared: string; revision_id: string | null;
  tree: string | null; files: string; undeclared: string; overlaps: string; content_key: string; wait_for_agent: number;
  suggestions: string; before_claim: string; unknown_overlaps: string; created_at: number; turn_id: string | null;
};
export type Review = {
  id: string; task: string; submission: string; reviewer: string | null; state: "claimed" | "released" | "submitted";
  criteria: string | null; checks_state: string | null; submitted_order: number | null;
};
export type Finding = {
  id: string; task: string; criterion: string; description: string; review: string; author: string | null;
  evidence: string; child: string; state: "open" | "resolved" | "dismissed";
};
export type WorkCard = { kind: "idle_team"; waitingOn: string } | ({ taskId: string } & (
  | { kind: "all_declined" }
  | { kind: "review_needed"; missing: number; submissionId: string; canWait: boolean }
  | { kind: "stuck_claim"; target: WorkKind; id: string; agent: string; actions: ["release", "reassign"] }
  | { kind: "changed_since_review"; submissionId: string; reviewedTree: string; tree: string; revisionId: string }
));

export const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export const nonempty = (v: unknown): v is string => typeof v === "string" && !!v.trim();
export const strings = (v: unknown): v is string[] => Array.isArray(v) && [...v].every(nonempty);
export const stringList = (json: string): string[] => JSON.parse(json);
export const invalid = (message: string) => refuse("invalid_args", message);
export const missing = (kind: string) => refuse("not_found", `No ${kind} has that id.`);
export const terminal = (task: Task) => task.state === "complete" || task.state === "dismissed";

export function taskById(store: Store, id: string) {
  return store.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Task | undefined;
}
export function chunkById(store: Store, id: string) {
  return store.db.prepare("SELECT * FROM chunks WHERE id = ?").get(id) as Chunk | undefined;
}
export function reviewById(store: Store, id: string) {
  return store.db.prepare("SELECT * FROM reviews WHERE id = ?").get(id) as Review | undefined;
}
export function submissionById(store: Store, id: string) {
  return store.db.prepare("SELECT * FROM submissions WHERE id = ?").get(id) as Submission | undefined;
}
export function implementors(store: Store, task: string): string[] {
  return store.db.prepare(`SELECT i.agent FROM task_implementors i JOIN participants p ON p.id = i.agent
    WHERE i.task = ? AND i.active AND NOT p.removed ORDER BY i.rowid`).all(task).map(r => r.agent as string);
}
export function reviewRequirement(store: Store, task: Task): { count: number; members?: string[] } {
  if (task.required_reviews !== null) return { count: task.required_reviews };
  const implemented = new Set(store.db.prepare("SELECT agent FROM task_implementors WHERE task = ?").all(task.id).map(row => row.agent));
  const members = roster(store).filter(p => !implemented.has(p.id)).map(p => p.id);
  return { count: members.length, members };
}
export function prerequisitesPassed(store: Store, task: string): boolean {
  return !store.db.prepare(`WITH RECURSIVE ancestors(prerequisite, id) AS (
    SELECT prerequisite, prerequisite FROM task_dependencies WHERE task = ? UNION ALL
    SELECT a.prerequisite, t.parent FROM ancestors a JOIN tasks t ON t.id = a.id WHERE t.parent IS NOT NULL
  ) SELECT 1 FROM ancestors a JOIN tasks t ON t.id = a.id
    WHERE (t.id = a.prerequisite AND t.state <> 'complete') OR
      (t.parent IS NULL AND t.started_workspace = 'worktree' AND
        (t.state <> 'complete' OR t.acceptance_request IS NOT NULL AND t.accepted_revision IS NULL))`).get(task);
}
export function submissionValue(s: Submission) {
  return { id: s.id, task: s.task, chunk: s.chunk, author: s.author ?? "user", text: s.text, declared: stringList(s.declared),
    revisionId: s.revision_id, tree: s.tree, files: stringList(s.files), undeclared: stringList(s.undeclared),
    overlaps: JSON.parse(s.overlaps) as WorkSnapshot["overlaps"], suggestions: stringList(s.suggestions),
    beforeClaim: stringList(s.before_claim), createdAt: s.created_at, turnId: s.turn_id,
    unknownOverlaps: JSON.parse(s.unknown_overlaps) as NonNullable<WorkSnapshot["unknownOverlaps"]> };
}
export function reviewValue(store: Store, r: Review, current: Submission | undefined) {
  const submitted = submissionById(store, r.submission)!;
  return { id: r.id, task: r.task, reviewer: r.reviewer, state: r.state, submissionId: r.submission,
    stale: !!current && current.content_key !== submitted.content_key,
    criteria: r.criteria && JSON.parse(r.criteria) as Judgment[],
    effectivePassed: r.criteria === null ? null : effectiveJudgments(store, r).every(c => c.passed),
    checksState: r.checks_state && JSON.parse(r.checks_state) as ChecksState };
}
export function taskValue(store: Store, t: Task) {
  const root = workspaceRoot(store, t);
  const dependencies = store.db.prepare("SELECT prerequisite, flagged FROM task_dependencies WHERE task = ? ORDER BY rowid").all(t.id);
  const revision = t.submission ? submissionById(store, t.submission) : undefined;
  const baseline = t.baseline ? submissionById(store, t.baseline) : undefined;
  const chunks = store.db.prepare("SELECT * FROM chunks WHERE task = ? ORDER BY rowid").all(t.id) as Chunk[];
  const reviews = store.db.prepare("SELECT * FROM reviews WHERE task = ? ORDER BY rowid").all(t.id) as Review[];
  const findings = store.db.prepare("SELECT * FROM findings WHERE task = ? ORDER BY rowid").all(t.id) as Finding[];
  const implementedBy = store.db.prepare("SELECT agent FROM task_implementors WHERE task = ? ORDER BY rowid").all(t.id).map(r => r.agent as string);
  const requirement = reviewRequirement(store, t);
  return { id: t.id, title: t.title, acceptanceCriteria: stringList(t.criteria), expectedPaths: stringList(t.expected_paths),
    workspace: workspaceOf(store, root), workspaceOverride: root.workspace_override, workspaceTaskId: root.id, workspaceLocked: !!root.started_workspace,
    ...(t.acceptance_request && !t.accepted_revision && { awaitingAcceptance: true as const }),
    acceptedRevision: acceptedRevision(root), mergedRevision: root.merged_revision,
    requiredReviews: requirement.count, ...(requirement.members && { deliver: true, requiredReviewers: requirement.members }),
    state: t.state, parent: t.parent, baseline: baseline?.revision_id ?? t.base_commit,
    baselineSubmission: t.baseline, defaultReviewer: t.default_reviewer, thread: t.thread, implementors: implementors(store, t.id), implementedBy,
    dependencies: dependencies.map(d => d.prerequisite as string), flaggedDependencies: dependencies.filter(d => d.flagged).map(d => d.prerequisite as string),
    submission: revision ? submissionValue(revision) : null, reviewCriteria: revision ? latestJudgments(store, t, revision) : [],
    chunks: chunks.map(c => ({ id: c.id, title: c.title, owner: c.owner,
      expectedPaths: stringList(c.expected_paths), submissionId: c.submission, dismissed: !!c.dismissed })), reviews: reviews.map(r => reviewValue(store, r, revision)), findings };
}

export function showCard(store: Store, subject: string, card: WorkCard): void {
  const { changes } = store.db.prepare(`INSERT INTO work_cards (kind, subject, payload, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(kind, subject)
    DO UPDATE SET payload = excluded.payload WHERE payload <> excluded.payload`).run(card.kind, subject, JSON.stringify(card), store.clock());
  if (changes) store.emit("approval.requested", card);
}
export function clearCard(store: Store, kind: WorkCard["kind"], subject: string): void {
  const row = store.db.prepare("DELETE FROM work_cards WHERE kind = ? AND subject = ? RETURNING payload").get(kind, subject);
  if (row) store.emit("work.approvalCleared", JSON.parse(row.payload as string));
}
export function taskResult(store: Store, id: string): Result<JsonValue> {
  const task = taskById(store, id);
  return task ? { ok: true, value: taskValue(store, task) } : missing("task");
}

export type Workspace = "shared" | "worktree";

export function workspaceRoot(store: Store, task: Task): Task {
  while (task.parent) task = taskById(store, task.parent)!;
  return task;
}

export function defaultWorkspace(store: Store): Workspace {
  return store.db.prepare("SELECT default_workspace FROM team_identity").get()!.default_workspace as Workspace;
}

export function workspaceOf(store: Store, root: Task): Workspace {
  return root.started_workspace ?? root.workspace_override ?? defaultWorkspace(store);
}

export function acceptedRevision(task: Task): string | null {
  return task.state === "complete" ? task.accepted_revision : null;
}

/** History belongs to the task. Overlap authorship belongs to this snapshot only. */
export function independent(store: Store, task: string, s: Submission, agent: string | null): boolean {
  if (agent === null) return true;
  if (store.db.prepare("SELECT 1 FROM task_implementors WHERE task = ? AND agent = ?").get(task, agent)) return false;
  return !(JSON.parse(s.overlaps) as WorkSnapshot["overlaps"]).some(o => o.certainty === "certain" && o.agent === agent);
}

/** A passed fix or a dismissed finding satisfies exactly the criterion that raised it. */
export function currentReviews(store: Store, task: Task, s: Submission, members = reviewRequirement(store, task).members): Review[] {
  const reviews = store.db.prepare(`SELECT r.* FROM reviews r JOIN submissions s ON s.id = r.submission
    WHERE r.task = ? AND r.state = 'submitted' AND s.content_key = ? ORDER BY r.submitted_order DESC`).all(task.id, s.content_key) as Review[];
  const seen = new Set<string | null>();
  return reviews.filter(r => {
    if (r.reviewer !== null && members && !members.includes(r.reviewer)) return false;
    if (seen.has(r.reviewer)) return false;
    seen.add(r.reviewer);
    return independent(store, task.id, s, r.reviewer);
  });
}

export function effectiveJudgments(store: Store, review: Review) {
  return (JSON.parse(review.criteria!) as Judgment[]).map(c => ({ criterion: c.criterion,
    passed: c.passed || (c.findingIds.length > 0 && c.findingIds.every(id =>
      store.db.prepare("SELECT 1 FROM findings WHERE id = ? AND state <> 'open'").get(id))) }));
}

export function latestJudgments(store: Store, task: Task, submission: Submission) {
  const review = currentReviews(store, task, submission)[0];
  return review ? effectiveJudgments(store, review) : [];
}
