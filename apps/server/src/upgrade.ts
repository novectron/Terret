import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { migrateTeam } from "@terret/acf-core";
import { APP_VERSION } from "@terret/protocol";
import { reclaimUnusedAttachments, Store } from "@terret/store";
import { checkDataFolder, createBackup, listBackups, lockBackups, mainFile, pruneBackups, restoreMarker, upgradeMarker, versionKey } from "@terret/store/backups";

export { UnknownMigrationError } from "@terret/store/backups";
export class MigrationError extends Error {}
declare const __TEST_MIGRATIONS__: boolean;

/** Called with the data lock held. Inspect even teams the host will never open this run. */
export async function openDataFolder(dir: string): Promise<Store> {
  const snapshots = lockBackups(dir);
  try { return await upgrade(dir); }
  finally { snapshots.close(); }
}

async function upgrade(dir: string) {
  if (existsSync(join(dir, restoreMarker))) throw new Error("Restore was interrupted. Choose a backup to finish restoring.");
  const file = join(dir, mainFile);
  const { version, schema, pendingMain, teams, pendingTeams } = checkDataFolder(dir);
  const inject = typeof __TEST_MIGRATIONS__ !== "undefined" && __TEST_MIGRATIONS__ && process.env.TERRET_FAIL_MIGRATION === "1";
  const upgrading = version !== APP_VERSION || pendingMain || pendingTeams.length > 0 || inject;
  const marker = join(dir, upgradeMarker);
  if (upgrading && (existsSync(file) || teams.length || existsSync(join(dir, "attachments")))) {
    // A retry after one database committed still needs the original, whole-folder snapshot.
    const previous = existsSync(marker) && readFileSync(marker, "utf8");
    if (!previous || !listBackups(dir).some(item => item.name === previous)) {
      if (existsSync(file) && !pendingMain && schema > 0) {
        const db = new DatabaseSync(file, { readOnly: true });
        try { reclaimUnusedAttachments(dir, db); } catch {} finally { db.close(); }
      }
      writeFileSync(marker, await createBackup(dir));
    }
  }
  let store: Store | undefined;
  try {
    store = Store.open(file, store => {
      if (inject) throw new Error("Injected migration failure");
      if (version !== APP_VERSION) store.setJson(versionKey, APP_VERSION);
    });
    // A team that commits a new schema must always have its writer recorded in the main store.
    for (const team of pendingTeams) migrateTeam(join(dir, team));
  } catch (err) {
    store?.close();
    throw new MigrationError(`Migration failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  try {
    rmSync(marker, { force: true });
    pruneBackups(dir);
    return store;
  } catch (err) {
    store.close();
    throw err;
  }
}
