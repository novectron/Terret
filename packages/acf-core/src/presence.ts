import { findParticipant } from "./participants.ts";
import type { Store } from "./store.ts";
import { refuse, type Actor, type Result } from "./types.ts";

const states = ["offline", "idle", "working", "blocked", "held", "error"] as const;
export type Presence = typeof states[number];
export const availableForReview = (p: Presence) => p === "idle" || p === "working";

function isPresence(value: unknown): value is Presence {
  return states.some(state => state === value);
}

/** A dormant member is idle. A removed voter stays in its electorate but can no longer answer. */
export function getPresence(store: Store, agent: string): Presence {
  const row = store.db.prepare(`
    SELECT participants.removed, presence.state FROM participants
    LEFT JOIN presence ON presence.agent = participants.id WHERE participants.id = ?
  `).get(agent) as { removed: number; state: Presence | null } | undefined;
  return !row || row.removed ? "offline" : row.state ?? "idle";
}

export function setPresence(store: Store, actor: Actor, args: Record<string, unknown>): Result<{ agent: string; state: Presence; background: boolean }> {
  if (actor.kind !== "host") return refuse("forbidden", "Only the host can report presence.");
  const { agent, state, background = false } = args;
  if (typeof agent !== "string" || !agent || !isPresence(state) || typeof background !== "boolean") {
    return refuse("invalid_args", "Supply an agent id, a valid presence state and an optional background flag.");
  }
  const member = findParticipant(store, agent);
  if (!member || member.removed) return refuse("not_found", "No active participant has that id.");
  const previous = getPresence(store, agent);
  const { changes } = store.db.prepare(`
    INSERT INTO presence (agent, state, background) VALUES (?, ?, ?)
    ON CONFLICT (agent) DO UPDATE SET state = excluded.state, background = excluded.background
    WHERE presence.state <> excluded.state OR presence.background <> excluded.background
  `).run(agent, state, background ? 1 : 0);
  if (changes) store.presenceChanged = true;
  if (previous === "held" && state !== "held") {
    // Stop has no following private turn. Resume releases exactly the work that waited for it.
    store.db.prepare("UPDATE inbox SET release = 'ready' WHERE agent = ? AND release = 'private'").run(agent);
  }
  store.checkDelivery(agent);
  return { ok: true, value: { agent, state, background } };
}
