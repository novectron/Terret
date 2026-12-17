import { postMessage } from "./messages.ts";
import { findParticipant } from "./participants.ts";
import type { Store } from "./store.ts";
import { resolveThread, type Thread } from "./threads.ts";
import { refuse, type ActiveActor, type Actor, type JsonValue, type Result } from "./types.ts";

type ModeSwitch = { scope: "team"; on: boolean } | { scope: "thread"; thread: Thread; on: boolean };

/** Check the target before opening a decision. Supervision grants DM visibility, but only membership grants a switch. */
export function resolveModeSwitch(store: Store, actor: Exclude<ActiveActor, { kind: "host" }>, body: JsonValue): Result<ModeSwitch> {
  if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.on !== "boolean" ||
      Object.keys(body).some(key => key !== "scope" && key !== "thread" && key !== "on")) {
    return refuse("invalid_args", "switch_mode needs body: { scope: 'team' | 'thread', thread?: string, on: boolean }.");
  }
  const { scope, thread, on } = body;
  if (scope === "team" && thread === undefined) return { ok: true, value: { scope, on } };
  if (scope !== "thread" || typeof thread !== "string" || !thread.trim()) {
    return refuse("invalid_args", "switch_mode needs body: { scope: 'team', on: boolean } or { scope: 'thread', thread: string, on: boolean }.");
  }
  const target = resolveThread(store, actor, thread);
  if (!target.ok) return target;
  if (actor.kind === "agent" && !target.value.members.includes(actor.id)) {
    return refuse("forbidden", "Only a thread member or the user can switch Planning here.");
  }
  if (target.value.closed) return refuse("thread_closed", "Reopen the thread before switching Planning.");
  return { ok: true, value: { scope, thread: target.value, on } };
}

export function applyModeSwitch(store: Store, decisionId: string, actor: Exclude<Actor, { kind: "host" }>, change: ModeSwitch): void {
  if (change.scope === "team") {
    const mode = change.on ? "planning" : "normal";
    const { changes } = store.db.prepare("UPDATE team_identity SET mode = ?, approved_plan = NULL WHERE singleton = 1 AND mode <> ?").run(mode, mode);
    if (changes) {
      store.emit("team.modeChanged", { decisionId, mode });
      for (const { id } of store.db.prepare("SELECT id FROM participants WHERE removed = 0 ORDER BY rowid").all()) {
        store.checkDelivery(id as string);
      }
    }
    return;
  }

  const { thread, on } = change;
  if (thread.planning === on) return;
  store.db.prepare("UPDATE threads SET planning = ? WHERE name = ?").run(Number(on), thread.name);
  const who = actor.kind === "agent" ? findParticipant(store, actor.id)!.display_name :
    `${store.db.prepare("SELECT user_name FROM team_identity WHERE singleton = 1").get()!.user_name} (the user)`;
  postMessage(store, thread, actor, { kind: "notice", text: `${who} turned Planning ${on ? "on" : "off"} in #${thread.name}.`,
    refs: [], tagged: [], needsReply: false });
}

export function awaitingPlan(store: Store): boolean {
  return !!store.db.prepare("SELECT 1 FROM team_identity WHERE mode = 'planning' AND approved_plan IS NULL").get();
}
