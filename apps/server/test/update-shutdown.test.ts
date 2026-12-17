import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { lockTerminalHost, workerLockPath, workerPath } from "../src/discovery.ts";
import { silentLogger } from "../src/log.ts";
import { TerminalManager } from "../src/terminals.ts";
import { shutdownTerminalsForUpdate } from "../src/update-shutdown.ts";

function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), "terret-shutdown-"));
  const terminals = new TerminalManager({
    dataDir, log: silentLogger, notifyClient() {}, prepareResume: vi.fn(), restoreResume() {}, onExit: vi.fn(),
  });
  onTestFinished(() => {
    vi.useRealTimers();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { dataDir, terminals };
}

it("does not launch a worker to shut down an empty or already stopped host", async () => {
  const { dataDir, terminals } = fixture();
  await shutdownTerminalsForUpdate(terminals);
  await shutdownTerminalsForUpdate(terminals);
  expect(existsSync(workerPath(dataDir))).toBe(false);
  expect(existsSync(workerLockPath(dataDir))).toBe(false);
});

it("blocks admission while a worker holds the lock without publishing discovery", async () => {
  const { dataDir, terminals } = fixture();
  const lock = lockTerminalHost(dataDir)!;
  try {
    expect(() => terminals.requireUpdateInventory()).toThrow("lock");
    await expect(shutdownTerminalsForUpdate(terminals)).rejects.toThrow("lock");
    expect(existsSync(workerLockPath(dataDir))).toBe(true);
  } finally { lock.close(); }
});

it("times out when the worker does not acknowledge the command", async () => {
  const { terminals } = fixture();
  vi.useFakeTimers();
  vi.spyOn(terminals, "stopForUpdate").mockReturnValue(new Promise(() => {}));
  const failed = expect(shutdownTerminalsForUpdate(terminals)).rejects.toThrow("Timed out");
  await vi.advanceTimersByTimeAsync(12_000);
  await failed;
});

it("requires verified process exit after an acknowledgment", async () => {
  const { dataDir, terminals } = fixture();
  vi.spyOn(terminals, "stopForUpdate").mockResolvedValue({ dir: dataDir, pid: process.pid });
  vi.useFakeTimers();
  const failed = expect(shutdownTerminalsForUpdate(terminals)).rejects.toThrow("still running");
  await vi.advanceTimersByTimeAsync(12_000);
  await failed;
});
