import { attachmentFolder } from "./attachments.ts";
import { randomUUID } from "node:crypto";
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { checkDataFolder, inspectDatabase, mainFile, teamFiles } from "./compatibility.ts";
export { checkDataFolder, inspectDatabase, mainFile, teamFiles, UnknownMigrationError, versionKey } from "./compatibility.ts";

export const restoreMarker = "restore-in-progress";
export function restoreGeneration(dir: string): string | undefined {
  const file = join(dir, "restore-generation");
  return existsSync(file) ? readFileSync(file, "utf8") : undefined;
}

export const upgradeMarker = "upgrade-backup";

export class AlreadyRunningError extends Error {}

/** The OS releases the exclusive transaction even when the owning process crashes. */
export function lockDataFolder(dir: string): DatabaseSync {
  return lockFolder(dir, "terret-server.lock");
}

// The server holds the data lock for its lifetime. Desktop cleanup only competes with snapshot operations.
export function lockBackups(dir: string): DatabaseSync {
  return lockFolder(dir, "terret-backups.lock");
}

function lockFolder(dir: string, file: string) {
  mkdirSync(dir, { recursive: true });
  const lock = new DatabaseSync(join(dir, file));
  try {
    lock.exec("BEGIN EXCLUSIVE");
    return lock;
  } catch (err) {
    lock.close();
    if ((err as { errcode?: number }).errcode === 5) throw new AlreadyRunningError(file === "terret-server.lock"
      ? "Another process owns the Terret data folder." : "Another backup operation is in progress. Try again.");
    throw err;
  }
}

// Fixed-width UTC times sort across versions. Only completed Terret backups are selectable.
const backupName = /^([\w.+-]+)-(\d+)-(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z)$/;
function backupInfo(name: string) {
  if (name.startsWith("damaged-")) return;
  const match = backupName.exec(name);
  if (!match) return;
  const time = match[3]!.replace(/T(\d\d)-(\d\d)-/, "T$1:$2:");
  const date = new Date(time);
  const schema = Number(match[2]);
  if (Number.isSafeInteger(schema) && Number.isFinite(+date) && date.toISOString() === time)
    return { name, version: match[1]!, schema, time };
}

function backupRoot(dir: string) {
  const root = join(dir, "backups");
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error("The backups folder must be a local directory.");
  return root;
}

export function listBackups(dir: string) {
  const root = backupRoot(dir);
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    const info = entry.isDirectory() && backupInfo(entry.name);
    return info ? [info] : [];
  }).sort((a, b) => b.time.localeCompare(a.time));
}

function protectedNames(dir: string) {
  const saved = new Set<string>();
  for (const file of [upgradeMarker, restoreMarker]) {
    const marker = join(dir, file);
    if (existsSync(marker)) saved.add(readFileSync(marker, "utf8").trim());
  }
  return saved;
}

export function backupChoices(dir: string) {
  const protectedBackups = protectedNames(dir);
  return listBackups(dir).map(choice => {
    let problem: string | undefined;
    try { readBackup(dir, choice); }
    catch (err) { problem = err instanceof Error ? err.message : "This backup cannot be read."; }
    return { ...choice, protected: protectedBackups.has(choice.name), problem };
  });
}

function requireBackup(dir: string, name: string) {
  const choice = listBackups(dir).find(item => item.name === name);
  if (!choice) throw new Error("Choose a completed backup from this data folder.");
  return choice;
}

export function deletableBackup(dir: string, name: string) {
  const choice = requireBackup(dir, name);
  if (protectedNames(dir).has(choice.name)) throw new Error("This backup is needed for recovery.");
  return choice;
}

export function deleteBackup(dir: string, name: string) {
  const lock = lockBackups(dir);
  try {
    const choice = deletableBackup(dir, name);
    rmSync(join(dir, "backups", choice.name), { recursive: true });
  } finally { lock.close(); }
}

export function validateBackup(dir: string, name: string) {
  const choice = requireBackup(dir, name);
  readBackup(dir, choice);
  return choice;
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
  for (const path of [mainFile, "teams", basename(attachmentFolder(root)), "memory"]) visit(path);
  return entries;
}

function readBackup(dir: string, choice: NonNullable<ReturnType<typeof backupInfo>>) {
  const source = join(dir, "backups", choice.name);
  const entries = backupInventory(source);
  let captured: unknown;
  try {
    captured = JSON.parse(readFileSync(join(source, inventoryFile), "utf8"));
  } catch (err) {
    throw new Error("The backup file inventory is missing or unreadable.", { cause: err });
  }
  if (!isDeepStrictEqual(captured, entries)) throw new Error("The backup files or sizes do not match its inventory.");

  const main = checkDataFolder(source, true);
  if (main.schema !== choice.schema)
    throw new Error("The backup database is missing or its migrations do not match the backup’s schema.");
  return { source, entries };
}

function backupFiles(source: string, destination: string) {
  const memory = join(source, "memory");
  if (lstatSync(memory, { throwIfNoEntry: false })) cpSync(memory, join(destination, "memory"), {
    recursive: true, filter(path) {
      const info = lstatSync(path);
      if (info.isDirectory() || (info.isFile() && info.nlink === 1)) return true;
      throw new Error("Shared memory contains a linked or unsupported file.");
    },
  });
  const folder = attachmentFolder(source);
  if (existsSync(folder)) cpSync(folder, attachmentFolder(destination), { recursive: true });
}

async function writeBackup(dir: string, name: string, copy: (partial: string) => Promise<void>) {
  const root = backupRoot(dir);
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
  const { version, ids } = inspectDatabase(join(dir, mainFile), readOnly, false);
  const root = backupRoot(dir);
  const prefix = version.replace(/[^\w.+-]/g, "_") + "-" + Math.max(0, ...ids) + "-";
  let name: string;
  // Keep the new safety snapshot newest even after a clock adjustment.
  const latest = listBackups(dir)[0];
  let time = latest ? Math.max(Date.now(), Date.parse(latest.time) + 1) : Date.now();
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
    backupFiles(dir, partial);
    writeFileSync(join(partial, inventoryFile), JSON.stringify(backupInventory(partial)));
  });
}

/** Startup holds the folder lock, so a partial here can only belong to an interrupted copy. */
export function pruneBackups(dir: string): void {
  const root = backupRoot(dir);
  if (!existsSync(root)) return;
  const saved = protectedNames(dir);
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith(".partial")) continue;
    const name = entry.name.slice(0, -".partial".length);
    if (backupInfo(name) || /^damaged-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(name))
      rmSync(join(root, entry.name), { recursive: true });
  }
  for (const { name } of listBackups(dir).slice(3)) {
    if (!saved.has(name)) rmSync(join(root, name), { recursive: true });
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
      backupFiles(dir, partial);
    });
  }
}

export async function restoreBackup(dir: string, name: string): Promise<void> {
  const lock = lockDataFolder(dir);
  let snapshots: DatabaseSync | undefined;
  try {
    snapshots = lockBackups(dir);
    const { source, entries } = readBackup(dir, requireBackup(dir, name));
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
    rmSync(join(dir, "memory"), { recursive: true, force: true });
    rmSync(attachmentFolder(dir), { recursive: true, force: true });
    for (const { path, bytes } of entries) {
      const target = join(dir, path);
      if (bytes === null) mkdirSync(target, { recursive: true });
      else copyFileSync(join(source, path), target);
    }
    rmSync(join(dir, upgradeMarker), { force: true });
    writeFileSync(join(dir, "restore-generation"), randomUUID());
    rmSync(marker);
    pruneBackups(dir);
  } finally {
    snapshots?.close();
    lock.close();
  }
}
