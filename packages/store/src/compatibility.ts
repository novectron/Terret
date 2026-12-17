import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { checkTeamData, teamMigrations } from "@terret/acf-core";
import { APP_VERSION, ChildWork, DelegateTask, DraftContent, FileStat, HarnessDefaults, Item, LimitReading, Methods, PlanningChanges,
  ProjectScripts, RecalledPrompt, SavedDraft, ScheduledRun, ScheduleSpec, SessionSettings, Settings, SyncedConversation,
  TurnCompletion, Usage, UsageAmounts, UserInput } from "@terret/protocol";
import { checkInitialMigration, migrations } from "./migrations.ts";

export const mainFile = "state.sqlite3";
export const versionKey = "lastOpenedVersion";
export class UnknownMigrationError extends Error {}

export function teamFiles(dir: string): string[] {
  const teams = join(dir, "teams");
  return existsSync(teams) ? readdirSync(teams, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith(".sqlite")).map(entry => join("teams", entry.name)) : [];
}

function history(db: DatabaseSync) {
  const has = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
  const ids = has.get("_migrations") ? db.prepare("SELECT id FROM _migrations ORDER BY id").all().map(row => Number(row.id)) : [];
  const value = has.get("kv") && db.prepare("SELECT value FROM kv WHERE key = ?").get(versionKey)?.value;
  let version: unknown;
  if (typeof value === "string") {
    try { version = JSON.parse(value); } catch { /* Keep an unreadable writer eligible for a safety copy. */ }
  }
  return { ids, version: typeof version === "string" && version ? version : "unknown" };
}

export function inspectDatabase(file: string, readOnly = false, checkHistory = true) {
  if (!existsSync(file)) return { ids: [] as number[], version: "unknown" };
  const db = new DatabaseSync(file, { readOnly });
  try {
    const result = history(db);
    if (checkHistory && result.ids.length && basename(file) === mainFile) checkInitialMigration(db);
    return result;
  } finally { db.close(); }
}

type History = readonly { id: number; name: string; sql: string }[];
const schemas = new Map<string, string>();

function schema(db: DatabaseSync) {
  return JSON.stringify(db.prepare(`SELECT type, name, sql FROM sqlite_schema
    WHERE name NOT GLOB 'sqlite_*' AND name <> '_migrations' ORDER BY type, name`).all()
    .map(row => [row.type, row.name, String(row.sql).replaceAll("\r\n", "\n")]));
}

/** Derive each historical schema from the shipped migrations once per process. */
function expectedSchema(known: History, count: number) {
  const key = (known === migrations ? "main" : "team") + count;
  let result = schemas.get(key);
  if (!result) {
    const db = new DatabaseSync(":memory:");
    try {
      for (const step of known.slice(0, count)) db.exec(step.sql);
      result = schema(db);
      schemas.set(key, result);
    } finally { db.close(); }
  }
  return result;
}

// Readers may add defaults, but a later save must not drop fields from a newer writer.
function retainsFields(input: unknown, parsed: unknown): boolean {
  if (input === parsed || !input || typeof input !== "object") return true;
  return !!parsed && typeof parsed === "object" && Object.entries(input).every(([key, value]) =>
    Object.hasOwn(parsed, key) && retainsFields(value, Reflect.get(parsed, key)));
}

type Format = { safeParse(value: unknown): { success: true; data: unknown } | { success: false } };

function checkSaved(name: string, json: unknown, format: Format) {
  const saved = JSON.parse(String(json));
  const parsed = format.safeParse(saved);
  if (!parsed.success || !retainsFields(saved, parsed.data)) throw new Error("unsupported " + name + " format");
}

function checkMainData(db: DatabaseSync, ids: number[], full: boolean) {
  const settings = db.prepare("SELECT value FROM kv WHERE key = 'settings'").get();
  if (settings) checkSaved("settings", settings.value, Settings);
  if (!full) return;
  if (db.prepare("SELECT 1 FROM kv WHERE NOT json_valid(value) LIMIT 1").get()) throw new Error("invalid stored JSON");
  const check = (table: string, column: string, format: Format) => {
    for (const row of db.prepare(`SELECT ${column} AS value FROM ${table} WHERE ${column} IS NOT NULL`).iterate()) {
      checkSaved(table, row.value, format);
    }
  };
  check("projects", "session_defaults", HarnessDefaults);
  if (ids.includes(3)) check("projects", "scripts", ProjectScripts);
  check("sessions", "settings", SessionSettings);
  check("sessions", "usage", Usage);
  check("schedules", "spec", ScheduleSpec);
  for (const { state } of db.prepare("SELECT DISTINCT state FROM scheduled_runs").iterate()) {
    if (!ScheduledRun.shape.state.safeParse(state).success) throw new Error("unsupported scheduled_runs format");
  }
  check("delegations", "spec", DelegateTask);
  check("turn_checkpoints", "files", FileStat.array().nullable());
  check("turn_checkpoints", "planning_changes", PlanningChanges.pick({ files: true, concurrent: true }));
  check("native_location_moves", "entry", SyncedConversation.omit({ hidden: true, sessionId: true, needsTrust: true })
    .extend({ transcriptCwd: SyncedConversation.shape.cwd }));
  if (db.prepare(`SELECT 1 FROM handoff_recovery WHERE backup IS NOT NULL AND
    (json_type(backup, '$.commonDir') IS NOT 'text' OR json_type(backup, '$.path') IS NOT 'text'
      OR json_type(backup, '$.marker') IS NOT 'text') LIMIT 1`).get()) throw new Error("unsupported handoff_recovery format");
  if (db.prepare(`SELECT 1 FROM sessions WHERE effort_state IS NOT NULL AND NOT json_valid(effort_state)
    UNION ALL SELECT 1 FROM fabric_dispatches WHERE json_type(items) <> 'array'
    UNION ALL SELECT 1 FROM worktree_alerts WHERE json_type(details) <> 'object'
    UNION ALL SELECT 1 FROM kv WHERE key = 'native-folder-moves' AND json_type(value) <> 'array'
    LIMIT 1`).get()) throw new Error("unsupported saved session data");
  check("turn_queue", "input", UserInput);
  check("turn_usage", "amounts", UsageAmounts);
  check("usage_limits", "reading", LimitReading);
  check("turn_completions", "completion", TurnCompletion);
  check("composer_drafts", "draft", SavedDraft);
  check("prompt_history", "prompt", RecalledPrompt);
  check("goal_setup", "content", DraftContent);
  check("goal_setup", "input", UserInput);
  check("goal_setup", "output_ids", Methods["session.startWithGoal"].params.shape.commandOutputIds.unwrap());
  check("items", "json", Item);
  check("child_work", "json", ChildWork);
  check("child_items", "json", Item);
}

/** Startup and restore accept the same migration prefixes and persisted data formats. */
export function checkDataFolder(dir: string, readOnly = false) {
  let writer = "unknown";
  const check = (name: string, known: History) => {
    const file = join(dir, name);
    if (!existsSync(file)) return [];
    // A live database may need to replay a hot journal after a crash.
    const db = new DatabaseSync(file, { readOnly });
    try {
      const { ids, version } = history(db);
      if (name === mainFile) writer = version;
      const unknown = ids.find(id => !known.some(step => step.id === id));
      if (unknown !== undefined) throw new Error("unknown migration " + unknown);
      const columns = db.prepare("PRAGMA table_info(_migrations)").all();
      if (columns.length) {
        if (columns.map(c => c.name).join() !== "id,name,applied_at") throw new Error("an incompatible migration table");
        if (name === mainFile) checkInitialMigration(db);
        const steps = db.prepare("SELECT id, name FROM _migrations ORDER BY id").all();
        if (steps.some((step, i) => step.id !== known[i]?.id || step.name !== known[i]?.name))
          throw new Error("an incompatible migration history");
      }
      // user_version 0 identifies the original persisted JSON format in both stores.
      if (db.prepare("PRAGMA user_version").get()?.user_version !== 0) throw new Error("an unsupported data format");
      if (schema(db) !== expectedSchema(known, ids.length)) throw new Error("an incompatible database schema");
      const full = readOnly || writer !== APP_VERSION || ids.length !== known.length;
      if (full && db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw new Error("damaged data");
      if (ids.length && name === mainFile) checkMainData(db, ids, full);
      if (ids.length && name !== mainFile && full) checkTeamData(db);
      return ids;
    } catch (err) {
      const detail = err instanceof Error && !(err instanceof SyntaxError) ? err.message : "invalid saved data";
      const origin = writer === "unknown" ? "" : ` This data folder was written by Terret ${writer}.`;
      throw new UnknownMigrationError(`${name} contains ${detail}.${origin} Terret ${APP_VERSION} cannot open it. Install a compatible build or restore a compatible backup.`, { cause: err });
    } finally { db.close(); }
  };
  const ids = check(mainFile, migrations);
  const teams = teamFiles(dir);
  const pendingTeams = teams.filter(name => check(name, teamMigrations).length < teamMigrations.length);
  return { version: writer, schema: ids.at(-1) ?? 0, pendingMain: ids.length < migrations.length, teams, pendingTeams };
}
