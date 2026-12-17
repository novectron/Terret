import { emptyView, Item, type SessionSummary } from "@terret/protocol";
import { expect, it } from "vitest";
import { findMessages, indexChange, indexTurns, pageStart, pagedSnapshot } from "../src/session-pages.ts";

const row = (i: number, turnId: string | null): Item => ({ kind: "notice", id: String(i), turnId, level: "info",
  text: "Notice", startedAt: null, completedAt: null, status: "completed" });

it("finds replies and plans outside the snapshot page and marks steers separately", () => {
  const items = [
    Item.parse({ ...row(0, "t"), kind: "user_message", input: [{ type: "text", text: "Original" }] }),
    Item.parse({ ...row(1, "t"), kind: "user_message", input: [{ type: "text", text: "Follow up" }] }),
    Item.parse({ ...row(2, "t"), kind: "assistant_message", text: "A match in an early reply" }),
    Item.parse({ ...row(3, "t"), kind: "plan", text: "The matching plan" }),
    Item.parse({ ...row(4, "t"), kind: "user_message", origin: "fabric", input: [{ type: "text", text: "Delivery" }] }),
    ...Array.from({ length: 110 }, (_, i) => row(i + 5, "last")),
  ];
  expect(findMessages(items, "").map(m => m.id)).toEqual(["0", "1"]);
  expect(findMessages(items, "MATCH").map(m => m.position)).toEqual([2, 3]);
});

it("finds visible Markdown across emphasis and uses the attachment label in results and the rail", () => {
  const items = [
    Item.parse({ ...row(0, "t"), kind: "user_message", input: [{ type: "text", text: "[Please **review**](https://example.test/hidden)" },
      { type: "image", path: "data:image/png;base64,privatebytes" }] }),
    Item.parse({ ...row(1, "t"), kind: "assistant_message", text: "The **quick** check passed.\n\nNext paragraph." }),
  ];
  const reply = { id: "1", position: 1, preview: "The quick check passed. Next paragraph." };
  expect(findMessages(items, "quick check")).toEqual([reply]);
  expect(findMessages(items, "passed.   next")).toEqual([reply]);
  expect(findMessages(items, "review image")).toEqual([{ id: "0", position: 0, preview: "Please review Image" }]);
  expect(findMessages(items, "")[0]?.preview).toBe("Please review Image");
  expect(findMessages(items, "privatebytes")).toEqual([]);
  expect(findMessages(items, "hidden")).toEqual([]);
});

it("keeps oversized and interleaved turns intact and pages turnless notices", () => {
  const items = Array.from({ length: 240 }, (_, i) => row(i, i < 10 ? "previous" : i < 138 || i === 150 ? "long" : null));
  expect(pageStart(items, items.length)).toBe(10);
  expect(pageStart(items, 10)).toBe(0);
  expect(pageStart([], 0)).toBe(0);
  expect(pageStart(items.map(i => ({ ...i, turnId: null } as Item)), items.length)).toBe(140);
});

it("keeps the opening input, document budgets and CLI availability across pages without changing the full view", () => {
  const view = emptyView({ model: null, effort: null, mode: "ask", planMode: false });
  view.items = [{ ...row(0, "first"), kind: "user_message", input: [{ type: "file", path: "a.ts" }], documentUsage: { bytes: 123, pages: null } },
    { ...row(1, "first"), kind: "user_message", input: [{ type: "text", text: "Steer" }] },
    { ...row(2, "first"), kind: "assistant_message", text: "Old reply" },
    ...Array.from({ length: 100 }, (_, i) => row(i + 3, "last"))] as Item[];
  const snap = pagedSnapshot({ harness: "codex" } as SessionSummary, view, 1, false, indexTurns(view.items));
  expect(snap.history.turns[0]).toMatchObject({ first: 0, prompt: [{ type: "file", path: "a.ts" }], forkAfter: true });
  expect(snap.history.facts).toEqual({ hasReply: true, hasModelPrompt: true, documentBytes: 123, documentPages: null });
  expect(snap.start).toBe(3);
  expect(view.items).toHaveLength(103);
});

it("sends only changed marker fields over 100 tool starts after a 1 MiB prompt", () => {
  const items: Item[] = [], turns = indexTurns(items);
  function append(item: Item) {
    items.push(item);
    return indexChange(turns, false, items, undefined, items.length - 1);
  }
  const prompt = Item.parse({ ...row(0, "one"), kind: "user_message", input: [{ type: "text", text: "x".repeat(1024 * 1024) }] });
  expect(append(prompt)?.turns?.[0]?.prompt).toBe((prompt as Extract<Item, { kind: "user_message" }>).input);
  expect(append(Item.parse({ ...row(1, "one"), kind: "assistant_message", text: "Checking" }))?.turns)
    .toEqual([{ turnId: "one", forkAfter: true }]);
  let bytes = 0;
  for (let i = 2; i < 102; i++) {
    const item = Item.parse({ ...row(i, "one"), kind: "tool", name: "Read", tool: "read", title: "Read file", status: "in_progress" });
    const history = append(item);
    expect(history).toEqual(i === 2 ? { turns: [{ turnId: "one", forkAfter: false }] } : undefined);
    bytes += Buffer.byteLength(JSON.stringify({ sessionId: "s", seq: i, position: i, event: { type: "item.started", item }, history }));
  }
  expect(bytes).toBeLessThan(40_000);
});

it("indexes review paths on unloaded steers and imported prompts, and replaces only the edited message's references", () => {
  const prompt = (id: number, turn: string | null, input: Extract<Item, { kind: "user_message" }>["input"]) =>
    Item.parse({ ...row(id, turn), kind: "user_message", input });
  const review = { id: "chip", paths: ["one → two.ts"] };
  const imported = prompt(2, null, [{ type: "text", text: "Please fix these.\nReview comment on old name.ts:4 → new name.ts:9\n> old 4: example\n" +
    "Review comment on résumé.ts:3–7 (after)\n> 3: yes\nReview comment on b.ts:2 (before)\n> 2: no" }]);
  const items = [prompt(0, "first", [{ type: "text", text: "Start" }]), prompt(1, "first", [{ type: "text", text: "Check this", review }]),
    imported, ...Array.from({ length: 100 }, (_, i) => row(i + 3, "last"))];
  const turns = indexTurns(items);
  const view = { ...emptyView({ model: null, effort: null, mode: "ask", planMode: false }), items };
  const snap = pagedSnapshot({ harness: "claude" } as SessionSummary, view, 1, true, turns);
  expect(snap.start).toBe(3);
  expect(snap.history.reviews).toEqual({ "1": [review], "2": [{ paths: ["old name.ts", "new name.ts", "résumé.ts", "b.ts"] }] });
  items[2] = prompt(2, null, [{ type: "text", text: "Revised without a review" }]);
  expect(indexChange(turns, true, items, imported, 2)?.reviews).toEqual({ "2": [] });
});

it("counts a saved question as a reply on subscription and on its first live event", () => {
  const question = Item.parse({ ...row(0, "one"), kind: "question", delivery: "answered", questions: [] });
  const items = [question], view = { ...emptyView({ model: null, effort: null, mode: "ask", planMode: false }), items };
  expect(pagedSnapshot({ harness: "codex" } as SessionSummary, view, 1, false, indexTurns(view.items)).history.facts.hasReply).toBe(true);
  expect(indexChange(indexTurns([]), false, items, undefined, 0)?.facts?.hasReply).toBe(true);
});
