import type { DelegateTask } from "@terret/protocol";
import type { Store } from "./store.ts";

type State = "reserved" | "ready" | "failed" | "stopped" | "deleted";
export type Delegation = { id: string; parentId: string; requestId: string; spec: DelegateTask; parentTurn: string; state: State; detail: string | null };
type Raw = Omit<Delegation, "spec"> & { spec: string };
const columns = "id, parent_id AS parentId, request_id AS requestId, spec, parent_turn AS parentTurn, state, detail";
const parse = (r: Raw): Delegation => ({ ...r, spec: JSON.parse(r.spec) });
type Receipt = { taskId: string; payload: string; deliveryId: string };

export class DelegationRepo {
  private readonly db: Store["db"];
  constructor(db: Store["db"]) { this.db = db; }

  get(id: string) {
    const row = this.db.prepare(`SELECT ${columns} FROM delegations WHERE id = ? AND state != 'deleted'`).get(id) as Raw | undefined;
    return row && parse(row);
  }

  forRequest(parent: string, request: string) {
    const row = this.db.prepare(`SELECT ${columns} FROM delegations WHERE parent_id = ? AND request_id = ?`).get(parent, request) as Raw | undefined;
    return row && parse(row);
  }

  children(parent: string): Delegation[] {
    return (this.db.prepare(`SELECT ${columns} FROM delegations WHERE parent_id = ? AND state != 'deleted' ORDER BY rowid`).all(parent) as Raw[]).map(parse);
  }

  all(): Delegation[] {
    return (this.db.prepare(`SELECT ${columns} FROM delegations WHERE state != 'deleted' ORDER BY rowid`).all() as Raw[]).map(parse);
  }

  reserve(row: Omit<Delegation, "state" | "detail">) {
    this.db.prepare("INSERT INTO delegations (id, parent_id, request_id, spec, parent_turn, state) VALUES (?, ?, ?, ?, ?, 'reserved')")
      .run(row.id, row.parentId, row.requestId, JSON.stringify(row.spec), row.parentTurn);
  }

  state(id: string, state: State, detail: string | null = null) {
    this.db.prepare("UPDATE delegations SET state = ?, detail = ? WHERE id = ? AND state != 'deleted'").run(state, detail, id);
  }

  /** End the links but keep the launch receipts so a retry cannot create another child. */
  detach(id: string): string[] {
    const edges = this.db.prepare("SELECT id FROM delegations WHERE state != 'deleted' AND (id = ? OR parent_id = ?)").all(id, id) as { id: string }[];
    for (const edge of edges) {
      this.db.prepare(`UPDATE turn_queue SET state = 'failed' WHERE state = 'queued' AND (id = ? OR id IN (
        SELECT delivery_id FROM delegation_receipts WHERE task_id = ? AND kind IN ('send', 'result')
      ))`).run(edge.id, edge.id);
    }
    this.db.prepare(`UPDATE delegations SET state = 'deleted', detail = ?
      WHERE state != 'deleted' AND (id = ? OR parent_id = ?)`)
      .run("The chat was moved and is no longer linked to this delegation.", id, id);
    return edges.map(edge => edge.id);
  }

  /** The launch uses its link ID. Follow-ups and result wakes carry it in their delivery receipts. */
  inputLinkId(sessionId: string, deliveryId: string): string | undefined {
    if (deliveryId === sessionId) return sessionId;
    return this.db.prepare(`SELECT task_id FROM delegation_receipts WHERE delivery_id = ? AND
      ((kind = 'send' AND task_id = ?) OR (kind = 'result' AND parent_id = ?))`)
      .get(deliveryId, sessionId, sessionId)?.task_id as string | undefined;
  }

  isResultWake(parent: string, deliveryId: string) {
    return !!this.db.prepare("SELECT 1 FROM delegation_receipts WHERE parent_id = ? AND kind = 'result' AND delivery_id = ?")
      .get(parent, deliveryId);
  }

  receipt(parent: string, kind: string, request: string) {
    return this.db.prepare("SELECT task_id AS taskId, payload, delivery_id AS deliveryId FROM delegation_receipts WHERE parent_id = ? AND request_id = ? AND kind = ?")
      .get(parent, request, kind) as Receipt | undefined;
  }

  claim(parent: string, kind: string, request: string, { taskId, payload, deliveryId }: Receipt) {
    return !!this.db.prepare("INSERT OR IGNORE INTO delegation_receipts (parent_id, kind, request_id, task_id, payload, delivery_id) VALUES (?, ?, ?, ?, ?, ?)")
      .run(parent, kind, request, taskId, payload, deliveryId).changes;
  }

  hasPending(id: string) {
    return !!this.db.prepare("SELECT 1 FROM turn_queue WHERE session_id = ? AND delegated = 1 AND state IN ('queued', 'dispatched', 'bound') LIMIT 1").get(id);
  }

  hasReservedInput(id: string, includeQueued: boolean) {
    // A queued result is visible immediately, but takes a slot only when it dispatches.
    return !!this.db.prepare(`SELECT 1 FROM turn_queue q WHERE q.session_id = ? AND (
      q.state IN ('dispatched', 'bound') OR (? AND q.state = 'queued' AND q.delegated AND NOT EXISTS (
        SELECT 1 FROM delegation_receipts r WHERE r.parent_id = q.session_id AND r.kind = 'result' AND r.delivery_id = q.id
      ))) LIMIT 1`).get(id, Number(includeQueued));
  }

  latestResult(id: string) {
    return this.db.prepare("SELECT payload FROM delegation_receipts WHERE task_id = ? AND kind = 'result' ORDER BY rowid DESC LIMIT 1").get(id)?.payload as string | undefined;
  }

  /** A continuation spends its restart marker but still owes its parent an outcome. */
  startResult(id: string, turnId: string) {
    const key = JSON.stringify([id, `turn:${turnId}`]);
    this.db.prepare(`INSERT OR IGNORE INTO delegation_receipts (parent_id, request_id, kind, task_id, payload, delivery_id)
      SELECT parent_id, ?, 'pending-result', id, '', ? FROM delegations
      WHERE id = ? AND state = 'ready' AND NOT EXISTS (
        SELECT 1 FROM delegation_receipts WHERE parent_id = delegations.parent_id AND kind = 'result' AND request_id = ?
      )`).run(key, turnId, id, key);
  }

  pendingResultTurns(id: string): string[] {
    return this.db.prepare("SELECT delivery_id FROM delegation_receipts WHERE task_id = ? AND kind = 'pending-result' ORDER BY rowid")
      .all(id).map(row => String(row.delivery_id));
  }

  /** The pending receipt carries the replacement delivery until there is an outcome. */
  requestSupersede(id: string, turnId: string, deliveryId: string) {
    this.db.prepare("UPDATE delegation_receipts SET payload = ? WHERE task_id = ? AND kind = 'pending-result' AND delivery_id = ?")
      .run(deliveryId, id, turnId);
  }

  supersedeRequested(id: string, turnId: string) {
    return !!this.db.prepare("SELECT 1 FROM delegation_receipts WHERE task_id = ? AND kind = 'pending-result' AND delivery_id = ? AND payload != ''")
      .get(id, turnId);
  }

  clearSupersede(id: string, deliveryId: string) {
    this.db.prepare("UPDATE delegation_receipts SET payload = '' WHERE task_id = ? AND kind = 'pending-result' AND payload = ?")
      .run(id, deliveryId);
  }

  finishResult(parent: string, key: string) {
    this.db.prepare("DELETE FROM delegation_receipts WHERE parent_id = ? AND request_id = ? AND kind = 'pending-result'").run(parent, key);
  }

  unconfirmedInputs(id: string) {
    return this.db.prepare(`SELECT q.id, q.client_message_id AS messageId, q.turn_id AS turnId, q.mode FROM turn_queue q
      WHERE q.session_id = ? AND q.state IN ('dispatched', 'bound')`).all(id) as
      { id: string; messageId: string; turnId: string | null; mode: string }[];
  }

  holdRestartWakes(continueAfterRestart: boolean) {
    if (!continueAfterRestart) this.db.prepare(`UPDATE turn_queue SET state = 'failed' WHERE state = 'queued' AND delegated = 1
      AND EXISTS (SELECT 1 FROM delegation_receipts r WHERE r.parent_id = turn_queue.session_id AND r.kind = 'result' AND r.delivery_id = turn_queue.id)`).run();
  }

  hasWake(id: string) {
    return !!this.db.prepare(`SELECT 1 FROM delegation_receipts r JOIN turn_queue q ON q.id = r.delivery_id
      WHERE r.parent_id = ? AND r.kind = 'result' AND q.state = 'queued' LIMIT 1`).get(id);
  }
}
