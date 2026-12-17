import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DISCOVERY_FILE_NAME, DiscoveryFile, WorkerEndpoint } from "@terret/protocol";

export const discoveryPath = (dataDir: string) => join(dataDir, DISCOVERY_FILE_NAME);

export const workerPath = (dataDir: string) => join(dataDir, "terret-terminal-worker.json");
export const workerLockPath = (dataDir: string) => join(dataDir, "terret-terminal-worker.lock");
export function lockTerminalHost(dataDir: string): DatabaseSync | undefined {
  const lock = new DatabaseSync(workerLockPath(dataDir));
  try {
    lock.exec("BEGIN EXCLUSIVE");
    return lock;
  } catch (err) {
    lock.close();
    if ((err as { errcode?: number }).errcode !== 5) throw err;
  }
}

export function readWorker(dataDir: string): WorkerEndpoint | undefined {
  try {
    return WorkerEndpoint.parse(JSON.parse(readFileSync(workerPath(dataDir), "utf8")));
  } catch {
    return undefined;
  }
}

export function readDiscovery(dataDir: string): DiscoveryFile | undefined {
  try {
    return DiscoveryFile.parse(JSON.parse(readFileSync(discoveryPath(dataDir), "utf8")));
  } catch {
    return undefined;
  }
}

/** Atomic write so a client never reads a half-written file. */
export function writeDiscovery(dataDir: string, info: DiscoveryFile): void {
  const file = discoveryPath(dataDir);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(info, null, 2));
  renameSync(tmp, file);
}

/** Removes the file only if it still describes this process. */
export function removeDiscovery(dataDir: string, pid: number): void {
  if (readDiscovery(dataDir)?.pid === pid) rmSync(discoveryPath(dataDir), { force: true });
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means it exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
