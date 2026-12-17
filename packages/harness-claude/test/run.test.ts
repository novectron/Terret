import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { killProcessTree } from "@terret/platform";
import { expect, it, vi } from "vitest";
import { ClaudeRun } from "../src/run.ts";
import { FakeQuery } from "./fake-query.ts";

vi.mock("node:child_process", { spy: true });
vi.mock("@terret/platform", { spy: true });

it("waits for stderr to close and terminates every CLI process still running at shutdown", async () => {
  vi.useFakeTimers();
  const child = (pid: number) => Object.assign(new EventEmitter(), { pid, exitCode: null, signalCode: null, stderr: new PassThrough() });
  const first = child(5001), second = child(5002), retired = child(5003);
  vi.mocked(spawn).mockReturnValueOnce(first as never).mockReturnValueOnce(second as never).mockReturnValueOnce(retired as never);
  vi.mocked(killProcessTree).mockImplementation(() => {});
  try {
    const run = new ClaudeRun();
    const options = { command: "claude.exe", args: [], cwd: ".", env: {}, signal: new AbortController().signal };
    const stderr = vi.fn();
    const log = vi.fn();
    for (let index = 0; index < 3; index++) run.spawn(options, stderr, log);
    retired.emit("exit", 2, null);
    retired.stderr.write("last diagnostic");
    expect(stderr).toHaveBeenCalledWith("last diagnostic");
    expect(log.mock.calls).toEqual([["warn", "Claude Code process exited unsuccessfully", { code: 2, signal: null }]]);
    run.q = new FakeQuery(run.input, {}, []);
    const close = vi.spyOn(run.q, "close");
    const finished = vi.fn();
    const exit = run.closeQuery().then(finished);
    void run.closeQuery();
    expect(close).toHaveBeenCalledOnce();
    retired.emit("close");
    await vi.advanceTimersByTimeAsync(4000);
    expect(vi.mocked(killProcessTree).mock.calls).toEqual([[5001], [5002]]);
    first.emit("close");
    await Promise.resolve();
    expect(finished).not.toHaveBeenCalled();
    second.emit("close");
    await exit;
    expect(run.hasRunningProcesses).toBe(false);
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
