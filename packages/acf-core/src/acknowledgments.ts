import { readDecision, decisionThread } from "./decision-records.ts";
import { unseenMessages } from "./message-records.ts";
import type { Store } from "./store.ts";
import { refuse, type ActiveActor, type JsonValue, type Result } from "./types.ts";
import { chunkById, nonempty, object, reviewById, taskById, taskValue } from "./work-records.ts";

export const checksSharedWork = (op: string) => op === "raise" || op === "claim" || op === "submit";

type Scope = { thread?: string; board?: true; task?: string; decision?: string };

/**
 * Which unseen items must be read before a shared change. A new task needs the whole board, so agents don't
 * propose the same work at once. Other changes need only their own task. Claims need nothing: a claim on taken
 * work becomes a join request, and an arbiter's vote is checked against the dispute. Items outside the scope
 * still arrive by delivery.
 */
export function sharedWorkScope(store: Store, op: string, args: Record<string, unknown>): Scope | undefined {
  if (op === "claim") return;
  const thread = workThread(store, op, args);
  if (op === "raise" && (args.kind === "new_task" || args.kind === "plan")) return { board: true, thread };
  const task = workTask(store, op, args);
  return op === "submit" ? { ...(task && { task }) } : { thread, ...(task && { task }) };
}

type Version = { kind: "task" | "decision"; subject: string; version: number };

export function activityPosition(store: Store): number {
  return Number(store.db.prepare("SELECT coalesce(max(version), 0) AS version FROM activity").get()!.version);
}

export function acknowledge(store: Store, agent: string, versions: Version[]): void {
  const record = store.db.prepare(`INSERT INTO acknowledgments (agent, kind, subject, version) VALUES (?, ?, ?, ?)
    ON CONFLICT(agent, kind, subject) DO UPDATE SET version = max(version, excluded.version)`);
  for (const { kind, subject, version } of versions) record.run(agent, kind, subject, version);
}

export function acknowledgeOwnChanges(store: Store, agent: string, after: number): void {
  const versions = store.db.prepare(`SELECT kind, subject, max(version) AS version FROM activity
    WHERE version > ? AND kind IN ('task', 'decision') GROUP BY kind, subject`).all(after) as Version[];
  acknowledge(store, agent, versions);
}

export function acknowledgeStart(store: Store, agent: string, turn: number): void {
  const rows = store.db.prepare("SELECT versions FROM delivery_items WHERE turn = ? AND mode <> 'steer'").all(turn);
  acknowledge(store, agent, rows.flatMap(row => JSON.parse(row.versions as string) as Version[]));
}

export function unseenVersion(store: Store, agent: string, kind: Version["kind"], subject: string): Version | undefined {
  return store.db.prepare(`SELECT a.kind, a.subject, max(a.version) AS version FROM activity a
    LEFT JOIN acknowledgments r ON r.agent = ? AND r.kind = a.kind AND r.subject = a.subject
    WHERE a.kind = ? AND a.subject = ? AND a.version > coalesce(r.version, 0)
    GROUP BY a.kind, a.subject`).get(agent, kind, subject) as Version | undefined;
}

export function sharedItem(store: Store, { kind, subject }: Version): JsonValue {
  return kind === "task" ? taskValue(store, taskById(store, subject)!) : readDecision(store, subject)!;
}

export function checkAcknowledgments(store: Store, actor: ActiveActor, scope: Scope): Result | undefined {
  if (actor.kind !== "agent") return;
  const agent = actor.id;
  const versions = scope.board ? store.db.prepare(`SELECT a.kind, a.subject, max(a.version) AS version FROM activity a
    LEFT JOIN acknowledgments r ON r.agent = ? AND r.kind = a.kind AND r.subject = a.subject
    WHERE a.kind IN ('task', 'decision') AND a.version > coalesce(r.version, 0)
    GROUP BY a.kind, a.subject ORDER BY version`).all(agent) as Version[] : [];
  for (const [kind, subject] of [["task", scope.task], ["decision", scope.decision]] as const) {
    const current = subject && !scope.board ? unseenVersion(store, agent, kind, subject) : undefined;
    if (current) versions.push(current);
  }
  if (scope.thread && !scope.board) {
    const row = scope.thread === "general" ? store.db.prepare("SELECT decision AS id FROM goal").get() :
      store.db.prepare("SELECT id FROM decisions WHERE thread = ? UNION SELECT decision FROM disputes WHERE thread = ?")
        .get(scope.thread, scope.thread);
    if (typeof row?.id === "string") {
      const current = unseenVersion(store, agent, "decision", row.id);
      if (current) versions.push(current);
    }
  }
  const justRefused = store.db.prepare("SELECT 1 FROM refused_writers WHERE agent = ?").get(agent);
  const messages = scope.thread && (!justRefused || versions.length) ? unseenMessages(store, actor, scope.thread) : [];
  if (!versions.length && !messages.length) return;
  acknowledge(store, agent, versions);
  const mark = store.db.prepare("UPDATE inbox SET acknowledged = 1 WHERE agent = ? AND thread = ? AND number = ?");
  for (const message of messages) mark.run(agent, message.thread, message.number);
  store.db.prepare("INSERT OR IGNORE INTO refused_writers VALUES (?)").run(agent);
  return {
    ...refuse("unread_items", "Review the items below before changing shared work. They are now marked read, so retry the call if it still applies."),
    items: [...versions.map(v => ({ kind: v.kind, item: sharedItem(store, v) })), ...messages.map(item => ({ kind: "message", item }))],
  };
}

export function workThread(store: Store, op: string, args: Record<string, unknown>): string {
  const body = op === "raise" && object(args.body) ? args.body : {};
  if (op === "raise" && args.kind === "switch_mode" && body.scope === "thread" && nonempty(body.thread)) return body.thread;
  const kind = op === "raise" ? body.kind : args.kind;
  const id = op === "raise" ? body.task ?? (args.kind === "assign" ? body.id : undefined) : args.id;
  if (kind === "dispute" && nonempty(id)) return decisionThread(store, id) ?? "general";
  const task = workTask(store, op, args);
  return task ? taskById(store, task)?.thread ?? "general" : "general";
}

/** The task a shared change acts on, if any. */
function workTask(store: Store, op: string, args: Record<string, unknown>): string | undefined {
  const body = op === "raise" && object(args.body) ? args.body : {};
  const id = op === "raise" ? body.task ?? (args.kind === "assign" ? body.id : undefined) : args.id;
  const kind = op === "raise" ? body.kind : args.kind;
  if (kind === "dispute") return;
  const task = nonempty(id) ? kind === "chunk" ? chunkById(store, id)?.task :
    kind === "review" ? reviewById(store, id)?.task ?? id : id :
    nonempty(body.finding) ? store.db.prepare("SELECT task FROM findings WHERE id = ?").get(body.finding)?.task : undefined;
  return nonempty(task) && taskById(store, task) ? task : undefined;
}
