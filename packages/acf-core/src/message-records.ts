import { readableRefs } from "./message-refs.ts";
import type { Store } from "./store.ts";
import type { ActiveActor, Actor } from "./types.ts";

export type Sender = Exclude<Actor, { kind: "host" }>;

export type Message = {
  thread: string; number: number; sender: Sender; text: string; refs: string[];
  needsReply: boolean; tagged: string[]; createdAt: number; kind?: "notice";
};

export type MessageRow = {
  thread: string; number: number; sender_id: string | null; text: string; refs: string; kind: "message" | "notice";
  needs_reply: number; tagged: string; created_at: number; file_origin: string | null;
};

export function toMessage(store: Store, actor: ActiveActor, row: MessageRow): Message {
  const sender: Sender = row.sender_id === null ? { kind: "user" } : { kind: "agent", id: row.sender_id };
  return {
    thread: row.thread, number: row.number, sender, text: row.text, refs: readableRefs(store, actor, row.refs, row.file_origin),
    needsReply: row.needs_reply === 1, tagged: JSON.parse(row.tagged), createdAt: row.created_at,
    ...(row.kind === "notice" && { kind: row.kind }),
  };
}

export function unseenMessages(store: Store, actor: Extract<ActiveActor, { kind: "agent" }>, thread: string): Message[] {
  const rows = store.db.prepare(`SELECT m.* FROM current_inbox i JOIN messages m USING (thread, number)
    WHERE i.agent = ? AND i.thread = ? AND NOT i.acknowledged AND NOT EXISTS (
      SELECT 1 FROM delivery_items r WHERE r.item = i.id AND r.turn IS NOT NULL
    ) ORDER BY m.number`).all(actor.id, thread) as MessageRow[];
  return rows.map(row => toMessage(store, actor, row));
}
