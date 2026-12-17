import type { SessionEvent } from "@terret/protocol";
import { expect, it, vi } from "vitest";
import { textDeltas } from "../src/text-deltas.ts";

it("batches each item's field and child independently for 50 ms and flushes before completion", () => {
  vi.useFakeTimers();
  try {
    const delivered: SessionEvent[] = [];
    const batch = textDeltas(e => delivered.push(e));
    const delta = (itemId: string, delta: string) => ({ type: "item.delta", itemId, field: "text", delta } as const);
    batch.push(delta("a", "one")); batch.push(delta("b", "two"));
    batch.push({ type: "child.item", childId: "child", event: delta("a", "sub") });
    vi.advanceTimersByTime(49);
    expect(delivered).toEqual([]);
    batch.push(delta("a", " three"));
    vi.advanceTimersByTime(1);
    expect(delivered).toEqual([delta("a", "one three"), delta("b", "two"), { type: "child.item", childId: "child", event: delta("a", "sub") }]);
    batch.push(delta("b", " end"));
    expect(batch.push({ type: "turn.completed", outcome: "completed", turnId: "t", error: null, durationMs: 50 })).toBe(false);
    batch.flush(); vi.advanceTimersByTime(100);
    expect(delivered.slice(3)).toEqual([delta("b", " end")]);
  } finally { vi.useRealTimers(); }
});
