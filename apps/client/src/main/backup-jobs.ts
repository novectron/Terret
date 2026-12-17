import { extname, join } from "node:path";
import { Worker } from "node:worker_threads";
import type { BackupChoice } from "../shared/bridge.ts";
import type { BackupJob } from "./backup-worker.ts";

// A snapshot can contain the entire transcript history. Keep SQLite and file scans off the desktop event loop.
export function backupJob(dir: string, job: { action: "list" }): Promise<BackupChoice[]>;
export function backupJob(dir: string, job: { action: "validate"; name: string }): Promise<Omit<BackupChoice, "protected" | "problem">>;
export function backupJob(dir: string, job: { action: "restore" | "delete"; name: string }): Promise<void>;
export function backupJob(dir: string, job: BackupJob) {
  return new Promise<unknown>((resolve, reject) => {
    const script = join(import.meta.dirname, "backup-worker" + extname(import.meta.filename));
    const worker = new Worker(script, { workerData: { dir, job } });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => reject(new Error("Backup worker exited without a result.")));
  });
}
