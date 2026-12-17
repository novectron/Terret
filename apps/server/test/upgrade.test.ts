import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { migrateTeam, teamMigrations } from "@terret/acf-core";
import { APP_VERSION, blankDraft, defaultSettings } from "@terret/protocol";
import { migrations, Store } from "@terret/store";
import { backupChoices, createBackup, deleteBackup, inspectDatabase, listBackups, lockBackups, lockDataFolder, mainFile,
  pruneBackups, restoreBackup, restoreMarker, upgradeMarker, validateBackup, versionKey } from "@terret/store/backups";
import { expect, it, onTestFinished, vi } from "vitest";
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
  new DatabaseSync(file).close();
  const open = Store.open;
  const failure = vi.spyOn(Store, "open").mockImplementation((path, commit) => open(path, store => {
    commit?.(store);
    throw new Error("Interrupted before commit");
  }));
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(openDataFolder(dir)).rejects.toThrow(/Migration failed.*Interrupted/);
      expect(inspectDatabase(file).ids).toEqual([]);
      expect(listBackups(dir)).toHaveLength(1);
      expect(() => deleteBackup(dir, listBackups(dir)[0]!.name)).toThrow(/needed for recovery/);
    }
  } finally { failure.mockRestore(); }
  const backups = listBackups(dir);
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

it("keeps the newest three across versions plus protected snapshots and removes only abandoned copies", () => {
  const dir = folder();
  const root = join(dir, "backups");
  mkdirSync(root);
  for (let day = 1; day <= 9; day++) {
    const version = day <= 2 ? "1.0.0" : day === 3 ? "2.0.0" : "3.0.0";
    mkdirSync(join(root, `${version}-30-2026-12-0${day}T00-00-00.000Z`));
  }
  mkdirSync(join(root, "3.0.0-30-2026-12-10T00-00-00.000Z.partial"));
  mkdirSync(join(root, "personal.partial"));
  const damaged = "damaged-a94ccdc7-5519-4f87-aab0-bfa622f2ad98";
  const invalid = "3.0.0-30-2026-02-31T00-00-00.000Z.partial";
  for (const name of [damaged, damaged + ".partial", invalid]) mkdirSync(join(root, name));
  const saved = listBackups(dir).slice(-2);
  writeFileSync(join(dir, upgradeMarker), saved[0]!.name);
  writeFileSync(join(dir, restoreMarker), saved[1]!.name);
  pruneBackups(dir);
  expect(listBackups(dir).map(b => b.time.slice(8, 10))).toEqual(["09", "08", "07", "02", "01"]);
  for (const { name } of saved) expect(() => deleteBackup(dir, name)).toThrow(/needed for recovery/);
  rmSync(join(dir, upgradeMarker));
  rmSync(join(dir, restoreMarker));
  pruneBackups(dir);
  expect(existsSync(join(root, damaged + ".partial"))).toBe(false);
  expect(existsSync(join(root, damaged))).toBe(true);
  expect(existsSync(join(root, invalid))).toBe(true);
  expect(existsSync(join(root, "3.0.0-30-2026-12-10T00-00-00.000Z.partial"))).toBe(false);
  expect(existsSync(join(root, "personal.partial"))).toBe(true);
  expect(listBackups(dir).map(b => b.time.slice(8, 10))).toEqual(["09", "08", "07"]);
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

it("upgrades straight from the release baseline, preserving settings, drafts and the original snapshot", async () => {
  const dir = folder(), file = join(dir, mainFile);
  const db = new DatabaseSync(file);
  const baseline = migrations[0]!;
  const draft = { ...blankDraft, text: "unsent" };
  const settings = defaultSettings();
  settings.profile.name = "Guest";
  try {
    db.exec("CREATE TABLE _migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT");
    db.exec(baseline.sql);
    db.prepare("INSERT INTO _migrations VALUES (?, ?, '')").run(baseline.id, baseline.name);
    db.prepare("INSERT INTO kv VALUES (?, ?)").run(versionKey, JSON.stringify("0.0.1"));
    db.prepare("INSERT INTO kv VALUES ('settings', ?)").run(JSON.stringify(settings));
    db.prepare("INSERT INTO composer_drafts VALUES ('new', ?)").run(JSON.stringify(draft));
  } finally { db.close(); }
  for (let attempt = 0; attempt < 2; attempt++) {
    const store = await openDataFolder(dir);
    try {
      expect(store.getJson("settings")).toEqual(settings);
      expect(store.db.prepare("SELECT draft FROM composer_drafts").get()?.draft).toBe(JSON.stringify(draft));
      expect(store.getJson(versionKey)).toBe(APP_VERSION);
    } finally { store.close(); }
    expect(inspectDatabase(file).ids).toEqual(migrations.map(m => m.id));
    expect(listBackups(dir)).toHaveLength(1);
    expect(validateBackup(dir, listBackups(dir)[0]!.name).schema).toBe(1);
  }
});

it.each(["9.2.0", "unknown"])("accepts compatible data from writer %s on startup and restore", async version => {
  const dir = folder(), file = join(dir, mainFile);
  const original = Store.open(file);
  original.setJson(versionKey, version);
  original.setJson("settings", defaultSettings());
  original.close();
  migrateTeam(join(dir, "teams", "one.sqlite"));
  (await openDataFolder(dir)).close();
  const [saved] = backupChoices(dir);
  expect(saved?.problem).toBeUndefined();
  expect(saved?.version).toBe(version);
  await restoreBackup(dir, saved!.name);
  expect(inspectDatabase(file).version).toBe(version);
});

it.each([
  [mainFile, "PRAGMA user_version = 5", "data format"],
  [mainFile, "ALTER TABLE sessions ADD COLUMN future TEXT", "schema"],
  [mainFile, "UPDATE _migrations SET name='other' WHERE id=2", "migration history"],
  [mainFile, "DELETE FROM _migrations WHERE id=2", "migration history"],
  [mainFile, "INSERT INTO composer_drafts VALUES ('new','{}')", "composer_drafts"],
  [mainFile, "INSERT INTO schedules VALUES ('later', '{}', NULL, 1)", "schedule format"],
  [mainFile, "INSERT INTO kv VALUES ('native-folder-moves', '[false]')", "transcript move format"],
  [mainFile, `INSERT INTO schedules VALUES ('later', '{"title":"t","prompt":"p","target":{"sessionId":"s"},"timezone":"UTC","at":1,"intervalMinutes":null}', NULL, 1);
    INSERT INTO scheduled_runs (schedule_id, due, state) VALUES ('later', 1, 'future')`, "scheduled run state"],
  [mainFile, "INSERT INTO native_location_moves VALUES ('agent', 'id', '{}', 'folder', 0)", "native_location_moves"],
  [mainFile, "INSERT INTO handoff_recovery VALUES ('id','s','from','to','work','git','retained','{}')", "handoff recovery format"],
  [mainFile, "INSERT INTO _migrations VALUES (999, 'future', '')", "unknown migration"],
  ["teams/one.sqlite", "INSERT INTO outbox (id, kind, payload, created_at) VALUES ('id', 'test', 'broken', 0)", "team data format"],
  ["teams/one.sqlite", "INSERT INTO tasks (id,title,criteria,expected_paths) VALUES ('id', 'test', '{}', '[]')", "team data format"],
  ["teams/one.sqlite", "PRAGMA user_version = 5", "data format"],
  ["teams/one.sqlite", "UPDATE _migrations SET name='future'", "migration history"],
  ["teams/one.sqlite", "INSERT INTO _migrations VALUES (999, 'future', 0)", "unknown migration"],
])("rejects incompatible %s before migration or replacement (%s)", async (name, sql, problem) => {
  const dir = folder(), file = join(dir, mainFile);
  const original = Store.open(file);
  original.setJson(versionKey, "9.2.0");
  original.close();
  migrateTeam(join(dir, "teams", "one.sqlite"));
  const db = new DatabaseSync(join(dir, name));
  try { db.exec(sql); } finally { db.close(); }
  await expect(openDataFolder(dir)).rejects.toThrow(problem);
  expect(inspectDatabase(file).version).toBe("9.2.0");
  expect(listBackups(dir)).toHaveLength(0);
  const backup = await createBackup(dir);
  expect(backupChoices(dir)[0]?.problem).toContain(problem);
  await expect(restoreBackup(dir, backup)).rejects.toThrow(problem);
  expect(listBackups(dir)).toHaveLength(1);
  expect(existsSync(join(dir, restoreMarker))).toBe(false);
});

it.each(["unknown", "9.2.0"])("preserves unreadable nested draft fields from writer %s", async version => {
  const dir = folder(), file = join(dir, mainFile);
  const store = Store.open(file);
  const saved = JSON.stringify({ ...blankDraft, text: "draft", launch: { harness: "demo", projectId: null, future: true } });
  store.setJson(versionKey, version);
  store.db.prepare("INSERT INTO composer_drafts VALUES ('new', ?)").run(saved);
  store.close();
  await expect(openDataFolder(dir)).rejects.toThrow("composer_drafts");
  const name = await createBackup(dir);
  await expect(restoreBackup(dir, name)).rejects.toThrow("composer_drafts");
  const db = new DatabaseSync(file, { readOnly: true });
  try { expect(db.prepare("SELECT draft FROM composer_drafts").get()?.draft).toBe(saved); }
  finally { db.close(); }
  expect(inspectDatabase(file).version).toBe(version);
});

it.each(["unknown", "9.2.0"])("refuses settings that would lose a field from writer %s", async version => {
  const dir = folder(), file = join(dir, mainFile);
  const store = Store.open(file);
  store.setJson(versionKey, version);
  store.setJson("settings", { ...defaultSettings(), profile: { name: "Test", future: true } });
  store.close();
  await expect(openDataFolder(dir)).rejects.toThrow("unsupported settings format");
  expect(inspectDatabase(file).version).toBe(version);
  const name = await createBackup(dir);
  expect(() => validateBackup(dir, name)).toThrow(/compatible build/);
});

it("deletes only named snapshots while the server is running and refuses competing changes", async () => {
  const dir = folder();
  earlierStore(dir);
  const name = await createBackup(dir);
  const lock = lockDataFolder(dir);
  try {
    const snapshots = lockBackups(dir);
    try { expect(() => deleteBackup(dir, name)).toThrow(/operation is in progress/); }
    finally { snapshots.close(); }
    for (const invalid of ["../", name + ".partial", "damaged-other", "absent"])
      expect(() => deleteBackup(dir, invalid)).toThrow(/completed backup/);
    expect(listBackups(dir)).toHaveLength(1);
    deleteBackup(dir, name);
    expect(listBackups(dir)).toEqual([]);
    expect(inspectDatabase(join(dir, mainFile)).version).toBe("0.0.9");
  } finally { lock.close(); }
});

it("rechecks a selection under the folder lock and leaves live data alone if the snapshot changed", async () => {
  const dir = folder(), file = join(dir, mainFile);
  earlierStore(dir);
  const name = await createBackup(dir);
  validateBackup(dir, name);
  const saved = new DatabaseSync(join(dir, "backups", name, mainFile));
  try { saved.exec("PRAGMA user_version = 9"); } finally { saved.close(); }
  await expect(restoreBackup(dir, name)).rejects.toThrow(/data format/);
  expect(inspectDatabase(file).version).toBe("0.0.9");
  expect(listBackups(dir)).toHaveLength(1);
  expect(existsSync(join(dir, restoreMarker))).toBe(false);
});

it("retains the safety copy and only the newest three snapshots after restoring an older version", async () => {
  const dir = folder(), file = join(dir, mainFile);
  earlierStore(dir);
  const oldest = await createBackup(dir);
  await createBackup(dir);
  await createBackup(dir);
  const store = Store.open(file);
  store.setJson(versionKey, APP_VERSION);
  store.close();
  await restoreBackup(dir, oldest);
  const choices = listBackups(dir);
  expect(choices).toHaveLength(3);
  expect(choices[0]!.version).toBe(APP_VERSION);
  expect(inspectDatabase(file).version).toBe("0.0.9");
});
