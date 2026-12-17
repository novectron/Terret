import { claimDispute } from "./disputes.ts";
import { findParticipant, hasPermission } from "./participants.ts";
import { reviewShortage } from "./review-coverage.ts";
import { claimReview, reviewOwner } from "./reviews.ts";
import { addNotice, type Store } from "./store.ts";
import { addImplementor, checkStart, recordClaimBaseline, refreshOffers } from "./tasks.ts";
import { cancelTimer } from "./timers.ts";
import { refuse, type ActiveActor, type Operation, type Result } from "./types.ts";
import { independent, chunkById, clearCard, implementors, invalid, missing, nonempty, reviewById, showCard, submissionById, taskById, terminal, type Task, type WorkKind, workspaceRoot } from "./work-records.ts";

export function canImplement(store: Store, t: Task, agent: string) {
  const member = findParticipant(store, agent);
  if (!member || member.removed || !hasPermission(member.role, "implement")) return refuse("forbidden", "An active agent with implement permission is required.");
  const blocked = checkStart(store, t);
  if (blocked) return blocked;
  const family = workspaceRoot(store, t).id;
  const held = store.db.prepare("SELECT t.* FROM task_implementors i JOIN tasks t ON t.id = i.task WHERE i.agent = ? AND i.active").all(agent) as Task[];
  if (held.some(other => workspaceRoot(store, other).id !== family)) return refuse("task_limit", "Release your current task family before implementing another.");
}

function releaseImplementation(store: Store, t: Task, agent: string): void {
  // A withdrawn notice can never establish the next claimant's baseline.
  store.db.prepare(`UPDATE tasks SET base_assignment = NULL WHERE id = ? AND base_commit IS NULL
    AND base_assignment IN (SELECT id FROM inbox WHERE agent = ? AND kind = 'assignment')`).run(t.id, agent);
  store.db.prepare("UPDATE task_implementors SET active = 0 WHERE task = ? AND agent = ? AND active").run(t.id, agent);
  store.db.prepare("UPDATE chunks SET owner = NULL WHERE task = ? AND owner = ? AND submission IS NULL").run(t.id, agent);
  if (t.state === "in_progress" && !implementors(store, t.id).length) store.db.prepare("UPDATE tasks SET state = 'open' WHERE id = ?").run(t.id);
}
export function refreshReviewShortages(store: Store, offerTo?: string): void {
  const pending = store.db.prepare("SELECT * FROM tasks WHERE state = 'in_review'").all() as Task[];
  for (const task of pending) reviewShortage(store, task, submissionById(store, task.submission!)!, offerTo);
}

export function refreshParticipantWork(store: Store, agent: string): void {
  const p = findParticipant(store, agent)!;
  if (p.removed || !hasPermission(p.role, "implement")) {
    const tasks = store.db.prepare("SELECT t.* FROM tasks t JOIN task_implementors i ON i.task = t.id WHERE i.agent = ? AND i.active").all(agent) as Task[];
    for (const t of tasks) releaseImplementation(store, t, agent);
  }
  if (p.removed || !hasPermission(p.role, "review")) {
    store.db.prepare("UPDATE reviews SET state = 'released' WHERE reviewer = ? AND state = 'claimed'").run(agent);
  }
  refreshOffers(store);
  refreshReviewShortages(store, agent);
}

export function claim(store: Store, actor: ActiveActor, args: Record<string, unknown>, raise: Operation): Result {
  const { kind, id } = args;
  if (!nonempty(id)) return invalid("Supply the id of the work to claim.");
  if (kind === "dispute") return claimDispute(store, actor, id);
  if (kind === "review") return claimReview(store, actor, id);
  if (actor.kind !== "agent") return refuse("forbidden", "Only an implementing agent can claim work.");
  if (kind !== "task" && kind !== "chunk") return invalid("Choose task, chunk, review or dispute.");
  const chunk = kind === "chunk" ? chunkById(store, id) : undefined;
  if (kind === "chunk" && !chunk) return missing("chunk");
  const t = taskById(store, chunk?.task ?? id);
  if (!t) return missing("task");
  const denied = canImplement(store, t, actor.id);
  if (denied) return denied;
  const members = implementors(store, t.id);
  if (chunk) {
    if (!members.includes(actor.id)) return refuse("claim_required", "Claim the parent task before claiming a chunk.");
    if (chunk.submission) return refuse("chunk_submitted", "The chunk already has a submission.");
    if (chunk.owner && chunk.owner !== actor.id) return refuse("occupied", "Another implementor holds this chunk.");
    if (!chunk.owner) {
      store.db.prepare("UPDATE chunks SET owner = ?, claimed_at = ? WHERE id = ?").run(actor.id, store.clock(), id);
      store.workChanged = store.progressed = true;
    }
  } else if (!members.includes(actor.id)) {
    if (members.length) return raise(store, actor, { kind: "join", body: { task: id } });
    addImplementor(store, t, actor.id, typeof args.turnId === "string" ? args.turnId : null);
    recordClaimBaseline(store, t, args.baseline);
    refreshOffers(store);
  }
  return { ok: true, value: { kind, id, task: t.id, agent: actor.id } };
}

export const release: Operation = (store, actor, { kind, id }) => {
  if (!nonempty(id)) return invalid("Supply the id of the claim to release.");
  if (kind === "review") {
    const r = reviewById(store, id);
    if (!r) return missing("review");
    if (actor.kind === "host" || r.reviewer !== reviewOwner(actor)) return refuse("forbidden", "Release only your own review.");
    store.db.prepare("UPDATE reviews SET state = 'released' WHERE id = ? AND state = 'claimed'").run(r.id);
    const t = taskById(store, r.task)!;
    if (t.state === "in_review") reviewShortage(store, t, submissionById(store, t.submission!)!, true);
  } else {
    if (actor.kind !== "agent") return refuse("forbidden", "Use assign with the expected owner to release another agent's work.");
    if (kind === "task") {
      const t = taskById(store, id);
      if (!t) return missing("task");
      releaseImplementation(store, t, actor.id);
    } else if (kind === "chunk") {
      const chunk = chunkById(store, id);
      if (!chunk) return missing("chunk");
      if (chunk.owner && chunk.owner !== actor.id) return refuse("forbidden", "Only the chunk owner can release it.");
      store.db.prepare("UPDATE chunks SET owner = NULL WHERE id = ? AND submission IS NULL AND owner IS NOT NULL").run(id);
    } else return invalid("Choose task, chunk or review.");
  }
  store.workChanged = true;
  refreshOffers(store);
  return { ok: true, value: { kind, id } };
};

/** The expected owner is checked again when a pending assignment is ruled, before any claim changes. */
export function assignment(store: Store, body: Record<string, unknown>): Result<() => void> {
  const { kind, id, agent, expectedOwner } = body;
  if ((kind !== "task" && kind !== "chunk" && kind !== "review") || !nonempty(id) ||
      (agent !== null && !nonempty(agent)) || (expectedOwner !== null && !nonempty(expectedOwner))) {
    return invalid("Assign with kind, id, agent (or null to release), and expectedOwner (null for unclaimed).");
  }
  const chunk = kind === "chunk" ? chunkById(store, id) : undefined;
  const review = kind === "review" ? reviewById(store, id) : undefined;
  if (kind === "chunk" && !chunk) return missing("chunk");
  if (kind === "review" && !review) return missing("review");
  const t = taskById(store, chunk?.task ?? review?.task ?? id);
  if (!t) return missing("task");
  if (terminal(t) || chunk?.submission || (review && review.state !== "claimed")) return refuse("work_closed", "Choose an open claim.");
  const owners = chunk ? (chunk.owner ? [chunk.owner] : []) : review ? [review.reviewer] : implementors(store, t.id);
  if (expectedOwner === null ? owners.length > 0 : !owners.includes(expectedOwner)) {
    return refuse("owner_changed", "The expected owner no longer holds this claim. Refresh the assignment.");
  }
  if (agent !== null) {
    if (review) {
      const p = findParticipant(store, agent);
      if (!p || p.removed || !hasPermission(p.role, "review") || !t.submission ||
          !independent(store, t.id, submissionById(store, t.submission)!, agent)) return refuse("not_independent", "Choose an eligible independent reviewer.");
      if (expectedOwner !== agent && store.db.prepare("SELECT 1 FROM reviews WHERE task = ? AND reviewer = ? AND state = 'claimed'").get(t.id, agent)) {
        return refuse("occupied", "This reviewer already holds a review of this task.");
      }
    } else {
      const denied = canImplement(store, t, agent);
      if (denied) return denied;
    }
  }
  return { ok: true, value: () => {
    const newImplementor = !review && agent !== null && !implementors(store, t.id).includes(agent);
    if (review) {
      if (agent === null) store.db.prepare("UPDATE reviews SET state = 'released' WHERE id = ?").run(id);
      else store.db.prepare("UPDATE reviews SET reviewer = ? WHERE id = ?").run(agent, id);
    } else {
      if (!chunk && expectedOwner && expectedOwner !== agent) releaseImplementation(store, t, expectedOwner);
      if (agent !== null) addImplementor(store, t, agent, null, true);
      if (chunk && agent !== expectedOwner) store.db.prepare("UPDATE chunks SET owner = ?, claimed_at = ? WHERE id = ?").run(agent, store.clock(), id);
    }
    if (agent !== null && expectedOwner !== agent) {
      const notice = addNotice(store, agent, "assignment", `${kind} ${id} was assigned to you.`, null, null, review ? null : t.id);
      if (newImplementor) {
        store.db.prepare("UPDATE task_implementors SET assignment_notice = ? WHERE task = ? AND agent = ?").run(notice, t.id, agent);
        if (!t.baseline) store.db.prepare("UPDATE tasks SET base_assignment = ? WHERE id = ? AND base_commit IS NULL AND base_assignment IS NULL").run(notice, t.id);
      }
    }
    refreshOffers(store);
  } };
}

type Claim = { kind: WorkKind; id: string; task: string; agent: string };
const timer = "claim.stuck";
function stuckClaims(store: Store): Claim[] {
  return store.db.prepare(`SELECT c.* FROM open_claims c JOIN presence p ON p.agent = c.agent
    WHERE p.state IN ('blocked','offline')`).all() as Claim[];
}
const subject = (c: Claim) => JSON.stringify([c.kind, c.id, c.agent]);
/** Retain the remaining grace across repeated presence reports and process restarts. */
export function refreshClaimTimers(store: Store): void {
  const stuck = new Set(stuckClaims(store).map(subject));
  for (const key of stuck) {
    store.db.prepare(`INSERT OR IGNORE INTO timers SELECT ?, ?, ? WHERE NOT EXISTS
      (SELECT 1 FROM work_cards WHERE kind = 'stuck_claim' AND subject = ?)`).run(timer, key, 600_000, key);
  }
  for (const row of store.db.prepare("SELECT subject FROM timers WHERE kind = ? UNION SELECT subject FROM work_cards WHERE kind = 'stuck_claim'").all(timer)) {
    const key = row.subject as string;
    if (!stuck.has(key)) { cancelTimer(store, timer, key); clearCard(store, "stuck_claim", key); }
  }
}
export function stuckClaimDue(store: Store, key: string): void {
  const c = stuckClaims(store).find(c => subject(c) === key);
  if (c) showCard(store, key, { kind: "stuck_claim", taskId: c.task, target: c.kind, id: c.id, agent: c.agent, actions: ["release", "reassign"] });
}
