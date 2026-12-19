import type { ResultOf, TurnOutcome } from "@terret/protocol";
import type { Store } from "./store.ts";
import type { TurnQueueRow } from "./turn-queue.ts";

type Receipt = { id: string; number?: number | null; thread: string | null; assignment?: { task: string; notice: number }; kickoff?: string; reviewOffer?: number };
type Delivery = { dispatchId: string; mode: "wake" | "steer" | "queue"; items: readonly Receipt[]; goalId?: string | null };

export class TeamDeliveryRepo {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  private get db() { return this.store.db; }

  recordDelivery(delivery: Delivery): void {
    const items = delivery.items.map(({ id, number, thread, assignment, kickoff, reviewOffer }) => ({ id, number, thread, assignment, kickoff, reviewOffer }));
    this.db.prepare("INSERT INTO fabric_dispatches (queue_id, mode, items, goal_id) VALUES (?, ?, ?, ?)")
      .run(delivery.dispatchId, delivery.mode, JSON.stringify(items), delivery.goalId ?? null);
  }

  targetSteer(dispatchId: string, turn: string) {
    this.db.prepare("UPDATE fabric_dispatches SET steer_turn = ? WHERE queue_id = ?").run(turn, dispatchId);
  }

  unconfirmed(teamId?: string) {
    return this.db.prepare(`SELECT q.id AS dispatchId, q.session_id AS sessionId, d.steer_turn AS turnId,
      d.items ->> '$[0].thread' AS thread, d.items ->> '$[0].number' AS number, d.goal_id AS goalId
      FROM turn_queue q JOIN fabric_dispatches d ON d.queue_id = q.id JOIN team_members m ON m.session_id = q.session_id
      WHERE q.state = 'failed' AND q.mode = 'steer' AND q.origin = 'fabric' AND d.steer_turn IS NOT NULL
      AND (? IS NULL OR m.team_id = ?) ORDER BY q.created_at`).all(teamId ?? null, teamId ?? null) as
      { dispatchId: string; sessionId: string; turnId: string; thread: string | null; number: number | null; goalId: string | null }[];
  }

  recordStart(dispatchId: string): void {
    this.db.prepare("UPDATE fabric_dispatches SET mode = 'queue' WHERE queue_id = ? AND mode = 'steer'").run(dispatchId);
  }

  prepareDelivery(row: TurnQueueRow, goalId: string | null, reviewCurrent: (notice: number) => boolean) {
    const db = this.db;
    const record = db.prepare("SELECT items FROM fabric_dispatches WHERE queue_id = ?").get(row.id);
    if (!record) return row.input;
    const receipts = JSON.parse(String(record.items)) as Receipt[];
    const current = receipts.map(item => (!item.kickoff || item.kickoff === goalId) &&
      (item.reviewOffer === undefined || reviewCurrent(item.reviewOffer)));
    if (current.every(Boolean)) return row.input;
    const input = row.input.filter((_, index) => current[index]);
    this.store.transaction(() => {
      db.prepare("UPDATE fabric_dispatches SET items = ? WHERE queue_id = ?").run(JSON.stringify(receipts.filter((_, index) => current[index])), row.id);
      db.prepare("UPDATE turn_queue SET input = ? WHERE id = ?").run(JSON.stringify(input), row.id);
    });
    return input;
  }

  starts(sessionId: string, dispatchId: string | null) {
    if (!dispatchId) return [];
    const record = this.db.prepare(`SELECT d.items FROM fabric_dispatches d JOIN turn_queue q ON q.id = d.queue_id
      WHERE q.session_id = ? AND d.queue_id = ? AND d.mode <> 'steer' AND q.state <> 'folded'`).get(sessionId, dispatchId);
    return record ? JSON.parse(record.items as string) as Receipt[] : [];
  }

  goalForDispatch(id: string) {
    return (this.db.prepare("SELECT goal_id FROM fabric_dispatches WHERE queue_id = ?").get(id) as { goal_id: string | null } | undefined)?.goal_id;
  }

  /** Both queued wakes and successful steers carry the assignment's durable inbox receipt. */
  assignments(sessionId: string, turnId: string) {
    return this.db.prepare(`SELECT j.value ->> '$.assignment.task' AS task, j.value ->> '$.assignment.notice' AS notice
      FROM turn_queue q JOIN fabric_dispatches d ON d.queue_id = q.id, json_each(d.items) j
      WHERE q.session_id = ? AND q.turn_id = ? AND q.state IN ('bound','done','folded')
      AND j.value ->> '$.assignment.task' IS NOT NULL`).all(sessionId, turnId) as { task: string; notice: number }[];
  }

  assignmentTurn(teamId: string, notice: number) {
    return this.db.prepare(`SELECT q.session_id AS sessionId, q.turn_id AS turnId FROM turn_queue q
      JOIN fabric_dispatches d ON d.queue_id = q.id JOIN team_members m ON m.session_id = q.session_id, json_each(d.items) j
      WHERE m.team_id = ? AND j.value ->> '$.assignment.notice' = ? AND q.turn_id IS NOT NULL
      AND q.state IN ('bound','done','folded') ORDER BY q.created_at LIMIT 1`).get(teamId, notice) as { sessionId: string; turnId: string } | undefined;
  }

  recordActivity(teamId: string, sessionId: string, turnId: string, outcome: TurnOutcome): void {
    this.db.prepare("INSERT OR IGNORE INTO fabric_activity VALUES (?, ?, ?, ?)").run(teamId, sessionId, turnId, outcome);
  }

  listActivity(teamId: string, before?: number): ResultOf<"team.turns"> {
    const rows = this.db.prepare(`SELECT session_id AS sessionId, turn_id AS turnId, rowid AS cursor, outcome
      FROM fabric_activity f WHERE team_id = ? AND (? IS NULL OR rowid < ?)
      AND EXISTS (SELECT 1 FROM items WHERE session_id = f.session_id AND turn_id = f.turn_id)
      ORDER BY rowid DESC LIMIT 6`).all(teamId, before ?? null, before ?? null) as ResultOf<"team.turns">["turns"];
    const turns = rows.slice(0, 5);
    return { turns, nextBefore: rows.length > turns.length ? turns.at(-1)!.cursor : null };
  }

  hasActivity(teamId: string, sessionId: string, turnId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM fabric_activity WHERE team_id = ? AND session_id = ? AND turn_id = ?")
      .get(teamId, sessionId, turnId);
  }
}
