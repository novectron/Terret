import { parseRef, type MessageRef } from "@terret/acf-agent";
import type { Store } from "./store.ts";
import { resolveThread } from "./threads.ts";
import { refuse, type ActiveActor, type Result } from "./types.ts";

const forms = "Use #42, decision:<id>, #thread-name or path:src/index.ts. File paths must be normalized and relative to your folder.";

function visible(store: Store, actor: ActiveActor, ref: MessageRef, origin: string | null): boolean {
  switch (ref.kind) {
    case "message": return true; // The caller has already checked access to the containing thread.
    case "thread": return resolveThread(store, actor, "#" + ref.name).ok;
    // decisions.get exposes every existing decision to active members of this team.
    case "decision": return !!store.db.prepare("SELECT 1 FROM decisions WHERE id = ?").get(ref.id);
    case "file": return store.validateFileRef?.(ref.path, origin) === true;
  }
}

/** Reading a thread allows following a local link. Publishing one also needs a delivery receipt. */
function messageHint(store: Store, actor: Exclude<ActiveActor, { kind: "host" }>, thread: string, number: number): string | undefined {
  const message = store.db.prepare("SELECT sender_id FROM messages WHERE thread = ? AND number = ?").get(thread, number);
  if (message) {
    if (actor.kind === "user" || message.sender_id === actor.id ||
        store.db.prepare("SELECT 1 FROM inbox WHERE agent = ? AND thread = ? AND number = ? AND seen = 1").get(actor.id, thread, number)) return;
    return `#${number} hasn't been delivered to you. Omit the ref or use a delivered number.`;
  }
  const latest = store.db.prepare(`SELECT m.number, p.display_name FROM messages m LEFT JOIN participants p ON p.id = m.sender_id
    WHERE m.thread = ? ORDER BY m.number DESC LIMIT 1`).get(thread);
  return `#${number} isn't in this thread. ` + (latest ? `The latest from ${latest.display_name ?? "the user"} is #${latest.number}.` :
    "This thread has no messages yet. Omit the ref.");
}

export function validateRefs(store: Store, actor: Exclude<ActiveActor, { kind: "host" }>, thread: string, values: unknown, origin: string | null): Result<string[]> {
  if (!Array.isArray(values)) return refuse("invalid_args", "Supply refs as a list of strings. " + forms);
  const refs = new Set<string>();
  for (const value of values) {
    const ref = parseRef(value);
    if (!ref) return refuse("invalid_args", forms);
    if (ref.kind === "message") {
      const hint = messageHint(store, actor, thread, ref.number);
      if (hint) return refuse("unknown_ref", hint);
    } else if (!visible(store, actor, ref, origin)) {
      const hint = ref.kind === "file" ? "Choose an existing file inside the team's folders." :
        ref.kind === "thread" ? "Use read with kind threads to see your threads." : "Use the id of a decision in this team.";
      return refuse("unknown_ref", `Cannot reference ${value}. ${hint}`);
    }
    refs.add(value);
  }
  return { ok: true, value: [...refs] };
}

/** A published ref doesn't grant the reader access to a private thread or a moved file. */
export function readableRefs(store: Store, actor: ActiveActor, json: string, origin: string | null): string[] {
  return (JSON.parse(json) as string[]).filter(value => {
    const ref = parseRef(value);
    return ref && visible(store, actor, ref, origin);
  });
}
