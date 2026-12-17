import { Schedule, ScheduledRun, type ScheduleSpec } from "@terret/protocol";
import type { Store } from "./store.ts";

type Run = ScheduledRun & { queueId: string | null };

export class ScheduleRepo {
  private readonly store: Store;
  constructor(store: Store) { this.store = store; }

  get(id: string) {
    const row = this.store.db.prepare("SELECT * FROM schedules WHERE id = ?").get(id);
    return row && this.schedule(row);
  }

  list() {
    return this.store.db.prepare("SELECT * FROM schedules ORDER BY rowid").all().map(row => this.schedule(row));
  }

  save(id: string, spec: ScheduleSpec, next: number | null, paused: boolean, create = false) {
    const { title, prompt, target, timezone, at, intervalMinutes } = spec;
    this.store.db.prepare(`INSERT INTO schedules VALUES (?, ?, ?, ?) ON CONFLICT(id) ${create ? "DO NOTHING" :
      "DO UPDATE SET spec = excluded.spec, next_due = excluded.next_due, paused = excluded.paused"}`)
      .run(id, JSON.stringify({ title, prompt, target, timezone, at, intervalMinutes }), next, Number(paused));
    return this.get(id)!;
  }

  delete(id: string) { this.store.db.prepare("DELETE FROM schedules WHERE id = ?").run(id); }

  private schedule(row: Record<string, unknown>) {
    return Schedule.parse({ ...JSON.parse(String(row.spec)), id: row.id, nextDue: row.next_due, paused: !!row.paused });
  }

  private run(row: Record<string, unknown>): Run {
    return { ...ScheduledRun.parse({ scheduleId: row.schedule_id, due: row.due, state: row.state,
      sessionId: row.session_id, turnId: row.turn_id, detail: row.detail }), queueId: row.queue_id as string | null };
  }

  history(id: string, before = Number.MAX_SAFE_INTEGER) {
    return this.store.db.prepare("SELECT * FROM scheduled_runs WHERE schedule_id = ? AND due < ? ORDER BY due DESC LIMIT 100")
      .all(id, before).map(row => this.run(row));
  }

  running() {
    return this.store.db.prepare("SELECT * FROM scheduled_runs WHERE state = 'running'").all().map(row => this.run(row));
  }

  ownsClaim(run: ScheduledRun, queueId: string | null) {
    return !!this.store.db.prepare(`SELECT 1 FROM scheduled_runs
      WHERE schedule_id = ? AND due = ? AND state = 'running' AND queue_id IS ?`).get(run.scheduleId, run.due, queueId);
  }

  record(run: ScheduledRun, next: number | null) {
    return this.store.transaction(() => {
      const inserted = this.insertRun()
        .run(run.scheduleId, run.due, run.state, run.sessionId, run.turnId, run.detail);
      this.store.db.prepare("UPDATE schedules SET next_due = ? WHERE id = ?").run(next, run.scheduleId);
      return !!inserted.changes;
    });
  }

  recordMissed(id: string, runs: ScheduledRun[], next: number | null, resume: boolean) {
    this.store.transaction(() => {
      const insert = this.insertRun();
      for (const run of runs) insert.run(id, run.due, run.state, run.sessionId, run.turnId, run.detail);
      this.store.db.prepare("UPDATE schedules SET next_due = ?, paused = CASE WHEN ? THEN 0 ELSE paused END WHERE id = ?")
        .run(next, Number(resume), id);
    });
    return next;
  }

  private insertRun() {
    return this.store.db.prepare("INSERT OR IGNORE INTO scheduled_runs (schedule_id, due, state, session_id, turn_id, detail) VALUES (?, ?, ?, ?, ?, ?)");
  }

  bind(run: ScheduledRun, sessionId: string, queueId?: string) {
    this.store.db.prepare("UPDATE scheduled_runs SET session_id = ?, queue_id = ? WHERE schedule_id = ? AND due = ?")
      .run(sessionId, queueId ?? null, run.scheduleId, run.due);
  }

  settle(run: ScheduledRun, state: Exclude<ScheduledRun["state"], "running">, detail: string | null, turnId = run.turnId) {
    this.store.db.prepare("UPDATE scheduled_runs SET state = ?, detail = ?, turn_id = ? WHERE schedule_id = ? AND due = ? AND state = 'running'")
      .run(state, detail, turnId, run.scheduleId, run.due);
  }
}
