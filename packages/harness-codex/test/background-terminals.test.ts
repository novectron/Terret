import { expect, it, vi } from "vitest";
import { BackgroundTerminals } from "../src/background-terminals.ts";
import { connect } from "../src/connection.ts";
import { FakeCodex } from "./fake-codex.ts";

it("keeps the last confirmed terminal across a failed poll and retries", async () => {
  vi.useFakeTimers();
  const fake = new FakeCodex();
  const { rpc } = await connect(fake.connector);
  const save = vi.fn();
  const inventory = new BackgroundTerminals(rpc, "thread", save);
  try {
    const terminal = { processId: "proc", itemId: "cmd", cwd: "C:/work", command: "watch" };
    fake.on("thread/backgroundTerminals/list", () => ({ data: [terminal], nextCursor: null }));
    await inventory.refresh();
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ processId: "proc", status: "in_progress" }));

    fake.on("thread/backgroundTerminals/list", () => { throw new Error("Temporary poll failure"); });
    await vi.advanceTimersByTimeAsync(3000);
    expect(save).toHaveBeenCalledTimes(1);

    fake.on("thread/backgroundTerminals/list", () => ({ data: [], nextCursor: null }));
    await vi.advanceTimersByTimeAsync(3000);
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ processId: "proc", status: "completed" }));
    expect(fake.calls("thread/backgroundTerminals/list")).toHaveLength(3);
  } finally {
    inventory.close();
    await rpc.close();
    vi.useRealTimers();
  }
});

it.each([false, true])("preserves interrupted status when the poll arrives after the stop receipt: %s", async pollAfterStop => {
  const fake = new FakeCodex();
  const { rpc } = await connect(fake.connector);
  const save = vi.fn(), notice = vi.fn();
  const inventory = new BackgroundTerminals(rpc, "thread", save);
  const terminal = { processId: "proc", itemId: "cmd", cwd: "C:/work", command: "watch" };
  try {
    fake.on("thread/backgroundTerminals/list", () => ({ data: [terminal], nextCursor: null }));
    await inventory.refresh();
    const id = save.mock.calls[0]![0].id;
    let acknowledgePoll!: () => void, acknowledgeStop!: () => void;
    fake.on("thread/backgroundTerminals/list", () => new Promise(resolve => {
      acknowledgePoll = () => resolve({ data: pollAfterStop ? [terminal] : [], nextCursor: null });
    }));
    fake.on("thread/backgroundTerminals/terminate", () => new Promise(resolve => {
      acknowledgeStop = () => resolve({ terminated: true });
    }));
    const poll = inventory.refresh();
    const stop = inventory.stop(id, "proc", notice);
    await vi.waitFor(() => expect(acknowledgeStop).toBeDefined());
    if (pollAfterStop) {
      acknowledgeStop();
      await stop;
      acknowledgePoll();
      await poll;
    } else {
      acknowledgePoll();
      await poll;
      expect(save).toHaveBeenCalledTimes(1);
      acknowledgeStop();
      await stop;
    }
    expect(save.mock.calls.map(([child]) => child.status)).toEqual(["in_progress", "interrupted"]);
    expect(notice).toHaveBeenCalledOnce();
  } finally {
    inventory.close();
    await rpc.close();
  }
});
