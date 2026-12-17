import { Store } from "../src/store.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createKernel, type Actor, type Envelope, type Kernel, type KernelOptions } from "../src/index.ts";

const user: Actor = { kind: "user" };
const list: Envelope = { actor: user, op: "participants.list", args: {} };
function add(id: string, displayName = id): Envelope {
  return { actor: user, op: "participants.add", args: { id, displayName, userName: "User" } };
}
function remove(id: string): Envelope {
  return { actor: user, op: "participants.remove", args: { id } };
}

describe("dispatch", () => {
  let kernel: Kernel;
  const ids = vi.fn<() => string>();
  beforeEach(() => {
    let sequence = 0;
    ids.mockReset().mockImplementation(() => `effect-${++sequence}`);
    kernel = createKernel({ file: ":memory:", clock: () => 100, ids });
  });
  afterEach(() => kernel.close());

  it("queries current visibility without opening a write transaction or caching the result", () => {
    const transaction = vi.spyOn(Store.prototype, "transaction");
    try {
      expect(kernel.dispatch({ ...list, key: "read" })).toEqual({ ok: true, value: [] });
      expect(kernel.dispatch({ ...list, actor: { kind: "agent", id: "mira" } })).toMatchObject({ ok: false });
      expect(transaction).not.toHaveBeenCalled();
      kernel.dispatch(add("mira"));
      expect(kernel.dispatch({ ...list, key: "read" })).toMatchObject({ ok: true, value: [{ id: "mira" }] });
      expect(transaction).toHaveBeenCalledOnce();
    } finally { transaction.mockRestore(); }
  });

  it.each(["threads.missing", "toString", "__proto__"])("refuses unknown operation %s", op => {
    expect(kernel.dispatch({ ...list, op })).toMatchObject({
      ok: false, error: { code: "unknown_op", message: expect.any(String) },
    });
  });

  it("replays the whole stored success for an opaque key, even an empty one", () => {
    const envelope = { ...add("mira"), key: "" };
    const first = kernel.dispatch(envelope);
    expect(first).toMatchObject({ ok: true, value: { id: "mira", removed: false } });
    expect(kernel.dispatch(remove("mira"))).toMatchObject({ ok: true });
    expect(kernel.dispatch(envelope)).toEqual(first);
    expect(kernel.dispatch({ ...add("theo"), key: "" })).toEqual(first);
    expect(kernel.dispatch(list)).toMatchObject({ ok: true, value: [] });
    expect(kernel.dispatch(add("theo"))).toMatchObject({ ok: true, value: { id: "theo" } });
    expect(kernel.dispatch(list)).toMatchObject({ ok: true, value: [{ id: "theo" }] });
  });

  it("reevaluates a refused envelope once the reason for refusal is fixed", () => {
    const envelope = { actor: user, op: "participants.remove", args: { id: "mira" }, key: "turn/1" };
    expect(kernel.dispatch(envelope)).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(kernel.dispatch(add("mira"))).toMatchObject({ ok: true });
    const success = kernel.dispatch(envelope);
    expect(success).toMatchObject({ ok: true, value: { removed: true } });
    expect(kernel.dispatch(envelope)).toEqual(success);
  });

  it("scopes identical keys to each bound user, host and individual agent", () => {
    const key = "shared/turn:42";
    expect(kernel.dispatch({ ...add("user", "Mira"), key })).toMatchObject({ ok: true, value: { id: "user" } });
    expect(kernel.dispatch({ ...add("host", "Theo"), actor: { kind: "host" }, key }))
      .toMatchObject({ ok: true, value: { id: "host" } });
    expect(kernel.dispatch({ ...list, actor: { kind: "agent", id: "user" }, key }))
      .toMatchObject({ ok: true, value: [{ id: "user" }, { id: "host" }] });
    expect(kernel.dispatch({ op: "participants.get", args: { id: "user" }, actor: { kind: "agent", id: "host" }, key }))
      .toMatchObject({ ok: true, value: { id: "user" } });
  });

  it("rolls back a removal when its effect throws, rethrows the error and permits a keyed retry", () => {
    expect(kernel.dispatch(add("mira"))).toMatchObject({ ok: true });
    const envelope = { ...remove("mira"), key: "remove/1" };
    const failure = new Error("id generator failed");
    ids.mockImplementationOnce(() => { throw failure; });
    expect(() => kernel.dispatch(envelope)).toThrow(failure);
    expect(kernel.dispatch(list)).toMatchObject({ ok: true, value: [{ id: "mira", removed: false }] });
    expect(kernel.drainOutbox()).toEqual([]);

    const retry = kernel.dispatch(envelope);
    expect(retry).toMatchObject({ ok: true, value: { removed: true } });
    expect(kernel.dispatch(envelope)).toEqual(retry);
    expect(kernel.drainOutbox()).toEqual([
      { id: "effect-1", kind: "participant.removed", payload: { participantId: "mira" }, created_at: 100 },
    ]);
  });
});

function withKernel<T>(options: KernelOptions, action: (kernel: Kernel) => T): T {
  const kernel = createKernel(options);
  try {
    return action(kernel);
  } finally {
    kernel.close();
  }
}

describe("a file-backed team", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "acf-core-"));
    file = join(dir, "team.sqlite3");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("redelivers in insertion order until acknowledged and preserves results and reservations across reopen", () => {
    let now = 200;
    const ids = ["z", "a", "m"];
    let sequence = 0;
    const effects = [
      { id: "z", kind: "participant.removed", payload: { participantId: "first" }, created_at: 200 },
      { id: "a", kind: "participant.removed", payload: { participantId: "second" }, created_at: 200 },
      { id: "m", kind: "participant.removed", payload: { participantId: "third" }, created_at: 100 },
    ];
    const keyed = { ...add("first"), key: "initial-add" };
    const original = withKernel({ file, clock: () => now, ids: () => ids[sequence++]! }, kernel => {
      const result = kernel.dispatch(keyed);
      expect(result).toMatchObject({ ok: true, value: { removed: false } });
      for (const id of ["second", "third"]) expect(kernel.dispatch(add(id)).ok).toBe(true);
      for (const id of ["first", "second"]) expect(kernel.dispatch(remove(id)).ok).toBe(true);
      now = 100;
      expect(kernel.dispatch(remove("third")).ok).toBe(true);
      expect(kernel.drainOutbox()).toEqual(effects);
      expect(kernel.drainOutbox()).toEqual(effects);
      kernel.ackOutbox(["a", "a", "unknown"]);
      return result;
    });

    withKernel({ file }, kernel => {
      expect(kernel.drainOutbox()).toEqual([effects[0], effects[2]]);
      expect(kernel.dispatch(keyed)).toEqual(original);
      expect(kernel.dispatch(list)).toMatchObject({ ok: true, value: [] });
      expect(kernel.dispatch(add("new", "First"))).toMatchObject({ ok: false, error: { code: "name_taken" } });
      kernel.ackOutbox(["m", "z"]);
    });
    withKernel({ file }, kernel => {
      kernel.ackOutbox([]);
      expect(kernel.drainOutbox()).toEqual([]);
    });
  });

  it("holds an exclusive team file and applies each schema migration once", () => {
    for (const now of [10, 20]) {
      withKernel({ file, clock: () => now }, kernel => {
        expect(() => withKernel({ file }, () => {})).toThrow(/locked/i);
        expect(kernel.dispatch(list)).toMatchObject({ ok: true, value: [] });
      });
    }
    const db = new DatabaseSync(file);
    try {
      expect(db.prepare("SELECT id, applied_at FROM _migrations ORDER BY id").all())
        .toContainEqual({ id: 1, applied_at: 10 });
    } finally {
      db.close();
    }
  });

  it("refuses a pre-release database whose migration has the same number", () => {
    const db = new DatabaseSync(file);
    try {
      db.exec(`CREATE TABLE _migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL) STRICT;
        INSERT INTO _migrations VALUES (1, 'kernel-and-participants', 10);`);
      expect(() => withKernel({ file }, () => {})).toThrow("Unsupported team database migration 1");
      expect(db.prepare("SELECT name FROM _migrations").all()).toEqual([{ name: "kernel-and-participants" }]);
    } finally { db.close(); }
  });

  it("preserves the database error if SQLite rolls back while caching a successful removal", () => {
    withKernel({ file }, kernel => expect(kernel.dispatch(add("mira")).ok).toBe(true));
    const db = new DatabaseSync(file);
    try {
      db.exec(`
        CREATE TRIGGER fail_cache_write BEFORE INSERT ON dispatch_results
        BEGIN SELECT RAISE(ROLLBACK, 'cache write failed'); END;
      `);
    } finally {
      db.close();
    }
    withKernel({ file }, kernel => {
      expect(() => kernel.dispatch({ ...remove("mira"), key: "remove" })).toThrow("cache write failed");
      expect(kernel.dispatch(list)).toMatchObject({ ok: true, value: [{ id: "mira", removed: false }] });
      expect(kernel.drainOutbox()).toEqual([]);
    });
  });
});
