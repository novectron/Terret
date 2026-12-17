import { parentPort, workerData } from "node:worker_threads";
import { backupChoices, deleteBackup, restoreBackup, validateBackup } from "@terret/store/backups";

export type BackupJob = { action: "list" } | { action: "validate" | "restore" | "delete"; name: string };

async function run(dir: string, job: BackupJob) {
  switch (job.action) {
    case "list": return backupChoices(dir);
    case "validate": return validateBackup(dir, job.name);
    case "restore": return restoreBackup(dir, job.name);
    case "delete": return deleteBackup(dir, job.name);
  }
}

parentPort!.postMessage(await run(workerData.dir, workerData.job));
