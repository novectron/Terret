import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { migrateTeam, teamMigrations } from "@terret/acf-core";
import { APP_VERSION } from "@terret/protocol";
import { migrations, reclaimUnusedAttachments, Store } from "@terret/store";
import { createBackup, inspectDatabase, mainFile, pruneBackups, restoreMarker, teamFiles, upgradeMarker, versionKey } from "@terret/store/backups";

export class UnknownMigrationError extends Error {}
export class MigrationError extends Error {}
declare const __TEST_MIGRATIONS__: boolean;

/** Called with the data lock held. Inspect even teams the host will never open this run. */
export async function openDataFolder(dir: string): Promise<Store> {
  if (existsSync(join(dir, restoreMarker))) throw new Error("Restore was interrupted. Choose a backup to finish restoring.");
  const file = join(dir, mainFile);
  const main = inspectDatabase(file);
  const teams = teamFiles(dir);
  const pendingTeams: string[] = [];
  const pending = (name: string, ids: number[], known: readonly { id: number }[]) => {
    const unknown = ids.find(id => !known.some(migration => migration.id === id));
    if (unknown !== undefined) throw new UnknownMigrationError(
      `${name} contains unknown migration ${unknown}. This data folder was written by Terret ${main.version}.`);
    return known.some(migration => !ids.includes(migration.id));
  };
  const pendingMain = pending(mainFile, main.ids, migrations);
  for (const team of teams) {
    const path = join(dir, team);
    if (pending(team, inspectDatabase(path).ids, teamMigrations)) pendingTeams.push(path);
  }
  const inject = typeof __TEST_MIGRATIONS__ !== "undefined" && __TEST_MIGRATIONS__ && process.env.TERRET_FAIL_MIGRATION === "1";
  const upgrading = main.version !== APP_VERSION || pendingMain || pendingTeams.length > 0 || inject;
  const marker = join(dir, upgradeMarker);
  if (upgrading && (existsSync(file) || teams.length || existsSync(join(dir, "attachments")))) {
    // A retry after one database committed still needs the original, whole-folder snapshot.
    const previous = existsSync(marker) && readFileSync(marker, "utf8");
    if (!previous || !existsSync(join(dir, "backups", previous))) {
      if (existsSync(file) && !pendingMain && main.ids.length > 0) {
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
      if (main.version !== APP_VERSION) store.setJson(versionKey, APP_VERSION);
    });
    // A team that commits a new schema must always have its writer recorded in the main store.
    for (const team of pendingTeams) migrateTeam(team);
  } catch (err) {
    store?.close();
    throw new MigrationError(`Migration failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  try {
    if (existsSync(marker)) {
      pruneBackups(dir);
      rmSync(marker);
    }
    return store;
  } catch (err) {
    store.close();
    throw err;
  }
}
