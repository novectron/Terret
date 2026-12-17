import { attachmentFolder } from "./attachments.ts";
import { randomUUID } from "node:crypto";
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { teamMigrations } from "@terret/acf-core";
import { checkInitialMigration, migrations } from "./migrations.ts";

export const mainFile = "state.sqlite3";
export const versionKey = "lastOpenedVersion";
export const restoreMarker = "restore-in-progress";
export function restoreGeneration(dir: string): string | undefined {
  const file = join(dir, "restore-generation");
  return existsSync(file) ? readFileSync(file, "utf8") : undefined;
}

export const upgradeMarker = "upgrade-backup";

export class AlreadyRunningError extends Error {}

/** The OS releases the exclusive transaction even when the owning process crashes. */
export function lockDataFolder(dir: string): DatabaseSync {
  mkdirSync(dir, { recursive: true });
  const lock = new DatabaseSync(join(dir, "terret-server.lock"));
  try {
    lock.exec("BEGIN EXCLUSIVE");
    return lock;
  } catch (err) {
    lock.close();
    if ((err as { errcode?: number }).errcode === 5) throw new AlreadyRunningError("Another process owns the Terret data folder.");
    throw err;
  }
}

export function teamFiles(dir: string): string[] {
  const teams = join(dir, "teams");
  return existsSync(teams) ? readdirSync(teams, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith(".sqlite")).map(entry => join("teams", entry.name)) : [];
}

export function inspectDatabase(file: string, readOnly = false) {
  return inspect(file, readOnly, basename(file) === mainFile);
}

function inspect(file: string, readOnly: boolean, checkHistory: boolean) {
  if (!existsSync(file)) return { ids: [] as number[], version: "unknown" };
  // SQLite may need to replay a hot journal left by a crashed writer.
  const db = new DatabaseSync(file, { readOnly });
  try {
    const has = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
    const hasMigrations = has.get("_migrations");
    if (hasMigrations && checkHistory) checkInitialMigration(db);
    const ids = hasMigrations ? db.prepare("SELECT id FROM _migrations").all().map(row => Number(row.id)) : [];
    const value = has.get("kv") && db.prepare("SELECT value FROM kv WHERE key = ?").get(versionKey)?.value;
    const version: unknown = typeof value === "string" ? JSON.parse(value) : undefined;
    return { ids, version: typeof version === "string" ? version : "unknown" };
  } finally {
    db.close();
  }
}

// Fixed-width UTC times sort across versions. Only completed Terret backups are selectable.
const backupName = /^([\w.+-]+)-(\d+)-(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z)$/;
export function listBackups(dir: string) {
  const root = join(dir, "backups");
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    const match = entry.isDirectory() && backupName.exec(entry.name);
    if (!match) return [];
    const time = match[3]!.replace(/T(\d\d)-(\d\d)-/, "T$1:$2:");
    const date = new Date(time);
    const schema = Number(match[2]);
    if (!Number.isSafeInteger(schema) || !Number.isFinite(+date) || date.toISOString() !== time) return [];
    return [{ name: entry.name, version: match[1]!, schema, time }];
  }).sort((a, b) => b.time.localeCompare(a.time));
}

export function validateBackup(dir: string, name: string): void {
  readBackup(dir, name);
}

const inventoryFile = "inventory.json";

function backupInventory(root: string) {
  const entries: { path: string; bytes: number | null }[] = [];
  function visit(path: string) {
    const fullPath = join(root, path);
    const stat = lstatSync(fullPath, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isDirectory()) {
      entries.push({ path, bytes: null });
      for (const name of readdirSync(fullPath).sort()) visit(path + "/" + name);
    } else if (stat.isFile()) {
      entries.push({ path, bytes: stat.size });
    } else {
      throw new Error(`The backup contains an unsupported entry: ${path}.`);
    }
  }
  for (const path of [mainFile, "teams", basename(attachmentFolder(root))]) visit(path);
  return entries;
}

function readBackup(dir: string, name: string) {
  const choice = listBackups(dir).find(item => item.name === name);
  if (!choice) throw new Error("Choose a completed backup from this data folder.");
  const source = join(dir, "backups", name);
  const entries = backupInventory(source);
  let captured: unknown;
  try {
    captured = JSON.parse(readFileSync(join(source, inventoryFile), "utf8"));
  } catch (err) {
    throw new Error("The backup file inventory is missing or unreadable.", { cause: err });
  }
  if (!isDeepStrictEqual(captured, entries)) throw new Error("The backup files or sizes do not match its inventory.");

  const main = inspectDatabase(join(source, mainFile), true);
  const expected = migrations.filter(migration => migration.id <= choice.schema).map(migration => migration.id);
  if (Math.max(0, ...main.ids) !== choice.schema || main.ids.length !== expected.length ||
      expected.some(id => !main.ids.includes(id))) {
    throw new Error("The backup database is missing or its migrations do not match the backup’s schema.");
  }
  for (const { path, bytes } of entries) {
    if (bytes === null || !/^teams\/[^/]+\.sqlite$/.test(path)) continue;
    const unknown = inspectDatabase(join(source, path), true).ids
      .find(id => !teamMigrations.some(migration => migration.id === id));
    if (unknown !== undefined) throw new Error(`${path} contains unknown migration ${unknown}.`);
  }
  return { source, entries };
}

function backupAttachments(source: string, destination: string) {
  const folder = attachmentFolder(source);
  if (existsSync(folder)) cpSync(folder, attachmentFolder(destination), { recursive: true });
}

async function writeBackup(dir: string, name: string, copy: (partial: string) => Promise<void>) {
  const root = join(dir, "backups");
  mkdirSync(root, { recursive: true });
  const partial = join(root, name + ".partial");
  mkdirSync(partial);
  try {
    await copy(partial);
    renameSync(partial, join(root, name));
    return name;
  } catch (err) {
    rmSync(partial, { recursive: true, force: true });
    throw err;
  }
}

export async function createBackup(dir: string, readOnly = false): Promise<string> {
  // A safety backup must also work when the current store cannot be opened by this build.
  const { version, ids } = inspect(join(dir, mainFile), readOnly, false);
  const root = join(dir, "backups");
  const prefix = version.replace(/[^\w.+-]/g, "_") + "-" + Math.max(0, ...ids) + "-";
  let name: string;
  let time = Date.now();
  do { name = prefix + new Date(time++).toISOString().replaceAll(":", "-"); }
  while (existsSync(join(root, name)) || existsSync(join(root, name + ".partial")));
  return writeBackup(dir, name, async partial => {
    for (const file of [mainFile, ...teamFiles(dir)]) {
      if (file === mainFile && !existsSync(join(dir, file))) continue;
      const target = join(partial, file);
      mkdirSync(dirname(target), { recursive: true });
      const db = new DatabaseSync(join(dir, file), { readOnly });
      try { await backup(db, target); } finally { db.close(); }
    }
    backupAttachments(dir, partial);
    writeFileSync(join(partial, inventoryFile), JSON.stringify(backupInventory(partial)));
  });
}

/** Startup holds the folder lock, so a partial here can only belong to an interrupted copy. */
export function pruneBackups(dir: string): void {
  const root = join(dir, "backups");
  if (!existsSync(root)) return;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith(".partial")) continue;
    const name = entry.name.slice(0, -".partial".length);
    if (backupName.test(name) || /^damaged-[\da-f-]{36}$/.test(name)) rmSync(join(root, entry.name), { recursive: true });
  }
  const versions = new Set<string>();
  for (const [index, item] of listBackups(dir).entries()) {
    if (index >= 5 && versions.has(item.version)) rmSync(join(root, item.name), { recursive: true });
    versions.add(item.version);
  }
}

/** With the folder locked, preserve unreadable databases and their sidecars for manual recovery. */
async function safetyBackup(dir: string) {
  try { return await createBackup(dir, true); }
  catch (err) {
    const code = Number((err as { errcode?: number }).errcode) & 255;
    if (![8, 11, 26].includes(code)) throw err; // Hot journal requiring recovery, SQLITE_CORRUPT or SQLITE_NOTADB.
    return writeBackup(dir, "damaged-" + randomUUID(), async partial => {
      for (const file of [mainFile, ...teamFiles(dir)]) {
        for (const suffix of ["", "-wal", "-shm", "-journal"]) {
          const source = join(dir, file + suffix);
          if (!existsSync(source)) continue;
          const target = join(partial, file + suffix);
          mkdirSync(dirname(target), { recursive: true });
          copyFileSync(source, target);
        }
      }
      backupAttachments(dir, partial);
    });
  }
}

export async function restoreBackup(dir: string, name: string): Promise<void> {
  const lock = lockDataFolder(dir);
  try {
    const { source, entries } = readBackup(dir, name);
    const marker = join(dir, restoreMarker);
    // A previous interrupted restore already saved the complete pre-restore state.
    if (!existsSync(marker)) {
      const saved = await safetyBackup(dir);
      writeFileSync(marker, saved);
    }
    for (const suffix of ["-wal", "-shm", "-journal", ""]) rmSync(join(dir, mainFile + suffix), { force: true });
    const teams = join(dir, "teams");
    mkdirSync(teams, { recursive: true });
    for (const entry of readdirSync(teams, { withFileTypes: true })) {
      if (entry.isFile() && /\.sqlite(?:-journal|-wal|-shm)?$/.test(entry.name)) rmSync(join(teams, entry.name));
    }
    rmSync(attachmentFolder(dir), { recursive: true, force: true });
    for (const { path, bytes } of entries) {
      const target = join(dir, path);
      if (bytes === null) mkdirSync(target, { recursive: true });
      else copyFileSync(join(source, path), target);
    }
    rmSync(join(dir, upgradeMarker), { force: true });
    writeFileSync(join(dir, "restore-generation"), randomUUID());
    rmSync(marker);
  } finally {
    lock.close();
  }
}
