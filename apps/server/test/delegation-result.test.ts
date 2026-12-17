import type { Item } from "@terret/protocol";
import { expect, it } from "vitest";
import { lastTurnResult } from "../src/delegation-result.ts";

const row = { turnId: "turn", status: "completed", startedAt: null, completedAt: null } as const;

it("selects the last normalized answer, review or plan in transcript order", () => {
  const plan: Item = { ...row, kind: "plan", id: "plan", text: "Proposed plan" };
  const review: Item = { ...row, kind: "notice", id: "review", text: "Review findings", level: "info", reviewFindings: true };
  const answer: Item = { ...row, kind: "assistant_message", messageId: "answer", id: "first", text: "First finding" };
  const second: Item = { ...answer, id: "second", text: "Second finding" };
  expect(lastTurnResult([plan, review, answer, second])).toBe("First finding\n\nSecond finding");
  expect(lastTurnResult([answer, review, plan])).toBe("Proposed plan");
  expect(lastTurnResult([answer, plan, review])).toBe("Review findings");
});

it("skips drafts, rejected plans and the plans they superseded", () => {
  const plan: Item = { ...row, kind: "plan", id: "old-plan", text: "Older proposal" };
  const draft: Item = { ...row, kind: "assistant_message", id: "draft", text: "Still looking", finalAnswer: false };
  expect(lastTurnResult([plan, { ...plan, id: "rejected", status: "declined" }, draft])).toBeUndefined();
  expect(lastTurnResult([{ ...plan, status: "in_progress" }, draft])).toBeUndefined();
  expect(lastTurnResult([plan, { ...plan, id: "empty", text: "" }, draft])).toBe(plan.text);
});
