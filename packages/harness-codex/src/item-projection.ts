import { applyItemDelta, type Item, type SessionEvent } from "@terret/protocol";
import type { ServerNotification } from "./generated/protocol.ts";
import { mapChanges, mapPlan } from "./mapping.ts";

type ItemEvent = Extract<SessionEvent, { type: "item.started" | "item.updated" | "item.delta" }>;

/** Empty item frames can follow deltas; a populated snapshot can still revise the text. */
export function keepItemText(item: Item, previous: Item | undefined): Item {
  return previous?.kind === item.kind && "text" in previous && "text" in item && !item.text.trim()
    ? { ...item, text: previous.text } : item;
}

export function* openTurnItems(items: Iterable<Item>, turnId: string) {
  for (const item of items) if (item.turnId === turnId && item.status === "in_progress") yield item;
}

export function projectItemUpdate(n: ServerNotification, turnId: string | null, items: Map<string, Item>, emit: (event: ItemEvent) => void, child = false) {
  function delta(itemId: string, field: "text" | "output" | "rawContent", delta: string, contentIndex?: number): void {
    const item = items.get(itemId);
    if (!item || (item.status !== "in_progress" && (child || item.kind === "assistant_message"))) return;
    const event = { type: "item.delta" as const, itemId, field, delta, ...(contentIndex !== undefined && { contentIndex }) };
    items.set(itemId, applyItemDelta(item, event));
    emit(event);
  }

  switch (n.method) {
    case "item/agentMessage/delta":
    case "item/plan/delta":
    case "item/reasoning/summaryTextDelta":
      return delta(n.params.itemId, "text", n.params.delta);
    case "item/reasoning/summaryPartAdded":
      if (n.params.summaryIndex === 0) return;
      return delta(n.params.itemId, "text", "\n\n");
    case "item/reasoning/textDelta":
      return delta(n.params.itemId, "rawContent", n.params.delta, n.params.contentIndex);
    case "item/mcpToolCall/progress": {
      // Codex shows the server's latest progress message under a running MCP call.
      const existing = items.get(n.params.itemId);
      if (existing?.kind !== "tool") return;
      const updated: Item = { ...existing, output: n.params.message };
      items.set(updated.id, updated);
      emit({ type: "item.updated", item: updated });
      return;
    }
    case "item/commandExecution/outputDelta":
      return delta(n.params.itemId, "output", n.params.delta);
    case "item/fileChange/patchUpdated": {
      const existing = items.get(n.params.itemId);
      if (existing?.kind === "tool") {
        const updated: Item = { ...existing, changes: mapChanges(n.params.changes) };
        items.set(updated.id, updated);
        emit({ type: "item.updated", item: updated });
      }
      return;
    }
    case "turn/plan/updated": {
      const id = `todo-${turnId ?? "thread"}`;
      const item: Item = {
        id,
        turnId,
        kind: "todo",
        status: "in_progress",
        startedAt: null,
        completedAt: null,
        explanation: n.params.explanation,
        entries: mapPlan(n.params.plan),
      };
      const known = items.has(id);
      items.set(id, item);
      emit({ type: known || child ? "item.updated" : "item.started", item });
      return;
    }
  }
}
