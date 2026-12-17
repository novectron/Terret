import { roster } from "./participants.ts";
import { reviewShortage } from "./review-coverage.ts";
import { addNotice, type Store } from "./store.ts";
import { workspaceRequest } from "./task-workspaces.ts";
import { numberedThread } from "./threads.ts";
import { refuse, type Result } from "./types.ts";
import { workspaceRoot, clearCard, implementors, invalid, nonempty, object, prerequisitesPassed, showCard, strings, submissionById, taskById, type Task } from "./work-records.ts";

export type TaskSpec = { title: string; acceptanceCriteria: string[]; expectedPaths: string[]; dependencies: string[]; requiredReviews: number };
export function taskSpec(value: unknown): Result<TaskSpec> {
  if (!object(value)) return invalid("Supply a task title and acceptanceCriteria.");
  const { title, acceptanceCriteria, expectedPaths = [], dependencies = [], requiredReviews = 1 } = value;
  if (!nonempty(title) || !strings(acceptanceCriteria) || !acceptanceCriteria.length ||
      new Set(acceptanceCriteria).size !== acceptanceCriteria.length || !strings(expectedPaths) || !strings(dependencies) ||
      typeof requiredReviews !== "number" || !Number.isSafeInteger(requiredReviews) || requiredReviews < 1) {
    return invalid("Supply a title, distinct acceptanceCriteria, optional expectedPaths and dependencies, and a positive requiredReviews.");
  }
  return { ok: true, value: { title, acceptanceCriteria, expectedPaths: [...new Set(expectedPaths)], dependencies: [...new Set(dependencies)], requiredReviews } };
}

/** Validate the entire plan before creating anything. Local keys can reference a later prerequisite. */
export function planTasks(store: Store, entries: unknown): Result<{ key: string | null; spec: TaskSpec }[]> {
  if (!Array.isArray(entries) || !entries.length) return invalid("Supply tasks as a nonempty list of task definitions.");
  const tasks: { key: string | null; spec: TaskSpec }[] = [];
  const local = new Map<string, TaskSpec>();
  for (const entry of entries) {
    const spec = taskSpec(entry);
    if (!spec.ok) return spec;
    const key = entry.key;
    if (key !== undefined && (!nonempty(key) || local.has(key) || taskById(store, key))) return invalid("Give each local plan key a distinct name.");
    if (key !== undefined) local.set(key, spec.value);
    tasks.push({ key: key ?? null, spec: spec.value });
  }
  const checked = new Set<string>(), visiting = new Set<string>();
  function validDependency(id: string): boolean {
    if (checked.has(id)) return true;
    const spec = local.get(id);
    if (!spec) return !!taskById(store, id);
    if (visiting.has(id)) return false;
    visiting.add(id);
    if (!spec.dependencies.every(validDependency)) return false;
    visiting.delete(id);
    checked.add(id);
    return true;
  }
  if (!tasks.every(({ spec }) => spec.dependencies.every(validDependency))) return invalid("Dependencies must exist and cannot form a cycle.");
  return { ok: true, value: tasks };
}

export function insertTask(store: Store, spec: Omit<TaskSpec, "requiredReviews"> & { requiredReviews: number | null }, decision: string | null, parent: string | null = null,
  baseline: string | null = null, reviewer: string | null = null): string {
  const id = store.ids();
  store.db.prepare(`INSERT INTO tasks (id, title, criteria, expected_paths, required_reviews, decision, parent, baseline, default_reviewer)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, spec.title, JSON.stringify(spec.acceptanceCriteria), JSON.stringify(spec.expectedPaths),
    spec.requiredReviews, decision, parent, baseline, reviewer);
  store.workChanged = true;
  return id;
}

export function insertPlan(store: Store, decision: string, tasks: { key: string | null; spec: TaskSpec }[]): void {
  const ids = tasks.map(({ spec }) => insertTask(store, spec, decision));
  const local = new Map(tasks.map(({ key }, i) => [key, ids[i]!]));
  const dependency = store.db.prepare("INSERT INTO task_dependencies (task, prerequisite) VALUES (?, ?)");
  tasks.forEach(({ spec }, i) => {
    for (const ref of spec.dependencies) dependency.run(ids[i]!, local.get(ref) ?? ref);
  });
  refreshOffers(store);
}

/** A claim can precede its turn's echo. Only a resolved checkpoint makes its baseline final. */
export function recordClaimBaseline(store: Store, task: Task, base: unknown): void {
  if (task.base_commit || task.baseline || task.base_assignment !== null || !object(base) || !nonempty(base.commit) || typeof base.at !== "number") return;
  store.db.prepare("UPDATE tasks SET base_commit = ?, base_at = ? WHERE id = ?").run(base.commit, base.at, task.id);
}

/** A claim remains implementation history even after a release or a role change. */
export function addImplementor(store: Store, task: Task, agent: string, turn: string | null = null, assigned = false): void {
  store.workChanged = store.progressed = true;
  const root = workspaceRoot(store, task);
  const request = workspaceRequest(store, root);
  const base = task.required_reviews === null ? undefined : store.prepareWorkspace?.(request, agent);
  if (!root.started_workspace) store.db.prepare("UPDATE tasks SET started_workspace = ? WHERE id = ?").run(request.workspace, root.id);
  if (base && !root.base_commit) store.db.prepare("UPDATE tasks SET base_commit = ?, base_at = ? WHERE id = ?").run(base.commit, base.at, root.id);
  if (base && !implementors(store, task.id).includes(agent)) {
    store.emit("work.folderAssigned", { taskId: root.id, agent });
    if (!assigned) addNotice(store, agent, "task.folder", `Task ${task.id} is ready for you.`, null, null, task.id);
  }
  store.db.prepare("UPDATE reviews SET state = 'released' WHERE task = ? AND reviewer = ? AND state = 'claimed'").run(task.id, agent);
  const at = store.clock();
  store.db.prepare(`INSERT INTO task_implementors (task, agent, active, claimed_at, claim_turn) VALUES (?, ?, 1, ?, ?)
    ON CONFLICT(task, agent) DO UPDATE SET active = 1, claimed_at = excluded.claimed_at, claim_turn = excluded.claim_turn,
      assignment_notice = NULL WHERE active = 0`).run(task.id, agent, at, turn);
  store.db.prepare("UPDATE tasks SET started_at = ? WHERE id = ? AND started_at IS NULL").run(at, task.id);
  store.db.prepare("UPDATE tasks SET state = 'in_progress' WHERE id = ? AND state = 'open'").run(task.id);
  if (task.submission) reviewShortage(store, task, submissionById(store, task.submission)!);
  const members = implementors(store, task.id);
  const thread = taskById(store, task.id)!.thread;
  if (thread) {
    store.db.prepare("INSERT OR IGNORE INTO thread_members VALUES (?, ?)").run(thread, agent);
  } else if (members.length > 1) {
    const number = Number(store.db.prepare("SELECT rowid FROM tasks WHERE id = ?").get(task.id)!.rowid);
    const name = numberedThread(store, "task", number, members);
    store.db.prepare("UPDATE tasks SET thread = ? WHERE id = ?").run(name, task.id);
  }
}

/** The offer is the inbox obligation itself, so an inferred decline can be rewound like a no-reply. */
export function refreshOffers(store: Store): void {
  const available = roster(store).filter(p => p.permissions.includes("implement") &&
    !store.db.prepare("SELECT 1 FROM open_claims WHERE kind = 'task' AND agent = ?").get(p.id));
  const tasks = store.db.prepare("SELECT id, title, state FROM tasks WHERE state = 'open' OR id IN (SELECT task FROM inbox WHERE kind = 'offer' AND obligation <> 'answered')").all();
  for (const row of tasks) {
    const id = row.id as string;
    const eligible = row.state === "open" && prerequisitesPassed(store, id) ? available : [];
    const offers = store.db.prepare("SELECT id, agent, obligation FROM inbox WHERE task = ? AND kind = 'offer' AND obligation <> 'answered'").all(id) as
      { id: number; agent: string; obligation: string }[];
    for (const offer of offers) {
      if (!eligible.some(p => p.id === offer.agent)) {
        store.db.prepare("UPDATE inbox SET obligation = 'answered', pending = NULL, inferred_turn = NULL WHERE id = ?").run(offer.id);
      }
    }
    for (const agent of eligible) {
      if (offers.some(o => o.agent === agent.id)) continue;
      store.db.prepare("INSERT INTO inbox (agent, kind, task, summary, obligation) VALUES (?, 'offer', ?, ?, 'open')")
        .run(agent.id, id, `Task offer ${id}: ${row.title}.`);
      store.checkDelivery(agent.id, "arrival");
    }
    if (eligible.length && eligible.every(p => offers.some(o => o.agent === p.id && o.obligation === "no_reply"))) {
      showCard(store, id, { kind: "all_declined", taskId: id });
    } else clearCard(store, "all_declined", id);
  }
}

export function declineOffer(store: Store, item: number, turn: number): void {
  store.db.prepare("UPDATE inbox SET obligation = 'no_reply', inferred_turn = ?, pending = NULL WHERE id = ? AND obligation = 'open'").run(turn, item);
  refreshOffers(store);
}

export function reopenTask(store: Store, task: Task): void {
  store.workChanged = store.progressed = true;
  store.db.prepare(`UPDATE tasks SET state = 'open', submission = NULL, acceptance_request = NULL, accepted_revision = NULL,
    base_commit = NULL, base_at = NULL, base_assignment = NULL, started_at = NULL WHERE id = ?`).run(task.id);
  // Previous chunk submissions remain addressable by id. The reopened work can be claimed by different implementors.
  store.db.prepare("UPDATE chunks SET owner = NULL, submission = NULL, dismissed = 0 WHERE task = ?").run(task.id);
  if (task.thread) store.db.prepare("UPDATE threads SET closed = 0 WHERE name = ?").run(task.thread);
  flagDependents(store, task, "reopened");
  clearCard(store, "changed_since_review", task.id);
}

export function flagDependents(store: Store, task: Task, state: "reopened" | "dismissed"): void {
  store.db.prepare("UPDATE task_dependencies SET flagged = 1 WHERE prerequisite = ?").run(task.id);
  for (const row of store.db.prepare("SELECT task FROM task_dependencies WHERE prerequisite = ?").all(task.id)) {
    for (const agent of implementors(store, row.task as string)) {
      addNotice(store, agent, "task.prerequisite", `Prerequisite ${task.id} of ${row.task} was ${state}.`, null, null, row.task as string);
    }
  }
}

export function checkStart(store: Store, task: Task) {
  if (task.state === "complete" || task.state === "dismissed") return refuse("task_closed", "Reopen the task before starting more work.");
  if (task.state === "open" && !prerequisitesPassed(store, task.id)) return refuse("dependencies_pending", "Wait for the task's prerequisites to pass.");
}
