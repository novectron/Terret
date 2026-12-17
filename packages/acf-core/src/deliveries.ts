import { sharedItem, unseenVersion } from "./acknowledgments.ts";
import { currentGoal } from "./decision-records.ts";
import { readableRefs } from "./message-refs.ts";
import { findParticipant, roster } from "./participants.ts";
import { getPresence } from "./presence.ts";
import type { Store } from "./store.ts";
import { cancelTimer } from "./timers.ts";
import type { ActiveActor, DeliveryItem, DeliveryMode, TurnKind } from "./types.ts";
import { renderDelivery, type DeliveryContent } from "@terret/acf-agent";

const wakeTimer = "attention.wake";
const quietMs = 2000;
type PendingItem = {
  task: string | null; decisionKind: string | null;
  id: number; kind: string; thread: string | null; number: number | null; decision: string | null;
  summary: string | null; seen: number; pending: "item" | "notice"; direct: number; obligation: string | null;
  follow: number | null; preference: "wake" | "steer" | "wait" | null; planning: number | null;
  sender: string; sender_id: string | null; text: string | null; refs: string | null; file_origin: string | null;
};

function pendingItems(store: Store, agent: string): PendingItem[] {
  return store.db.prepare(`
    SELECT i.id, i.thread, i.number, i.decision, i.seen, i.pending, i.direct, i.obligation, i.task, d.kind AS decisionKind,
      COALESCE(m.kind, i.kind) AS kind, COALESCE(i.summary, m.text) AS summary,
      a.follow, a.preference, (u.mode = 'planning' OR t.planning) AS planning, m.text, m.refs, m.sender_id, m.file_origin,
      COALESCE(p.display_name, u.user_name) AS sender
    FROM actionable_inbox i
    LEFT JOIN decisions d ON d.id = i.decision
    LEFT JOIN threads t ON t.name = i.thread
    LEFT JOIN attention a ON a.thread = i.thread AND a.agent = i.agent
    LEFT JOIN messages m ON m.thread = i.thread AND m.number = i.number
    LEFT JOIN participants p ON p.id = m.sender_id CROSS JOIN team_identity u
    WHERE i.agent = ? AND i.pending IS NOT NULL AND i.release = 'ready' ORDER BY i.id
  `).all(agent) as PendingItem[];
}

function triggers(item: PendingItem, mode: DeliveryMode): boolean {
  if (item.kind === "interrupt.actions") return false; // Carry this on the next delivery, including a steer.
  if (item.kind === "goal") return mode !== "steer"; // A replacement Goal starts its own work.
  if (item.seen || item.pending === "notice") return mode === "wake";
  if (item.kind !== "message" || item.planning) return true;
  // A wake preference can start a turn but lets ongoing work finish. Following defaults to both modes.
  if (item.preference === "wait") return false;
  if (item.preference === "wake") return mode !== "steer";
  return item.preference === "steer" || !!item.follow || !!item.direct;
}

function compose(store: Store, actor: Extract<ActiveActor, { kind: "agent" }>, item: PendingItem,
  versions: NonNullable<ReturnType<typeof unseenVersion>>[]): Omit<DeliveryItem, "text"> & { content: DeliveryContent } {
  const id = store.ids();
  const { thread, number } = item;
  const needsReply = item.kind === "message" && item.obligation !== null;
  const origin = item.task && store.db.prepare("SELECT decision FROM tasks WHERE id = ?").get(item.task)?.decision;
  const decision = item.decision ?? (typeof origin === "string" ? origin : null);
  const updates = [decision ? unseenVersion(store, actor.id, "decision", decision) : undefined,
    item.task ? unseenVersion(store, actor.id, "task", item.task) : undefined]
    .filter(update => update !== undefined).filter(update => !versions.some(v => v.version === update.version));
  versions.push(...updates);
  if (item.kind === "goal") {
    const members = roster(store);
    const name = members.find(m => m.id === actor.id)!.displayName;
    const peers = members.filter(m => m.id !== actor.id).map(m => m.displayName);
    return { id, kind: "notice", thread, number, sender: null, fromUser: false, needsReply,
      content: { kind: "kickoff", name, peers, goal: item.summary! },
      ...(item.decision && { kickoff: item.decision }) };
  }
  if (item.kind === "message" && item.pending === "item") {
    const sender = item.sender, fromUser = item.sender_id === null;
    const refs = readableRefs(store, actor, item.refs!, item.file_origin);
    return { id, kind: "message", thread, number, sender, fromUser, needsReply,
      content: { kind: "message", thread: thread!, number: number!, sender, fromUser, needsReply, refs, body: item.text! } };
  }
  let summary = item.summary!;
  if (item.pending === "notice") {
    summary = item.kind === "message" ? `still open: reply to ${item.sender} in #${thread} (#${number}).` :
      item.kind === "offer" || item.kind === "decision.approval" ? `still open: ${summary}` : `still open: vote on ${item.decision}.`;
  }
  return { id, kind: "notice", thread, number, sender: null, fromUser: false, needsReply,
    ...(item.kind === "assignment" && item.task && { assignment: { task: item.task, notice: item.id } }),
    ...(item.kind === "review.available" && { reviewOffer: item.id }),
    content: { kind: "notice", text: summary,
      details: updates.length ? JSON.stringify(updates.map(update => sharedItem(store, update))) : undefined } };
}

/** Commit text, receipts and seen together. The host may acknowledge the outbox before reporting a turn. */
function deliver(store: Store, agent: string, mode: DeliveryMode, rows: PendingItem[], turn: { id: number; observedKind: TurnKind } | undefined): void {
  if (store.canDeliver && !store.canDeliver(mode, turn?.observedKind)) return;
  const role = findParticipant(store, agent)!.role;
  const versions: NonNullable<ReturnType<typeof unseenVersion>>[] = [];
  const batches = rows.map(row => {
    const from = versions.length;
    return { item: compose(store, { kind: "agent", id: agent, role }, row, versions), from, to: versions.length };
  });
  const items = batches.map(({ item: { content, ...item } }) => ({ ...item, text: renderDelivery(content) }));
  const dispatchId = store.ids();
  const receipt = store.db.prepare("INSERT INTO delivery_items (id, dispatch_id, item, mode, form, versions) VALUES (?, ?, ?, ?, ?, ?)");
  const seen = store.db.prepare("UPDATE inbox SET seen = 1, pending = NULL WHERE id = ?");
  rows.forEach((row, index) => {
    const batch = batches[index]!;
    receipt.run(batch.item.id, dispatchId, row.id, mode, row.pending, JSON.stringify(versions.slice(batch.from, batch.to)));
    seen.run(row.id);
  });
  store.emit("deliver", { agent, mode, items, dispatchId, goalId: currentGoal(store).decisionId });
}

export function flushDeliveries(store: Store): void {
  for (const [agent, reason] of store.deliveryChecks) {
    const presence = getPresence(store, agent);
    const done = store.db.prepare("SELECT 1 FROM goal WHERE state = 'done'").get();
    if (done || presence === "blocked" || presence === "held" || presence === "offline") {
      cancelTimer(store, wakeTimer, agent);
      continue;
    }
    const turn = store.db.prepare("SELECT id, kind, coalesce(observed_kind, kind) AS observedKind FROM turns WHERE agent = ? AND outcome IS NULL AND discarded = 0")
      .get(agent) as { id: number; kind: TurnKind; observedKind: TurnKind } | undefined;
    const mode = turn?.kind === "private" ? "queue" : presence === "working" ? "steer" : "wake";
    const pending = pendingItems(store, agent);
    if (!pending.some(row => triggers(row, mode))) {
      cancelTimer(store, wakeTimer, agent);
      continue;
    }
    if (mode === "wake" && reason !== "due") {
      store.db.prepare(`
        INSERT INTO timers (kind, subject, remaining_ms) VALUES (?, ?, ?)
        ON CONFLICT (kind, subject) DO UPDATE SET remaining_ms = excluded.remaining_ms WHERE ?
      `).run(wakeTimer, agent, quietMs, Number(reason === "arrival"));
      continue;
    }
    cancelTimer(store, wakeTimer, agent);
    // A queued private-turn delivery will also start a turn. Include its discussion and open notices.
    const rows = mode === "steer" ? pending.filter(row => triggers(row, mode) || row.kind === "interrupt.actions") : pending;
    deliver(store, agent, mode, rows, turn);
  }
}

/** Preserve a running quiet window on reopen. */
export function resumeDeliveries(store: Store): void {
  for (const { agent } of store.db.prepare("SELECT DISTINCT agent FROM actionable_inbox WHERE pending IS NOT NULL AND release = 'ready' ORDER BY agent").all()) {
    store.checkDelivery(agent as string);
  }
  flushDeliveries(store);
}

export const deliveryTimers = {
  [wakeTimer]: (store: Store, agent: string) => store.checkDelivery(agent, "due"),
  "attention.retry"(store: Store, agent: string) {
    store.db.prepare("UPDATE inbox SET release = 'ready' WHERE agent = ? AND release = 'backoff'").run(agent);
    store.checkDelivery(agent, "due");
  },
};
