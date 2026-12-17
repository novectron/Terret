import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { migrateTeam, teamMigrations } from "@terret/acf-core";
import { APP_VERSION } from "@terret/protocol";
import { migrations, Store } from "@terret/store";
import { createBackup, inspectDatabase, listBackups, lockDataFolder, mainFile, pruneBackups, restoreBackup, restoreMarker, versionKey } from "@terret/store/backups";
import { expect, it, onTestFinished } from "vitest";
import { TerretServer } from "../src/server.ts";
import { openDataFolder } from "../src/upgrade.ts";

function folder() {
  const dir = mkdtempSync(join(tmpdir(), "terret-upgrade-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "teams"));
  return dir;
}

function earlierStore(dir: string) {
  const store = Store.open(join(dir, mainFile));
  try { store.setJson(versionKey, "0.0.9"); } finally { store.close(); }
}

it("takes the folder lock before reading or creating any application database", async () => {
  const dir = folder(), lock = lockDataFolder(dir);
  try {
    await expect(new TerretServer({ dataDir: dir }).start()).rejects.toThrow("owns the Terret data folder");
    expect(existsSync(join(dir, mainFile))).toBe(false);
  } finally { lock.close(); }
});

it.each([mainFile, join("teams", "idle.sqlite")])("refuses an unknown id in %s before backup or migration", async name => {
  const dir = folder();
  earlierStore(dir);
  const file = join(dir, name);
  if (name !== mainFile) migrateTeam(file);
  const db = new DatabaseSync(file);
  db.prepare("INSERT INTO _migrations VALUES (999, 'future', ?)").run(name === mainFile ? "" : 0);
  db.close();
  const before = inspectDatabase(file);
  await expect(openDataFolder(dir)).rejects.toThrow(/unknown migration 999.*0\.0\.9/);
  expect(inspectDatabase(file)).toEqual(before);
  expect(inspectDatabase(join(dir, mainFile)).version).toBe("0.0.9");
  expect(listBackups(dir)).toEqual([]);
});

it("rolls back the initial schema and reuses the pre-upgrade backup on retry", async () => {
  const dir = folder();
  const file = join(dir, mainFile);
  // The initial schema creates kv before it reaches the conflicting table.
  const conflict = new DatabaseSync(file);
  conflict.exec("CREATE TABLE projects (id INTEGER)");
  conflict.close();
  await expect(openDataFolder(dir)).rejects.toThrow(/Migration failed.*projects already exists/);
  const backups = listBackups(dir);
  expect(backups).toHaveLength(1);
  await expect(openDataFolder(dir)).rejects.toThrow(/Migration failed.*projects already exists/);
  expect(listBackups(dir)).toEqual(backups);
  const fix = new DatabaseSync(file);
  try {
    expect(fix.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()).toEqual([{ name: "projects" }]);
    fix.exec("DROP TABLE projects");
  } finally {
    fix.close();
  }
  const dormant = join(dir, "teams", "idle.sqlite");
  new DatabaseSync(dormant).close();
  const store = await openDataFolder(dir);
  expect(store.getJson(versionKey)).toBe(APP_VERSION);
  store.close();
  expect(inspectDatabase(file).ids).toEqual(migrations.map(m => m.id));
  expect(inspectDatabase(dormant).ids).toEqual(teamMigrations.map(m => m.id));
  expect(listBackups(dir)).toEqual(backups);
  (await openDataFolder(dir)).close();
  expect(listBackups(dir)).toEqual(backups);
});

it("backs up committed WAL pages and restores exactly the selected team and attachment set", async () => {
  const dir = folder(), file = join(dir, mainFile);
  const store = Store.open(file);
  const attachment = join(dir, "attachments", "draft.txt"), team = join(dir, "teams", "idle.sqlite");
  mkdirSync(join(dir, "attachments"));
  writeFileSync(attachment, "original");
  migrateTeam(team);
  let snapshot: string;
  try {
    store.setJson(versionKey, APP_VERSION);
    store.setJson("draft", "original");
    snapshot = await createBackup(dir);
    store.setJson("draft", "current");
  } finally { store.close(); }
  rmSync(team);
  migrateTeam(join(dir, "teams", "new.sqlite"));
  writeFileSync(attachment, "current");
  writeFileSync(join(dir, "attachments", "new.txt"), "new");
  writeFileSync(join(dir, "teams", "orphan.sqlite-journal"), "stale");
  await expect(restoreBackup(dir, "../")).rejects.toThrow("completed backup");
  const lock = lockDataFolder(dir);
  try { await expect(restoreBackup(dir, snapshot)).rejects.toThrow("owns"); } finally { lock.close(); }
  await restoreBackup(dir, snapshot);
  const [safety] = listBackups(dir);
  expect(safety!.name).not.toBe(snapshot);
  for (const [root, draft] of [[dir, "original"], [join(dir, "backups", safety!.name), "current"]] as const) {
    const saved = Store.open(join(root, mainFile));
    try { expect(saved.getJson("draft")).toBe(draft); } finally { saved.close(); }
    expect(readFileSync(join(root, "attachments", "draft.txt"), "utf8")).toBe(draft);
  }
  expect(existsSync(team)).toBe(true);
  for (const item of ["teams/new.sqlite", "teams/orphan.sqlite-journal", "attachments/new.txt"]) expect(existsSync(join(dir, item))).toBe(false);
  writeFileSync(join(dir, restoreMarker), safety!.name);
  await expect(openDataFolder(dir)).rejects.toThrow("Restore was interrupted");
  await restoreBackup(dir, snapshot);
  expect(listBackups(dir)).toHaveLength(2);
});

it("keeps the last five and the newest per source version and removes abandoned partial backups", () => {
  const dir = folder();
  const root = join(dir, "backups");
  mkdirSync(root);
  for (let day = 1; day <= 9; day++) {
    const version = day <= 2 ? "1.0.0" : day === 3 ? "2.0.0" : "3.0.0";
    mkdirSync(join(root, `${version}-30-2026-12-0${day}T00-00-00.000Z`));
  }
  mkdirSync(join(root, "3.0.0-30-2026-12-10T00-00-00.000Z.partial"));
  mkdirSync(join(root, "personal.partial"));
  pruneBackups(dir);
  expect(existsSync(join(root, "3.0.0-30-2026-12-10T00-00-00.000Z.partial"))).toBe(false);
  expect(existsSync(join(root, "personal.partial"))).toBe(true);
  expect(listBackups(dir).map(b => b.time.slice(8, 10))).toEqual(["09", "08", "07", "06", "05", "03", "02"]);
});

it("lists valid completed backups with their schema and UTC time", () => {
  const dir = folder(), root = join(dir, "backups");
  mkdirSync(root);
  const latest = "0.1.1-rc.1-31-2027-04-05T13-24-57.123Z";
  const older = "1.0.0-0-2026-12-09T00-00-00.000Z";
  for (const name of [older, latest, latest + ".partial", "x-1-2026-02-31T00-00-00.000Z"]) mkdirSync(join(root, name));
  expect(listBackups(dir)).toEqual([
    { name: latest, version: "0.1.1-rc.1", schema: 31, time: "2027-04-05T13:24:57.123Z" },
    { name: older, version: "1.0.0", schema: 0, time: "2026-12-09T00:00:00.000Z" },
  ]);
});

it("preserves a corrupt current store as raw files and restores the healthy selection", async () => {
  const dir = folder();
  earlierStore(dir);
  const snapshot = await createBackup(dir);
  writeFileSync(join(dir, mainFile), "damaged header");
  writeFileSync(join(dir, mainFile + "-wal"), "damaged wal");
  await restoreBackup(dir, snapshot);
  expect(inspectDatabase(join(dir, mainFile)).version).toBe("0.0.9");
  const [raw] = readdirSync(join(dir, "backups")).filter(name => name.startsWith("damaged-"));
  expect(readFileSync(join(dir, "backups", raw!, mainFile), "utf8")).toBe("damaged header");
  expect(readFileSync(join(dir, "backups", raw!, mainFile + "-wal"), "utf8")).toBe("damaged wal");
  expect(listBackups(dir).map(b => b.name)).toEqual([snapshot]);
});

it("removes incomplete snapshots when a copy fails after creating the destination", async () => {
  const dir = folder();
  earlierStore(dir);
  writeFileSync(join(dir, "teams", "broken.sqlite"), "invalid header");
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(createBackup(dir)).rejects.toThrow();
    expect(readdirSync(join(dir, "backups"))).toEqual([]);
  }
});
