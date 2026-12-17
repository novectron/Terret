import type { DecisionKind } from "@terret/acf-agent";
import { chunkSpecs, insertChunks } from "./chunks.ts";
import { assignment, canImplement, refreshParticipantWork } from "./claims.ts";
import { hasPermission, roleChange, roster } from "./participants.ts";
import { deriveCompletion, dismissTask } from "./review-state.ts";
import { dismissFinding } from "./reviews.ts";
import type { Store } from "./store.ts";
import { addImplementor, insertPlan, refreshOffers, taskSpec, planTasks } from "./tasks.ts";
import { refuse, type ActiveActor, type JsonValue, type Result } from "./types.ts";
import { implementors, invalid, missing, nonempty, object, stringList, strings, taskById, terminal, type Finding, type Task } from "./work-records.ts";

type WorkDecision = { immediate: boolean; apply: (decision: string) => void; electorate?: string[]; finding?: Finding };
function changeTask(store: Store, t: Task, body: Record<string, unknown>, immediate: boolean): Result<WorkDecision> {
  const fields = ["title", "acceptanceCriteria", "expectedPaths", "dependencies", "requiredReviews"];
  if (!fields.some(key => Object.hasOwn(body, key)) || Object.keys(body).some(key => !["task", "subjects", "agent", ...fields].includes(key))) {
    return invalid("Supply the task id and the task fields to change.");
  }
  if (t.required_reviews === null && Object.hasOwn(body, "requiredReviews")) return invalid("The Final answer's reviewers follow the team roster.");
  const deps = store.db.prepare("SELECT prerequisite FROM task_dependencies WHERE task = ?").all(t.id).map(d => d.prerequisite as string);
  const change = taskSpec({ title: t.title, acceptanceCriteria: stringList(t.criteria), expectedPaths: stringList(t.expected_paths),
    dependencies: deps, requiredReviews: t.required_reviews ?? 1, ...body });
  if (!change.ok) return change;
  const spec = change.value;
  for (const dep of spec.dependencies) {
    if (!taskById(store, dep) || store.db.prepare(`WITH RECURSIVE deps(id) AS (VALUES (?) UNION
      SELECT d.prerequisite FROM task_dependencies d JOIN deps ON deps.id = d.task) SELECT 1 FROM deps WHERE id = ?`).get(dep, t.id)) {
      return invalid("Dependencies must exist and cannot form a cycle.");
    }
  }
  return { ok: true, value: { immediate, apply() {
    store.db.prepare("UPDATE tasks SET title = ?, criteria = ?, expected_paths = ?, required_reviews = ? WHERE id = ?")
      .run(spec.title, JSON.stringify(spec.acceptanceCriteria), JSON.stringify(spec.expectedPaths),
        t.required_reviews === null ? null : spec.requiredReviews, t.id);
    for (const old of deps) if (!spec.dependencies.includes(old)) store.db.prepare("DELETE FROM task_dependencies WHERE task = ? AND prerequisite = ?").run(t.id, old);
    for (const dep of spec.dependencies) store.db.prepare("INSERT OR IGNORE INTO task_dependencies (task, prerequisite) VALUES (?, ?)").run(t.id, dep);
    deriveCompletion(store, t.id);
    refreshOffers(store);
  } } };
}

/** Resolve authority and revalidate work against its current state before applying a ruling. */
export function workDecision(store: Store, actor: ActiveActor, kind: DecisionKind, proposal: JsonValue): Result<WorkDecision> | undefined {
  if (!["plan", "new_task", "dismiss_task", "join", "chunks", "change_task", "assign", "dispute", "role"].includes(kind)) return;
  if (!object(proposal)) return invalid("Supply the work decision body as an object.");
  const supervisor = actor.kind === "user" || (actor.kind === "agent" && hasPermission(actor.role, "supervise"));
  if ((kind === "new_task" || kind === "change_task") && proposal.subjects !== undefined && !strings(proposal.subjects)) {
    return invalid("Supply subjects as a list of participant ids.");
  }
  if (kind === "role") {
    const change = roleChange(store, actor, proposal.agent, proposal.role);
    if (!change.ok) return change;
    return { ok: true, value: { immediate: change.value.allowed, apply() {
      change.value.apply();
      refreshParticipantWork(store, change.value.participant.id);
    } } };
  }
  if (kind === "plan" || kind === "new_task") {
    const mayCreate = supervisor || (actor.kind === "agent" && hasPermission(actor.role, "implement"));
    if (kind === "new_task" && !mayCreate) return refuse("forbidden", "Implement or supervise permission is required to create a task.");
    if (kind === "plan" && proposal.vote !== undefined && typeof proposal.vote !== "boolean") return invalid("Set the optional plan vote to true or false.");
    const list = kind === "plan" ? proposal.tasks : [proposal];
    const tasks = planTasks(store, list);
    if (!tasks.ok) return tasks;
    return { ok: true, value: { immediate: kind === "new_task", apply: id => insertPlan(store, id, tasks.value),
      ...(kind === "plan" && proposal.vote === true && { electorate: roster(store).map(p => p.id) }) } };
  }
  if (kind === "assign") {
    const assign = assignment(store, proposal);
    return assign.ok ? { ok: true, value: { immediate: supervisor, apply: assign.value } } : assign;
  }
  if (kind === "dispute") {
    if (!nonempty(proposal.finding)) return invalid("Supply the finding id.");
    const finding = store.db.prepare("SELECT * FROM findings WHERE id = ?").get(proposal.finding) as Finding | undefined;
    if (!finding) return missing("finding");
    if (finding.state !== "open") return refuse("finding_closed", "This finding has already been resolved.");
    // decisions.rule calls this effect only for a No; a Yes upholds the finding.
    return { ok: true, value: { immediate: false, finding, apply: () => dismissFinding(store, finding) } };
  }
  if (!nonempty(proposal.task)) return invalid("Supply the task id.");
  const t = taskById(store, proposal.task);
  if (!t) return missing("task");
  if (kind === "dismiss_task") {
    if (!nonempty(proposal.reason)) return invalid("Give a reason for dismissing the task.");
    if (t.state === "dismissed") return refuse("task_closed", "This task is already dismissed.");
    const creator = store.db.prepare("SELECT raiser_agent FROM decisions WHERE id = ?").get(t.decision)?.raiser_agent;
    return { ok: true, value: {
      immediate: supervisor || (actor.kind === "agent" && actor.id === creator && t.started_at === null &&
        !store.db.prepare("SELECT 1 FROM task_implementors WHERE task = ?").get(t.id)),
      apply: () => dismissTask(store, t.id),
    } };
  }
  if (terminal(t)) return refuse("task_closed", "Reopen the task before changing its work.");
  const members = implementors(store, t.id);
  const implementsTask = actor.kind === "agent" && members.includes(actor.id);
  if (kind === "join") {
    if (actor.kind !== "agent") return refuse("forbidden", "An agent raises its own join. The user can assign directly.");
    const denied = canImplement(store, t, actor.id);
    if (denied) return denied;
    if (implementsTask) return refuse("already_claimed", "You already implement this task.");
    return { ok: true, value: { immediate: false, electorate: members, apply() { addImplementor(store, t, actor.id); refreshOffers(store); } } };
  }
  if (kind === "change_task") {
    return changeTask(store, t, proposal, actor.kind === "user" || (implementsTask && proposal.acceptanceCriteria === undefined));
  }
  if (!implementsTask) return refuse("forbidden", "Only an implementor of this task can split it into chunks.");
  if (t.submission) return refuse("already_submitted", "Split the task before submitting it for review.");
  const chunks = chunkSpecs(proposal.chunks);
  return chunks.ok ? { ok: true, value: { immediate: true, apply: id => insertChunks(store, t.id, id, chunks.value) } } : chunks;
}
