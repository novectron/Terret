import { checkAcknowledgments } from "./acknowledgments.ts";
import { checkDisputePost } from "./disputes.ts";
import { toMessage, type MessageRow, type Message, type Sender } from "./message-records.ts";
import { validateRefs } from "./message-refs.ts";
import { findParticipant } from "./participants.ts";
import type { Store } from "./store.ts";
import { insertThread, resolveThread, threadOps, type Thread } from "./threads.ts";
import { activeTurn } from "./turns.ts";
import { refuse, query, type ActiveActor, type Operation } from "./types.ts";
import { mentionedNames } from "@terret/acf-agent";

/** Mode notices share a thread's immutable numbering, history and delivery audience. */
export function postMessage(store: Store, thread: Thread, sender: Sender, content: Omit<Message, "thread" | "number" | "sender" | "createdAt">, origin: string | null = null): Message {
  const { text, refs, needsReply, tagged, kind } = content;
  const createdAt = store.clock();
  const { number } = store.db.prepare(`
    INSERT INTO messages (thread, number, sender_kind, sender_id, text, refs, needs_reply, tagged, created_at, kind, file_origin)
    SELECT ?, COALESCE(MAX(number), 0) + 1, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM messages WHERE thread = ?
    RETURNING number
  `).get(thread.name, sender.kind, sender.kind === "agent" ? sender.id : null, text, JSON.stringify(refs), Number(needsReply),
    JSON.stringify(tagged), createdAt, kind ?? "message", origin, thread.name) as { number: number };
  if (sender.kind === "agent" && kind !== "notice") {
    const { changes } = store.db.prepare(`UPDATE inbox SET obligation = 'answered', inferred_turn = NULL,
      pending = CASE WHEN pending = 'notice' THEN NULL ELSE pending END
      WHERE agent = ? AND thread = ? AND number < ? AND obligation IN ('open', 'no_reply')
      AND seen = 1 AND ('#' || number IN (SELECT value FROM json_each(?))
        OR EXISTS (SELECT 1 FROM delivery_items r WHERE r.item = inbox.id AND r.turn IS NOT NULL))`)
      .run(sender.id, thread.name, number, JSON.stringify(refs));
    if (changes) store.progressed = true;
  }
  const posted = { thread: thread.name, number, sender, tagged, needsReply, ...(kind && { kind }) };
  store.emit("message.posted", posted);
  for (const id of thread.members) {
    if (sender.kind !== "agent" || id !== sender.id) store.checkDelivery(id, "arrival");
  }
  return { ...posted, text, refs, createdAt };
}

/** Only the items that started this turn can supply an implicit destination. */
function destination(store: Store, actor: ActiveActor, { thread, context }: Record<string, unknown>) {
  if (thread !== undefined) return resolveThread(store, actor, thread, true);
  const candidates = new Map<string, ReturnType<typeof resolveThread>>();
  if (context !== undefined) {
    if (typeof context !== "object" || context === null || !("turnThreads" in context) || !Array.isArray(context.turnThreads) ||
        ![...context.turnThreads].every(name => typeof name === "string" && name.length > 0)) {
      return refuse("invalid_args", "Supply context.turnThreads as a list of thread names.");
    }
    // A peer address and its pair address can refer to the same existing DM.
    for (const name of new Set<string>(context.turnThreads)) {
      const resolved = resolveThread(store, actor, name);
      candidates.set(resolved.ok ? resolved.value.name : name, resolved);
    }
  }
  if (candidates.size === 1 && !(context as { threadlessStart?: boolean } | undefined)?.threadlessStart) return candidates.values().next().value!;
  const choices = [...candidates.keys()].map(name => `#${name}`).join(", ") || "none";
  return refuse("thread_required", `Supply thread explicitly. Candidate threads: ${choices}. To post in General, set thread to "general".`);
}

/** Match whole roster names, longest first. A mention cannot add someone to a private conversation. */
function mentions(store: Store, thread: Thread, text: string): { tagged: string[]; everyone: boolean } {
  const roster = store.db.prepare("SELECT id, name_key FROM participants WHERE removed = 0 ORDER BY rowid").all() as
    { id: string; name_key: string }[];
  const found = mentionedNames(text, roster.map(p => p.name_key));
  const everyone = found.has("everyone");
  const members = new Set(thread.members);
  const tagged = roster.filter(p => members.has(p.id) && (everyone || found.has(p.name_key))).map(p => p.id);
  return { tagged, everyone };
}

export const messagingOps: Record<string, Operation> = {
  ...threadOps,

  "messages.send"(store, actor, args) {
    if (actor.kind === "host") return refuse("forbidden", "Post as a participant or the user.");
    const extra = Object.keys(args).find(key => !["thread", "text", "refs", "needsReply", "context"].includes(key));
    if (extra !== undefined) return refuse("invalid_args", `Unknown message field "${extra}". Supply references in refs.`);
    const { text, needsReply, refs = [] } = args;
    if (typeof text !== "string") return refuse("invalid_args", "Supply the message text as a string.");
    if (needsReply !== undefined && typeof needsReply !== "boolean") return refuse("invalid_args", "Specify whether a reply is needed as a boolean.");
    const resolved = destination(store, actor, args);
    if (!resolved.ok) return resolved;
    const thread = resolved.value;
    if (thread.dm && (actor.kind !== "agent" || !thread.members.includes(actor.id))) {
      return refuse("forbidden", "Only the two DM participants can post here.");
    }
    if (thread.closed) return refuse("thread_closed", `#${thread.name} is closed. Choose an open thread.`);
    if (thread.dm && thread.members.some(id => findParticipant(store, id)?.removed !== 0)) {
      return refuse("not_member", "Both participants must be active to post in this DM.");
    }
    const sender: Sender = actor.kind === "agent" ? { kind: "agent", id: actor.id } : { kind: "user" };
    const denied = thread.source === "decision" && checkDisputePost(store, thread.name, sender);
    if (denied) return denied;
    const origin = Array.isArray(refs) && refs.some(ref => typeof ref === "string" && ref.startsWith("path:"))
      ? store.fileRefOrigin?.(sender, sender.kind === "agent" ? activeTurn(store, sender.id)?.turn_id : undefined) ?? null : null;
    const checked = validateRefs(store, actor, thread.name, refs, origin);
    if (!checked.ok) return checked;
    const unread = checkAcknowledgments(store, actor, { thread: thread.name });
    if (unread) return unread;
    const { tagged, everyone } = mentions(store, thread, text);
    const requiresReply = needsReply ?? (everyone || tagged.length > 0);
    // A refused first message must leave neither an empty DM nor a gap in its numbering.
    if (resolved.newDm) insertThread(store, thread);
    const message = postMessage(store, thread, sender, { text, refs: checked.value, needsReply: requiresReply, tagged }, origin);
    return { ok: true, value: message };
  },

  "messages.read": query((store, actor, { thread, after = 0, before, limit = 50 }) => {
    const resolved = resolveThread(store, actor, thread);
    if (!resolved.ok) return resolved;
    if (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0 ||
        typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1) {
      return refuse("invalid_args", "Use a nonnegative message number for after and a positive integer limit.");
    }
    // Delivery owns seen state. A read, including one by a subagent, only pages the log.
    if (before !== undefined && (typeof before !== "number" || !Number.isSafeInteger(before) || before < 1)) {
      return refuse("invalid_args", "Use a positive message number for before.");
    }
    const rows = before === undefined
      ? store.db.prepare("SELECT * FROM messages WHERE thread = ? AND number > ? ORDER BY number LIMIT ?").all(resolved.value.name, after, limit)
      : store.db.prepare("SELECT * FROM messages WHERE thread = ? AND number > ? AND number < ? ORDER BY number DESC LIMIT ?")
        .all(resolved.value.name, after, before, limit).reverse();
    return { ok: true, value: (rows as MessageRow[]).map(row => toMessage(store, actor, row)) };
  }),
  "host.fileRefOrigin": query((store, actor, { thread, number, path }) => {
    if (actor.kind !== "host" || typeof number !== "number" || typeof path !== "string") return refuse("invalid_args", "Choose a message file reference.");
    const resolved = resolveThread(store, { kind: "user" }, thread);
    if (!resolved.ok) return resolved;
    const row = store.db.prepare(`SELECT file_origin FROM messages, json_each(refs)
      WHERE thread = ? AND number = ? AND value = ?`).get(resolved.value.name, number, "path:" + path);
    return { ok: true, value: row?.file_origin as string ?? null };
  }),
};
