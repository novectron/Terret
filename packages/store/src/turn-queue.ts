import type { InputOrigin, UserInput } from "@terret/protocol";
import type { DelegationRepo } from "./delegation.ts";
import type { Store } from "./store.ts";

export type TurnQueueRow = {
  id: string;
  sessionId: string;
  origin: InputOrigin;
  scheduled: boolean;
  delegated: boolean;
  stopGeneration: number;
  input: UserInput;
  operation: "send" | "compact";
  compactInstructions?: string | null;
  mode: "queue" | "steer" | "interrupt-and-send";
  sender: string | null;
  clientMessageId: string;
  resumeOf: string | null;
  state: "queued" | "dispatched" | "bound" | "folded" | "done" | "failed";
  turnId: string | null;
  createdAt: number;
  updatedAt: number;
};

const queueColumns = `id, session_id AS sessionId, origin, scheduled, delegated, input, operation, compact_instructions AS compactInstructions, mode, sender,
  client_message_id AS clientMessageId, state, turn_id AS turnId, resume_of AS resumeOf, created_at AS createdAt, updated_at AS updatedAt,
  stop_generation AS stopGeneration`;
type RawQueueItem = Omit<TurnQueueRow, "input" | "scheduled" | "delegated"> & {
  input: string; scheduled: number; delegated: number;
};
const toQueueItem = (r: RawQueueItem): TurnQueueRow => ({ ...r, input: JSON.parse(r.input), scheduled: r.scheduled === 1,
  delegated: r.delegated === 1 });
// Automatic continuations do not belong to the composer.
const privateMessage = "origin = 'private' AND resume_of IS NULL";
const heldSoloMessage = "mode = 'queue' AND NOT limit_deferred";
const restartContinuation = "resume_of IS NOT NULL AND NOT limit_deferred";

function queuedContent(row: Record<string, unknown>) {
  return { input: JSON.parse(String(row.input)) as UserInput,
    ...(row.operation === "compact" && { compact: { instructions: row.compact_instructions as string | null } }) };
}

export class TurnQueueRepo {
  private readonly store: Store;
  private readonly delegation: DelegationRepo;

  constructor(store: Store, delegation: DelegationRepo) {
    this.store = store;
    this.delegation = delegation;
  }

  private get db() { return this.store.db; }

  hasQueuedFabric(sessionId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM turn_queue WHERE session_id = ? AND state = 'queued' AND (origin = 'fabric') LIMIT 1").get(sessionId);
  }

  removeMemberInputs(sessionId: string, limited: boolean, keepSoloMessages: boolean): void {
    if (limited && !keepSoloMessages) this.db.prepare(`UPDATE turn_queue SET limit_deferred = 1, mode = 'queue'
      WHERE session_id = ? AND state = 'queued' AND origin = 'private'`).run(sessionId);
    // A later team must never receive a delivery addressed to the old membership.
    this.db.prepare(`UPDATE fabric_dispatches SET steer_turn = NULL WHERE steer_turn IS NOT NULL
      AND queue_id IN (SELECT id FROM turn_queue WHERE session_id = ?)`).run(sessionId);
    this.db.prepare(`UPDATE turn_queue SET state = 'failed', updated_at = ? WHERE session_id = ? AND state = 'queued'
      AND (origin = 'fabric' OR (NOT limit_deferred AND NOT (? AND ${privateMessage})))`).run(Date.now(), sessionId, Number(keepSoloMessages));
  }

  recoverySessionIds(): string[] {
    return this.db.prepare(`SELECT session_id FROM solo_restart_markers UNION
      SELECT session_id FROM turn_queue WHERE state IN ('queued', 'dispatched')`).all().map(r => String(r.session_id));
  }

  /** A restart prompt spends the original marker. Its own turn must never arm another one. */
  markSoloTurn(sessionId: string, turnId: string, queueId?: string): void {
    this.delegation.startResult(sessionId, turnId);
    // A late start notification can arrive after the lane has already processed the send receipt.
    const receipt = queueId ? "id = ?" : "(turn_id = ? OR (state = 'dispatched' AND turn_id IS NULL))";
    this.db.prepare(`INSERT INTO solo_restart_markers (session_id, turn_id)
      SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM turn_queue WHERE session_id = ? AND ${restartContinuation} AND ${receipt})
      ON CONFLICT(session_id) DO UPDATE SET turn_id = excluded.turn_id`)
      .run(sessionId, turnId, sessionId, queueId ?? turnId);
  }

  clearSoloTurn(sessionId: string, turnId?: string): void {
    this.db.prepare("DELETE FROM solo_restart_markers WHERE session_id = ? AND (? IS NULL OR turn_id = ?)").run(sessionId, turnId ?? null, turnId ?? null);
  }

  interruptedTurns(): { sessionId: string; turnId: string }[] {
    return this.db.prepare("SELECT session_id AS sessionId, turn_id AS turnId FROM solo_restart_markers").all() as { sessionId: string; turnId: string }[];
  }

  interruptedTurn(sessionId: string): string | undefined {
    return this.db.prepare("SELECT turn_id FROM solo_restart_markers WHERE session_id = ?").get(sessionId)?.turn_id as string | undefined;
  }

  discardRestartContinuation(sessionId: string): void {
    this.db.prepare(`UPDATE turn_queue SET state = 'failed' WHERE session_id = ? AND state = 'queued' AND ${restartContinuation}`).run(sessionId);
  }

  insertQueueItem(q: Omit<TurnQueueRow, "resumeOf" | "scheduled" | "delegated" | "stopGeneration"> & {
    limitDeferred?: boolean; resumeOf?: string; scheduled?: boolean; delegated?: boolean;
  }): void {
    this.db.prepare(`INSERT INTO turn_queue (id, session_id, origin, input, operation, compact_instructions, mode, sender, client_message_id, state, turn_id, created_at, updated_at, limit_deferred, resume_of, scheduled, delegated, stop_generation)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT stop_generation FROM sessions WHERE id = ?)) ON CONFLICT(session_id, resume_of) DO NOTHING`)
      .run(q.id, q.sessionId, q.origin, JSON.stringify(q.input), q.operation, q.compactInstructions ?? null, q.mode, q.sender, q.clientMessageId, q.state, q.turnId, q.createdAt, q.updatedAt,
        Number(!!q.limitDeferred), q.resumeOf ?? null, Number(!!q.scheduled), Number(!!q.delegated), q.sessionId);
  }

  hasDeferredInputs(sessionId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM turn_queue WHERE session_id = ? AND limit_deferred AND state = 'queued' LIMIT 1").get(sessionId);
  }

  hasLimitContinuation(sessionId: string, turnId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM turn_queue WHERE session_id = ? AND limit_deferred AND resume_of = ?").get(sessionId, turnId);
  }

  isContinuationTurn(sessionId: string, turnId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM turn_queue WHERE session_id = ? AND limit_deferred AND resume_of IS NOT NULL
      AND (turn_id = ? OR (state = 'dispatched' AND turn_id IS NULL)) LIMIT 1`).get(sessionId, turnId);
  }

  discardContinuations(sessionId: string, turns?: readonly string[]): void {
    this.db.prepare(`UPDATE turn_queue SET state = 'failed' WHERE session_id = ? AND state = 'queued' AND resume_of IS NOT NULL
      AND (? IS NULL OR resume_of IN (SELECT value FROM json_each(?)))`).run(sessionId, turns ? 1 : null, JSON.stringify(turns ?? []));
  }

  retireScheduledContinuations(prompt: TurnQueueRow): boolean {
    const { sessionId, turnId } = prompt;
    // Dispatch started in an idle chat. A later turn with its own input belongs to ordinary recovery.
    const turns = this.db.prepare(`WITH pending(turn_id) AS (
      SELECT turn_id FROM solo_restart_markers WHERE session_id = ?
      UNION SELECT resume_of FROM turn_queue WHERE session_id = ? AND state = 'queued' AND resume_of IS NOT NULL
        AND (resume_of = ? OR rowid > (SELECT rowid FROM turn_queue WHERE id = ?))
    ) SELECT turn_id FROM pending p WHERE p.turn_id = ? OR (
      NOT EXISTS (SELECT 1 FROM turn_queue q WHERE q.session_id = ? AND q.turn_id = p.turn_id)
      AND NOT EXISTS (SELECT 1 FROM items i WHERE i.session_id = ? AND i.turn_id = p.turn_id AND json_extract(i.json, '$.kind') = 'user_message')
    )`).all(sessionId, sessionId, turnId, prompt.id, turnId, sessionId, sessionId).map(row => String(row.turn_id));
    for (const id of turns) this.clearSoloTurn(sessionId, id);
    this.discardContinuations(sessionId, turns);
    return turns.some(id => id !== turnId);
  }

  getQueueItem(id: string): TurnQueueRow | undefined {
    const row = this.db.prepare(`SELECT ${queueColumns} FROM turn_queue WHERE id = ?`).get(id) as RawQueueItem | undefined;
    return row && toQueueItem(row);
  }

  isScheduledTurn(sessionId: string, turnId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM turn_queue WHERE session_id = ? AND turn_id = ? AND scheduled LIMIT 1").get(sessionId, turnId);
  }

  queueItemForMessage(sessionId: string, messageId: string): TurnQueueRow | undefined {
    const row = this.db.prepare(`SELECT ${queueColumns} FROM turn_queue WHERE session_id = ?
      AND (client_message_id = ? OR (mode = 'queue' AND state != 'folded' AND turn_id = ?))
      ORDER BY (client_message_id = ?) DESC LIMIT 1`).get(sessionId, messageId, messageId, messageId) as RawQueueItem | undefined;
    return row && toQueueItem(row);
  }

  referencedChats(sessionId: string): string[] {
    // A fork can copy messages and a rewind can leave receipts. Require both in this session.
    return this.db.prepare(`SELECT DISTINCT json_extract(p.value, '$.chat.id') AS chat
      FROM turn_queue q JOIN items i ON i.session_id = q.session_id AND json_extract(i.json,'$.dispatchId') = q.id
      JOIN json_each(q.input) p
      WHERE q.session_id=? AND q.origin='private' AND NOT q.scheduled AND NOT q.delegated AND q.resume_of IS NULL
        AND q.state IN ('bound','done') AND json_extract(i.json,'$.kind')='user_message'
        AND json_extract(p.value,'$.type')='text' AND json_type(p.value,'$.chat.id')='text'`)
      .all(sessionId).map(row => String(row.chat));
  }

  inputReceipt(sessionId: string, messageId: string): TurnQueueRow | undefined {
    const row = this.db.prepare(`SELECT ${queueColumns} FROM turn_queue WHERE session_id = ? AND client_message_id = ?`)
      .get(sessionId, messageId) as RawQueueItem | undefined;
    return row && toQueueItem(row);
  }

  activeQueueItemForTurn(sessionId: string, turnId: string): TurnQueueRow | undefined {
    const row = this.db.prepare(`SELECT ${queueColumns} FROM turn_queue WHERE session_id = ? AND turn_id = ?
      AND state IN ('bound', 'dispatched') ORDER BY (state = 'bound') DESC LIMIT 1`).get(sessionId, turnId) as RawQueueItem | undefined;
    return row && toQueueItem(row);
  }

  queuedItems(sessionId: string): TurnQueueRow[] {
    // rowid breaks ties between enqueues in the same millisecond.
    const rows = this.db.prepare(`SELECT ${queueColumns} FROM turn_queue WHERE session_id = ? AND state = 'queued'
      ORDER BY created_at, rowid`).all(sessionId) as RawQueueItem[];
    return rows.map(toQueueItem);
  }

  queuedMessages(sessionId: string, team: boolean, recoveryHeld: boolean | "sign-in" = false) {
    const held = recoveryHeld === "sign-in" ? "mode = 'queue'" : heldSoloMessage;
    const rows = this.db.prepare(`SELECT id, input, operation, compact_instructions, (? AND ${held}) AS held FROM turn_queue
      WHERE session_id = ? AND state = 'queued' AND ${privateMessage}
      ORDER BY (NOT ? AND mode = 'steer') DESC, created_at, rowid`).all(Number(!team && !!recoveryHeld), sessionId, Number(team));
    return rows.map(row => ({ id: String(row.id), ...queuedContent(row), held: !!row.held }));
  }

  takeQueuedMessage(sessionId: string, id: string) {
    const row = this.db.prepare(`DELETE FROM turn_queue WHERE session_id = ? AND id = ? AND state = 'queued'
      AND ${privateMessage} RETURNING input, operation, compact_instructions`).get(sessionId, id);
    return row && queuedContent(row);
  }

  wasMessageSent(sessionId: string, id: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM turn_queue WHERE session_id = ? AND id = ? AND ${privateMessage}
      AND (state IN ('dispatched', 'bound', 'folded', 'done') OR (state = 'failed' AND turn_id IS NOT NULL))`).get(sessionId, id);
  }

  promoteQueuedMessage(sessionId: string, id: string): boolean {
    return !!this.db.prepare(`UPDATE turn_queue SET mode = 'steer', updated_at = ? WHERE session_id = ? AND id = ?
      AND state = 'queued' AND ${privateMessage}`).run(Date.now(), sessionId, id).changes;
  }

  hasHeldSoloMessages(sessionId: string, includeDeferred = false): boolean {
    const held = includeDeferred ? "mode = 'queue'" : heldSoloMessage;
    return !!this.db.prepare(`SELECT 1 FROM turn_queue WHERE session_id = ? AND state = 'queued'
      AND ${held} AND ${privateMessage} LIMIT 1`).get(sessionId);
  }

  /** Send now targeted the old process. Restart recovery releases its backlog in enqueue order. */
  resetSoloPromotions(sessionId: string, includeDeferred = false): void {
    this.db.prepare(`UPDATE turn_queue SET mode = 'queue' WHERE session_id = ? AND state = 'queued' AND mode != 'queue'
      AND NOT (delegated AND mode = 'interrupt-and-send') AND (? OR NOT limit_deferred) AND ${privateMessage}`).run(sessionId, Number(includeDeferred));
  }

  interruptSoloQueue(sessionId: string, recoveryHeld: boolean): boolean {
    return !!this.db.prepare(`DELETE FROM turn_queue WHERE session_id = ? AND state = 'queued' AND NOT limit_deferred
      AND (NOT ? OR mode = 'steer') AND ${privateMessage}`).run(sessionId, Number(recoveryHeld)).changes;
  }

  deferSoloQueue(sessionId: string, recoveryHeld: boolean): boolean {
    return !!this.db.prepare(`UPDATE turn_queue SET limit_deferred = 1, mode = 'queue' WHERE session_id = ? AND state = 'queued'
      AND NOT limit_deferred AND (NOT ? OR mode = 'steer') AND ${privateMessage}`).run(sessionId, Number(recoveryHeld)).changes;
  }

  /** Leave potentially large attachments on disk until a dispatch wins. */
  candidates(sessionId: string) {
    return this.db.prepare(`SELECT id, origin, operation, mode, delegated, limit_deferred AS deferred, resume_of AS resumeOf
      FROM turn_queue WHERE session_id = ? AND state = 'queued' ORDER BY created_at, rowid`).all(sessionId) as
      (Pick<TurnQueueRow, "id" | "origin" | "operation" | "mode" | "resumeOf"> & { delegated: number; deferred: number })[];
  }

  supersedeReminders(sessionId: string, id: string, now: number) {
    this.db.prepare(`UPDATE turn_queue SET state = 'failed', updated_at = ?
      WHERE session_id = ? AND id <> ? AND limit_deferred AND resume_of IS NOT NULL AND state = 'queued'`).run(now, sessionId, id);
  }

  updateQueueItem(id: string, patch: Partial<Pick<TurnQueueRow, "state" | "turnId" | "mode" | "clientMessageId">>): void {
    const sets = ["updated_at = ?"];
    const values: (string | number | null)[] = [Date.now()];
    for (const [column, value] of [["state", patch.state], ["turn_id", patch.turnId], ["mode", patch.mode], ["client_message_id", patch.clientMessageId]] as const) {
      if (value !== undefined) {
        sets.push(`${column} = ?`);
        values.push(value);
      }
    }
    this.db.prepare(`UPDATE turn_queue SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
  }

  failDispatchedItems(sessionId: string): void {
    this.db.prepare("UPDATE turn_queue SET state = 'failed', updated_at = ? WHERE session_id = ? AND state IN ('dispatched', 'bound')").run(Date.now(), sessionId);
  }

  failUnboundCompaction(sessionId: string): void {
    this.db.prepare("UPDATE turn_queue SET state = 'failed', updated_at = ? WHERE session_id = ? AND operation = 'compact' AND state = 'dispatched'").run(Date.now(), sessionId);
  }

  recoverQueue(unreadable: ReadonlySet<string>): string[] {
    this.recoverDispatched([...unreadable]);
    return this.db.prepare("SELECT DISTINCT session_id FROM turn_queue WHERE state = 'queued'").all().map(r => String(r.session_id));
  }

  recoverDispatched(unreadable: string[], sessionId?: string) {
    // A crash can lose a native start receipt. Never repeat a continuation that may already have reached the agent.
    // An in-flight team correction may already have reached its recipient.
    this.db.prepare(`UPDATE turn_queue SET state = CASE
      WHEN origin = 'fabric' AND mode = 'steer' AND id IN (SELECT queue_id FROM fabric_dispatches WHERE steer_turn IS NOT NULL) THEN 'failed'
      WHEN resume_of IS NULL AND NOT scheduled AND NOT delegated THEN 'queued' ELSE 'failed' END,
      turn_id = NULL, updated_at = ? WHERE (state = 'dispatched' OR (delegated AND state = 'bound'))
      AND (? IS NULL OR session_id = ?) AND session_id NOT IN (SELECT value FROM json_each(?))`)
      .run(Date.now(), sessionId ?? null, sessionId ?? null, JSON.stringify(unreadable));
  }

  hasTurnDispatch(sessionId: string, turnId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM turn_queue WHERE session_id = ? AND turn_id = ? AND operation = 'send'
      AND mode = 'queue' AND state IN ('bound', 'done', 'failed') LIMIT 1`).get(sessionId, turnId);
  }
}
