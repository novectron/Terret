import { expect, it, onTestFinished } from "vitest";
import { CodexHarness } from "../src/harness.ts";
import { FakeCodex } from "./fake-codex.ts";

async function setup() {
  const fake = new FakeCodex();
  const status = { ready: true, consolidatedThreads: 21 };
  fake.on("memory/status", () => ({ v2Ready: status.ready, v2ConsolidatedThreads: status.consolidatedThreads })).on("memory/reset", () => ({})).on("thread/memoryMode/set", () => ({}));
  const harness = new CodexHarness({ log: () => {} }, {
    connector: fake.connector,
  });
  const session = await harness.createSession({ cwd: "C:/fake", mode: "ask" });
  onTestFinished(() => session.close());
  return { fake, session, status };
}

it("probes without mutations, changes only this thread, and resets only on request", async () => {
  const { fake, session, status } = await setup();
  expect(await session.memory!({ kind: "status" })).toEqual({ ...status, canReset: true, canSetMode: true });
  expect(fake.calls("memory/status")).toEqual([{}]);
  expect(fake.calls("thread/memoryMode/set")).toEqual([]);
  expect(fake.calls("memory/reset")).toEqual([]);
  await session.memory!({ kind: "setMode", mode: "disabled" });
  expect(fake.calls("thread/memoryMode/set")).toEqual([{ threadId: "thr_1", mode: "disabled" }]);
  await session.memory!({ kind: "reset", confirmed: true });
  expect(fake.calls("memory/reset")).toEqual([undefined]);
});
