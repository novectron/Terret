import { expect, it } from "vitest";
import { Methods, SessionSettings } from "../src/index.ts";

it("reads effort metadata and rejects effort metadata in patches", () => {
  const base = { model: "gpt-test", effort: null, mode: "ask", planMode: false };
  const effortInfo = { override: null, effective: "max", inherited: { value: "max", source: "user" }, recommended: "low" };
  expect(SessionSettings.parse(base)).toEqual(base);
  expect(SessionSettings.parse({ ...base, effortInfo })).toEqual({ ...base, effortInfo });
  const method = Methods["session.updateSettings"];
  expect(method.params.safeParse({ sessionId: "id", patch: { effort: "low" } }).success).toBe(true);
  expect(method.params.safeParse({ sessionId: "id", patch: { effortInfo } }).success).toBe(false);
  expect(method.params.safeParse({ sessionId: "id", patch: { appliedModel: "other" } }).success).toBe(false);
  expect(method.params.safeParse({ sessionId: "id", patch: { suspendedControls: { effort: "high" } } }).success).toBe(true);
});
