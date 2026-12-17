import { resolve } from "node:path";
import { expect, it } from "vitest";
import { CodexActiveWork } from "../src/active-work.ts";
import { FakeCodex, thread, turn } from "./fake-codex.ts";

it("displays daemon threads and their terminal output, with targeted termination", async () => {
  const fake = new FakeCodex(), cwd = resolve("work"), id = "019617fa-6a98-7000-a4e8-a1aa22255a02";
  fake.on("thread/loaded/list", () => ({ data: [id, id], nextCursor: null }));
  fake.on("thread/read", ({ includeTurns }) => ({ thread: { ...thread(id, cwd), name: "Local Codex",
    historyMode: "legacy", status: { type: "active", activeFlags: [] },
    turns: includeTurns ? [turn("running", "inProgress", { items: [
      { id: "item", type: "commandExecution", aggregatedOutput: "Live output" },
    ] })] : [] } }));
  fake.on("thread/backgroundTerminals/list", () => ({ data: [{ processId: "1", itemId: "item", command: "test", cwd }], nextCursor: null }));
  fake.on("thread/backgroundTerminals/terminate", () => ({ terminated: true }));
  const active = new CodexActiveWork(() => fake.connector, { executable: "codex", args: ["resume", "--remote", "unix://"] });
  const rows = await active.list(cwd);
  expect(rows).toMatchObject([
    { nativeId: id, kind: "session", title: "Local Codex", attach: true },
    { nativeId: "1", ownerId: id, kind: "terminal", logs: true, stop: true },
  ]);
  expect(active.attach(rows[0]!)).toEqual({ executable: "codex", args: ["resume", "--remote", "unix://", id] });
  expect(await active.logs(rows[1]!, cwd)).toBe("Live output");
  await active.stop(rows[1]!, cwd);
  expect(fake.calls("thread/backgroundTerminals/terminate").at(-1)).toEqual({ threadId: id, processId: "1" });
  expect(fake.calls("thread/backgroundTerminals/clean")).toEqual([]);
  expect(fake.calls("thread/start")).toEqual([]);
});

it("queries terminal inventory for a reachable child on the local daemon", async () => {
  const fake = new FakeCodex(), cwd = resolve("work"), id = "child";
  fake.on("thread/loaded/list", () => ({ data: [id], nextCursor: null }));
  fake.on("thread/read", () => ({ thread: { ...thread(id, cwd), source: { subAgent: "review" }, canAcceptDirectInput: false,
    historyMode: "legacy", status: { type: "active", activeFlags: [] } } }));
  fake.on("thread/backgroundTerminals/list", () => ({ data: [{ processId: "1", itemId: "item", command: "test", cwd }], nextCursor: null }));
  const active = new CodexActiveWork(() => fake.connector);
  expect(await active.list(cwd)).toMatchObject([
    { nativeId: id, kind: "subagent", attach: false },
    { nativeId: "1", ownerId: id, kind: "terminal" },
  ]);
  expect(fake.calls("thread/backgroundTerminals/list")).toMatchObject([{ threadId: id }]);
});
