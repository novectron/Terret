import type { Store } from "./store.ts";
import { refuse, type Operation } from "./types.ts";

type Timer = { kind: string; subject: string };
type TimerHandler = (store: Store, subject: string) => void;

export function startTimer(store: Store, kind: string, subject: string, ms: number): void {
  store.db.prepare("INSERT INTO timers (kind, subject, remaining_ms) VALUES (?, ?, ?)").run(kind, subject, ms);
}

export function cancelTimer(store: Store, kind: string, subject: string): void {
  store.db.prepare("DELETE FROM timers WHERE kind = ? AND subject = ?").run(kind, subject);
}

/** Only the host knows how long the team was active. Expirations commit with the reported advance. */
export function advanceTimers(handlers: Record<string, TimerHandler>, paused: (store: Store) => string[] = () => []): Operation {
  return (store, actor, { ms }) => {
    if (actor.kind !== "host") return refuse("forbidden", "Only the host can advance active time.");
    if (typeof ms !== "number" || !Number.isSafeInteger(ms) || ms < 0) {
      return refuse("invalid_args", "Supply a nonnegative whole number of active milliseconds.");
    }
    const kinds = JSON.stringify(paused(store));
    const active = "kind NOT IN (SELECT value FROM json_each(?))";
    const due = store.db.prepare(`
      SELECT kind, subject FROM timers WHERE remaining_ms <= ? AND ${active} ORDER BY remaining_ms, kind, subject
    `).all(ms, kinds) as Timer[];
    store.db.prepare(`DELETE FROM timers WHERE remaining_ms <= ? AND ${active}`).run(ms, kinds);
    store.db.prepare(`UPDATE timers SET remaining_ms = remaining_ms - ? WHERE ${active}`).run(ms, kinds);
    for (const { kind, subject } of due) {
      const fire = Object.hasOwn(handlers, kind) ? handlers[kind] : undefined;
      if (!fire) throw new Error(`No active-time handler for timer "${kind}".`);
      fire(store, subject);
    }
    return { ok: true, value: { fired: due } };
  };
}
