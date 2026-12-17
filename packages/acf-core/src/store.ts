import { migrations } from "./migrations.ts";
import type { KernelOptions, OutboxEffect, OutboxPayloads } from "./types.ts";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

/** Validate saved team payloads without opening a host or dispatching any work. */
export function checkTeamData(db: DatabaseSync) {
  const invalid = db.prepare(`SELECT 1 FROM messages WHERE json_type(tagged) <> 'array'
    UNION ALL SELECT 1 FROM dispatch_results WHERE NOT json_valid(result)
    UNION ALL SELECT 1 FROM outbox WHERE NOT json_valid(payload)
    UNION ALL SELECT 1 FROM work_cards WHERE json_type(payload) <> 'object'
    UNION ALL SELECT 1 FROM tasks WHERE json_type(criteria) <> 'array' OR json_type(expected_paths) <> 'array'
    UNION ALL SELECT 1 FROM reviews WHERE (criteria IS NOT NULL AND json_type(criteria) <> 'array')
      OR (checks_state IS NOT NULL AND NOT json_valid(checks_state))
    UNION ALL SELECT 1 FROM submissions WHERE json_type(files) <> 'array' OR json_type(overlaps) <> 'array'
      OR json_type(declared) <> 'array' OR json_type(undeclared) <> 'array' OR json_type(before_claim) <> 'array'
      OR json_type(suggestions) <> 'array' OR json_type(unknown_overlaps) <> 'array'
    LIMIT 1`).get();
  if (invalid) throw new Error("an unsupported team data format");
}

export class Store {
  readonly db: DatabaseSync;
  // Mutations mark the facts that need refreshing before commit. Reads and empty ticks leave them alone.
  changed = false;
  workChanged = false;
  membershipChanged = false;
  presenceChanged = false;
  progressed = false;
  readonly clock: () => number;
  readonly ids: () => string;
  readonly validateFileRef: KernelOptions["validateFileRef"];
  readonly fileRefOrigin: KernelOptions["fileRefOrigin"];
  readonly canDeliver: KernelOptions["canDeliver"];
  readonly prepareWorkspace: KernelOptions["prepareWorkspace"];
  /** Coalesce checks until all changes in this dispatch, including vote closure, are visible. */
  readonly deliveryChecks = new Map<string, "arrival" | "recheck" | "due">();

  constructor({ file, clock = Date.now, ids = randomUUID, fileRefOrigin, validateFileRef, canDeliver, prepareWorkspace }: KernelOptions, onOpen?: (store: Store) => void) {
    this.clock = clock;
    this.ids = ids;
    this.validateFileRef = validateFileRef;
    this.fileRefOrigin = fileRefOrigin;
    this.canDeliver = canDeliver;
    this.prepareWorkspace = prepareWorkspace;
    this.db = new DatabaseSync(file);
    try {
      this.db.exec("PRAGMA locking_mode = EXCLUSIVE; PRAGMA foreign_keys = ON;");
      // Acquire the team file on open, even when every migration has already run.
      this.transaction(() => {
        this.migrate();
        onOpen?.(this);
      });
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  checkDelivery(agent: string, reason: "arrival" | "recheck" | "due" = "recheck"): void {
    const pending = this.deliveryChecks.get(agent);
    if (!pending || reason === "due" || (reason === "arrival" && pending === "recheck")) this.deliveryChecks.set(agent, reason);
  }

  private migrate(): void {
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS _migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL) STRICT",
    );
    const applied = new Set<number>();
    for (const { id, name } of this.db.prepare("SELECT id, name FROM _migrations").all()) {
      if (!migrations.some(migration => migration.id === id && migration.name === name)) {
        throw new Error(`Unsupported team database migration ${id} (${name}).`);
      }
      applied.add(Number(id));
    }
    for (const migration of migrations) {
      if (applied.has(migration.id)) continue;
      this.db.exec(migration.sql);
      this.db.prepare("INSERT INTO _migrations (id, name, applied_at) VALUES (?, ?, ?)")
        .run(migration.id, migration.name, this.clock());
    }
  }

  transaction<T>(action: () => T): T {
    this.changed = this.workChanged = this.membershipChanged = this.presenceChanged = this.progressed = false;
    this.db.exec("BEGIN EXCLUSIVE");
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // SQLite can roll back on its own. Preserve the error that aborted the dispatch.
      }
      throw err;
    } finally {
      this.deliveryChecks.clear();
    }
  }

  /** Called within dispatch so the effect and the change requiring it survive together. */
  emit<K extends keyof OutboxPayloads>(kind: K, payload: OutboxPayloads[K]): void {
    this.db.prepare("INSERT INTO outbox (id, kind, payload, created_at) VALUES (?, ?, ?, ?)")
      .run(this.ids(), kind, JSON.stringify(payload), this.clock());
  }

  drainOutbox(): OutboxEffect[] {
    // Host clocks can repeat or move backward. Sequence preserves the order of emission.
    const rows = this.db.prepare("SELECT id, kind, payload, created_at FROM outbox ORDER BY sequence").all() as
      { id: string; kind: keyof OutboxPayloads; payload: string; created_at: number }[];
    return rows.map(row => ({ ...row, payload: JSON.parse(row.payload) }));
  }

  ackOutbox(ids: readonly string[]): void {
    this.transaction(() => {
      const remove = this.db.prepare("DELETE FROM outbox WHERE id = ?");
      for (const id of ids) remove.run(id);
    });
  }
}

/** The decision and vote engines retain their external effects. Their audience gets a separate durable inbox entry. */
export function addNotice(store: Store, agent: string, kind: string, summary: string, decision: string | null = null, voter: string | null = null, task: string | null = null) {
  const row = store.db.prepare(`
    INSERT INTO inbox (agent, kind, summary, decision, voter, obligation, task, thread) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(agent, kind, summary, decision, voter, kind === "vote" || kind === "decision.approval" ? "open" : null, task, kind === "goal" ? "general" : null);
  store.checkDelivery(agent, "arrival");
  return Number(row.lastInsertRowid);
}
