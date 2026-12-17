import { rmSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { ErrorCode, RpcError } from "@terret/protocol";
import { isProcessAlive, lockTerminalHost, readWorker, workerLockPath, workerPath } from "./discovery.ts";
import type { TerminalManager } from "./terminals.ts";

function verifyReleased(dir: string) {
  // Discovery alone cannot prove that a worker in startup or teardown is gone.
  const lock = lockTerminalHost(dir);
  if (!lock) throw new RpcError(ErrorCode.Conflict, "The terminal worker still owns its lock.");
  try {
    const endpoint = readWorker(dir);
    if (endpoint && isProcessAlive(endpoint.pid))
      throw new RpcError(ErrorCode.Conflict, "Another terminal worker is running.");
    rmSync(workerPath(dir), { force: true });
  } finally { lock.close(); }
  rmSync(workerLockPath(dir), { force: true });
}

/** Called under the server's update lock after admission. Never start or force-kill a worker. */
export async function shutdownTerminalsForUpdate(terminals: TerminalManager): Promise<void> {
  let waitingForExit = false;
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new RpcError(ErrorCode.Conflict, waitingForExit
      ? "The terminal worker is still running." : "Timed out waiting for the terminal worker to shut down.")), 12_000);
  });
  try {
    const { dir, pid } = await Promise.race([terminals.stopForUpdate(), timeout]);
    waitingForExit = true;
    while (pid && isProcessAlive(pid)) await Promise.race([delay(50), timeout]);
    verifyReleased(dir);
  } finally { clearTimeout(timer!); }
}
