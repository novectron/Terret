import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { checkInitialMigration, migrations } from "./migrations.ts";

/** Thin synchronous wrapper over node:sqlite. One instance per server process. */
export class Store {
  readonly db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** Opens (creating if needed) the database at `file`, or in memory for ":memory:". */
  static open(file: string, beforeCommit?: (store: Store) => void): Store {
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    try {
      // Every streamed item is its own commit. With WAL, NORMAL syncs at checkpoints instead of on each commit,
      // which still survives a process crash; FULL made each item wait on a disk flush that busy machines stretch to seconds.
      db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
      const store = new Store(db);
      store.transaction(() => {
        store.migrate();
        beforeCommit?.(store);
      });
      return store;
    } catch (err) {
      db.close();
      throw err;
    }
  }

  private migrate(): void {
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS _migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT;",
    );
    checkInitialMigration(this.db);
    const applied = new Set(
      (this.db.prepare("SELECT id FROM _migrations").all() as { id: number }[]).map((r) => r.id),
    );
    const record = this.db.prepare("INSERT INTO _migrations (id, name, applied_at) VALUES (?, ?, ?)");
    for (const m of migrations) {
      if (applied.has(m.id)) continue;
      this.db.exec(m.sql);
      record.run(m.id, m.name, new Date().toISOString());
    }
  }

  private txDepth = 0;

  transaction<T>(fn: () => T): T {
    const depth = this.txDepth;
    if (depth === 0) this.db.exec("BEGIN IMMEDIATE");
    else this.db.exec(`SAVEPOINT sp_${depth}`);
    this.txDepth = depth + 1;
    try {
      const result = fn();
      if (depth === 0) this.db.exec("COMMIT");
      else this.db.exec(`RELEASE SAVEPOINT sp_${depth}`);
      return result;
    } catch (err) {
      if (depth === 0) this.db.exec("ROLLBACK");
      else {
        this.db.exec(`ROLLBACK TO SAVEPOINT sp_${depth}`);
        this.db.exec(`RELEASE SAVEPOINT sp_${depth}`);
      }
      throw err;
    } finally {
      this.txDepth = depth;
    }
  }

  /** Reads a JSON value stored under `key`, or undefined. */
  getJson(key: string): unknown {
    const row = this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row ? JSON.parse(row.value) : undefined;
  }

  setJson(key: string, value: unknown): void {
    this.db
      .prepare(
        "INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, JSON.stringify(value));
  }

  close(): void {
    this.db.close();
  }
}
