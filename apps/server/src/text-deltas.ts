import type { SessionEvent } from "@terret/protocol";

type Delta = Extract<SessionEvent, { type: "item.delta" }>;

/** Flush before a lifecycle event so a completed item always supersedes its last delta. */
export function textDeltas(deliver: (event: SessionEvent) => void) {
  const pending = new Map<string, { childId?: string; event: Delta }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    for (const { childId, event } of pending.values()) deliver(childId === undefined ? event : { type: "child.item", childId, event });
    pending.clear();
  }
  return { flush, push(message: SessionEvent) {
    const event = message.type === "child.item" ? message.event : message;
    if (event.type !== "item.delta") return false;
    const childId = message.type === "child.item" ? message.childId : undefined;
    const key = JSON.stringify([childId, event.itemId, event.field, event.contentIndex ?? 0]);
    const buffered = pending.get(key);
    if (buffered) buffered.event.delta += event.delta;
    else pending.set(key, { childId, event: { ...event } });
    timer ??= setTimeout(flush, 50);
    return true;
  } };
}
