import { UsageAmounts, type DailyUsage, type LimitReading, type RecordedTurn, type TurnUsage, type UsageGroup, type UsageHistory } from "@terret/protocol";
import type { DatabaseSync } from "node:sqlite";

// SQLite SUM keeps an unreported field null, and a reported zero zero.
const sums = Object.keys(UsageAmounts.shape).map(key => `SUM(json_extract(amounts, '$.${key}')) AS ${key}`).join(", ");

export class UsageHistoryRepo {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) { this.db = db; }

  /** A completed turn counts even when the CLI supplies no counters. Keep any earlier reading. */
  recordCompletion(sessionId: string, turnId: string) {
    this.db.prepare(`INSERT INTO turn_usage(session_id, turn_id, recorded_at, amounts) VALUES (?, ?, ?, '{}')
      ON CONFLICT(session_id, turn_id) DO NOTHING`).run(sessionId, turnId, Date.now());
  }

  record(sessionId: string, { turnId, ...amounts }: TurnUsage, at = Date.now()): void {
    this.db.prepare(`INSERT INTO turn_usage(session_id, turn_id, recorded_at, amounts) VALUES (?, ?, ?, ?)
      ON CONFLICT(session_id, turn_id) DO UPDATE SET amounts = CASE WHEN json_extract(turn_usage.amounts, '$.totalTokens') IS NULL
        THEN excluded.amounts ELSE json_patch(turn_usage.amounts, excluded.amounts) END
      WHERE json_extract(turn_usage.amounts, '$.totalTokens') IS NULL
         OR NOT EXISTS (SELECT 1 FROM json_each(turn_usage.amounts) old JOIN json_each(excluded.amounts) incoming USING (key)
                        WHERE incoming.value < old.value OR incoming.value IS NULL)`)
      .run(sessionId, turnId, at, JSON.stringify(amounts));
  }

  turns(sessionId: string): RecordedTurn[] {
    const rows = this.db.prepare(`SELECT turn_id, recorded_at, amounts FROM turn_usage WHERE session_id = ?
      ORDER BY recorded_at DESC, rowid DESC`).all(sessionId) as { turn_id: string; recorded_at: number; amounts: string }[];
    return rows.map(row => ({ ...JSON.parse(row.amounts), turnId: row.turn_id, recordedAt: row.recorded_at }));
  }

  history({ harness = null, since = 0 }: { harness?: string | null; since?: number } = {}): UsageHistory {
    const source = `FROM turn_usage JOIN sessions ON sessions.id = turn_usage.session_id
      JOIN projects ON projects.id = sessions.project_id
      WHERE (:harness IS NULL OR sessions.harness = :harness) AND recorded_at >= :since`;
    const groups = (key: string, label: string) => this.db.prepare(`SELECT ${key} AS key, ${label} AS label,
      COUNT(*) AS turns, COUNT(json_extract(amounts, '$.costUsd')) AS pricedTurns, ${sums}
      ${source} GROUP BY ${key} ORDER BY MAX(recorded_at) DESC, ${key}`).all({ harness, since }) as UsageGroup[];
    const day = "date(recorded_at / 1000.0, 'unixepoch', 'localtime')";
    const daily = this.db.prepare(`SELECT ${day} AS day, sessions.harness AS harness, SUM(json_extract(amounts, '$.totalTokens')) AS totalTokens
      ${source} GROUP BY ${day}, sessions.harness ORDER BY day, sessions.harness`).all({ harness, since }) as DailyUsage[];
    return { days: groups(day, day), sessions: groups("session_id", "sessions.title"),
      projects: groups("sessions.project_id", "projects.name"), harnesses: groups("sessions.harness", "sessions.harness"), daily };
  }

  saveLimits(harness: string, reading: LimitReading): void {
    const previous = this.limits(harness);
    const windows = new Map(previous?.windows.map(w => [w.label, { ...w, reportedAt: w.reportedAt ?? previous.readAt }]));
    for (const window of reading.windows) {
      const old = windows.get(window.label);
      const reportedAt = window.reportedAt ?? reading.readAt;
      if (!old || reportedAt >= old.reportedAt) windows.set(window.label, { ...window, reportedAt });
    }
    const latest = previous && previous.readAt > reading.readAt ? previous : reading;
    this.db.prepare(`INSERT INTO usage_limits (harness, reading) VALUES (?, ?)
      ON CONFLICT(harness) DO UPDATE SET reading = excluded.reading`)
      .run(harness, JSON.stringify({ ...latest, windows: [...windows.values()] }));
  }

  limits(harness: string): LimitReading | null {
    const row = this.db.prepare("SELECT reading FROM usage_limits WHERE harness = ?").get(harness) as { reading: string } | undefined;
    return row ? JSON.parse(row.reading) : null;
  }
}
