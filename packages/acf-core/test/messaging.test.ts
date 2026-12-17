import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createKernel, type Actor, type Kernel, type KernelOptions, type Role } from "../src/index.ts";
import { Store } from "../src/store.ts";
import { closeSourceThread, createSourceThread } from "../src/threads.ts";

const user: Actor = { kind: "user" };
const host: Actor = { kind: "host" };
const agent = (id: string): Actor => ({ kind: "agent", id });
const mira = agent("m"), theo = agent("t"), bea = agent("b"), lead = agent("s");
const pair = "dm-mira--theo";
let kernel: Kernel;
const validate = vi.fn<NonNullable<KernelOptions["validateFileRef"]>>();
const ids = vi.fn<() => string>();

function call(op: string, args: unknown = {}, actor: Actor = user, key?: string) {
  return kernel.dispatch({ op, args, actor, key });
}
function add(id: string, displayName: string, role: Role = "Contributor") {
  expect(call("participants.add", { id, displayName, role, userName: "User" }).ok).toBe(true);
}
function create(name: string, actor: Actor = mira, members?: string[]) {
  return call("threads.create", { name, members }, actor);
}
function send(actor: Actor, thread: string, text: string, args = {}) {
  return call("messages.send", { thread, text, ...args }, actor);
}
function read(thread: string, actor: Actor = user, key?: string) {
  return call("messages.read", { thread }, actor, key);
}
function startDelivery(agent: string) {
  const wake = kernel.drainOutbox().find(e => e.kind === "deliver" && e.payload.agent === agent);
  if (wake?.kind !== "deliver") throw new Error("Expected a delivery");
  expect(call("host.turnStarted", { agent, turnId: "reply", kind: "fabric", dispatchId: wake.payload.dispatchId }, host).ok).toBe(true);
}
const refused = (code: string) => ({ ok: false, error: { code } });

beforeEach(() => {
  let sequence = 0;
  validate.mockReset().mockReturnValue(true);
  ids.mockReset().mockImplementation(() => `effect-${++sequence}`);
  kernel = createKernel({ file: ":memory:", clock: () => 123, ids, validateFileRef: validate });
  add("m", "Mira");
  add("t", "Theo");
  add("b", "Bea");
  add("s", "Sam", "Supervisor");
});
afterEach(() => kernel.close());

describe("threads and membership", () => {
  it("keeps General open for the project and includes the live roster", () => {
    const general = { name: "general", closed: false, members: ["m", "t", "b", "s"] };
    expect(call("threads.list", {}, theo)).toMatchObject({ ok: true, value: [general] });
    for (const actor of [user, mira, lead]) {
      expect(call("threads.close", { thread: "general" }, actor)).toMatchObject(refused("forbidden"));
    }
    expect(send(user, "general", "Welcome").ok).toBe(true);
    add("later", "Later");
    expect(read("general", agent("later"))).toMatchObject({ ok: true, value: [{ text: "Welcome" }] });
    expect(call("participants.remove", { id: "b" }).ok).toBe(true);
    expect(call("threads.list")).toMatchObject({ ok: true, value: [{ members: ["m", "t", "s", "later"] }] });
  });

  it("uses the shared thread-name grammar, reserves DM addresses and keeps closed names unique", () => {
    for (const name of ["", "0", "-a", "A", "a_b", "a\n", "#work", "é", "a".repeat(65)]) {
      expect(create(name)).toMatchObject(refused("invalid_args"));
    }
    expect(create("dm-mira")).toMatchObject(refused("reserved_name"));
    expect(create("general")).toMatchObject(refused("name_taken"));
    expect(create("42")).toMatchObject({ error: { message: expect.stringContaining("cannot be all digits") } });
    for (const name of ["42-work", "0" + "-".repeat(63)]) expect(create(name).ok).toBe(true);
    expect(create("work-3", user)).toMatchObject({ ok: true, value: { source: "user", creatorId: null, members: [] } });
    expect(call("threads.close", { thread: "work-3" }).ok).toBe(true);
    expect(create("work-3")).toMatchObject(refused("name_taken"));
    expect(create("forged", host)).toMatchObject(refused("forbidden"));
    expect(call("threads.create", { name: "forged", source: "decision" }, mira)).toMatchObject(refused("invalid_args"));
  });

  it("defaults to the creator, validates all requested members and lets the user admit a member", () => {
    expect(create("one", mira)).toMatchObject({ ok: true, value: { source: "agent", creatorId: "m", members: ["m"] } });
    expect(create("two", mira, ["t", "t", "m"])).toMatchObject({ ok: true, value: { members: ["m", "t"] } });
    expect(create("bad", mira, ["t", "missing"])).toMatchObject(refused("not_found"));
    expect(call("threads.create", { name: "bad", members: null })).toMatchObject(refused("invalid_args"));
    expect(call("threads.list", {}, theo)).toMatchObject({ ok: true, value: [{ name: "general" }, { name: "two" }] });
    expect(call("threads.list")).toMatchObject({ ok: true, value: [{ name: "general" }, { name: "one" }, { name: "two" }] });
    expect(send(theo, "one", "Outsider")).toMatchObject(refused("not_found"));
  });

  it("lets the user close a thread created on the board", () => {
    expect(create("notes", user, ["m", "t", "s"]).ok).toBe(true);
    expect(send(theo, "notes", "First").ok).toBe(true);
    for (const actor of [theo, lead]) expect(call("threads.close", { thread: "notes" }, actor)).toMatchObject(refused("forbidden"));
    expect(call("threads.close", { thread: "notes" }, user)).toMatchObject({ ok: true, value: { closed: true } });
    expect(read("notes", theo)).toMatchObject({ ok: true, value: [{ text: "First" }] });
    expect(send(mira, "notes", "Second")).toMatchObject({ ok: false, error: { code: "thread_closed" } });
    expect(send(user, "notes", "Second")).toMatchObject(refused("thread_closed"));
  });

  it("creates exactly one conversation on its first successful post and isolates pairs sharing a peer", () => {
    for (const address of ["dm-user", "dm-you", "dm-flow", "dm-the-user", "dm-theo", "dm-missing"]) {
      expect(send(theo, address, "Hello").ok).toBe(false);
    }
    expect(send(user, "dm-mira", "Hello").ok).toBe(false);
    expect(read("dm-mira", theo).ok).toBe(false);
    expect(send(theo, "dm-mira", "Missing quote", { refs: ["#1"] })).toMatchObject(refused("unknown_ref"));
    expect(call("threads.list")).toMatchObject({ ok: true, value: [{ name: "general" }] });
    expect(kernel.drainOutbox()).toEqual([]);
    expect(send(theo, "dm-mira", "Between us")).toMatchObject({ ok: true, value: { thread: pair, number: 1 } });
    expect(call("host.advance", { ms: 2000 }, host).ok).toBe(true);
    startDelivery("m");
    expect(send(mira, "dm-theo", "Reply", { refs: ["#1"] })).toMatchObject({ ok: true, value: { thread: pair, number: 2 } });
    expect(send(bea, "dm-mira", "Other pair")).toMatchObject({ ok: true, value: { thread: "dm-bea--mira", number: 1 } });
    expect(read("dm-mira", theo)).toMatchObject({ ok: true, value: [{ text: "Between us" }, { text: "Reply" }] });
    expect(read("dm-mira", bea)).toMatchObject({ ok: true, value: [{ text: "Other pair" }] });
    expect(read("dm-mira")).toMatchObject(refused("ambiguous_dm"));
    expect(read("dm-bea--mira", theo).ok).toBe(false);
    expect(call("threads.list", {}, theo)).toMatchObject({ ok: true, value: [
      { name: "general" }, { name: pair, members: ["t", "m"], dm: true },
    ] });
  });

  it("gives the user and current supervisors read access without admitting them to the DM", () => {
    expect(send(theo, "dm-mira", "Private").ok).toBe(true);
    for (const actor of [mira, theo, user, lead]) expect(read(pair, actor, "read").ok).toBe(true);
    expect(read("dm-mira", user).ok).toBe(true);
    expect(read("dm-mira", lead).ok).toBe(true);
    expect(call("messages.send", { text: "Wrong audience", context: { turnThreads: ["dm-mira"] } }, lead)).toMatchObject(refused("forbidden"));
    expect(call("threads.list", {}, lead, "list")).toMatchObject({ ok: true, value: [{ name: "general" }, { name: pair }] });
    for (const actor of [user, lead, bea]) expect(send(actor, pair, "Third party").ok).toBe(false);
    expect(call("threads.close", { thread: pair }, theo).ok).toBe(false);
    expect(call("threads.close", { thread: pair }).ok).toBe(false);
    expect(call("raise", { kind: "role", body: { agent: "s", role: "Reviewer" } }).ok).toBe(true);
    expect(read(pair, lead, "read").ok).toBe(false);
    expect(call("threads.list", {}, lead, "list")).toMatchObject({ ok: true, value: [{ name: "general" }] });
    expect(read(pair, bea).ok).toBe(false);
    expect(call("raise", { kind: "role", body: { agent: "b", role: "Administrator" } }).ok).toBe(true);
    expect(read(pair, bea).ok).toBe(true);
  });

  it("uses exact display names for peers whose names share a slug, including one resembling the user's", () => {
    add("accent", "Théo");
    add("lookalike", "Flöw");
    add("long", "L".repeat(64));
    expect(send(mira, "dm-flow", "For the user").ok).toBe(false);
    expect(send(mira, "dm-theo", "Plain")).toMatchObject({ ok: true, value: { thread: pair, number: 1 } });
    expect(send(mira, "dm-THÉO", "Accent")).toMatchObject({ ok: true, value: { thread: pair + "-2", number: 1 } });
    expect(read(pair, agent("accent")).ok).toBe(false);
    expect(read("dm-mira", agent("accent"))).toMatchObject({ ok: true, value: [{ text: "Accent" }] });
    expect(send(mira, "dm-" + "l".repeat(64), "Long")).toMatchObject({
      ok: true, value: { thread: expect.stringMatching(/^[a-z0-9][a-z0-9-]{0,63}$/) },
    });
  });

  it("disambiguates an explicit send when a participant's name looks exactly like a pair address", () => {
    expect(send(mira, "dm-theo", "Original pair").ok).toBe(true);
    add("other", "Mira--Theo");
    expect(send(mira, pair, "Ambiguous")).toMatchObject(refused("ambiguous_dm"));
    expect(send(mira, "#" + pair, "For Theo")).toMatchObject({ ok: true, value: { thread: pair, number: 2 } });
    expect(send(mira, "dm-[Mira--Theo]", "For the new participant")).toMatchObject({ ok: true, value: { number: 1 } });
    expect(read("dm-mira", agent("other"))).toMatchObject({ ok: true, value: [{ text: "For the new participant" }] });
    expect(read(pair, theo)).toMatchObject({ ok: true, value: [{ text: "Original pair" }, { text: "For Theo" }] });
  });

  it("closes the removed agent's DMs while leaving the history readable to its peer", () => {
    expect(send(theo, "dm-mira", "Keep this").ok).toBe(true);
    expect(send(bea, "dm-theo", "Still open").ok).toBe(true);
    expect(read(pair, mira, "before").ok).toBe(true);
    expect(call("participants.remove", { id: "m" }).ok).toBe(true);
    expect(read(pair, mira, "before")).toMatchObject(refused("not_member"));
    expect(read("dm-mira", theo)).toMatchObject({ ok: true, value: [{ text: "Keep this" }] });
    expect(send(theo, "dm-mira", "After removal")).toMatchObject(refused("thread_closed"));
    expect(send(theo, "dm-bea", "Other pair")).toMatchObject(refused("unread_items"));
    expect(send(theo, "dm-bea", "Other pair")).toMatchObject({ ok: true, value: { number: 2 } });
    expect(send(theo, pair, "Still absent").ok).toBe(false);
  });
});

describe("messages and addressing", () => {
  it("numbers independently, binds senders, stores paths and emits one attention effect per post", () => {
    expect(create("work", theo).ok).toBe(true);
    const args = { refs: ["path:files/a.txt", "path:files/space b.txt"] };
    expect(send(theo, "work", "Files", args)).toMatchObject({ ok: true, value: {
      number: 1, sender: theo, refs: args.refs, createdAt: 123, needsReply: false,
    } });
    args.refs.push("changed-after-dispatch");
    expect(validate).toHaveBeenCalledTimes(2);
    expect(validate).toHaveBeenCalledWith("files/a.txt", null);
    expect(send(user, "general", "Hello @Mira", { sender: theo })).toMatchObject(refused("invalid_args"));
    expect(send(user, "general", "Hello @Mira")).toMatchObject({ ok: true, value: { sender: user, number: 1 } });
    expect(send(user, "work", "Another")).toMatchObject({ ok: true, value: { number: 2 } });
    expect(send(host, "general", "Forged").ok).toBe(false);
    expect(read("work")).toMatchObject({ ok: true, value: [
      { number: 1, refs: ["path:files/a.txt", "path:files/space b.txt"], sender: theo }, { number: 2, sender: user },
    ] });
    expect(kernel.drainOutbox().map(effect => [effect.kind, effect.payload])).toEqual([
      ["message.posted", { thread: "work", number: 1, sender: theo, tagged: [], needsReply: false }],
      ["message.posted", { thread: "general", number: 1, sender: user, tagged: ["m"], needsReply: true }],
      ["message.posted", { thread: "work", number: 2, sender: user, tagged: [], needsReply: false }],
    ]);
  });

  it("uses one distinct starting thread, names every ambiguous candidate and refuses an empty turn", () => {
    expect(create("work", mira).ok).toBe(true);
    const implicit = (turnThreads: string[]) => call("messages.send", { text: "Implicit", context: { turnThreads } }, mira);
    for (const starts of [["general"], ["general", "general"]]) {
      expect(implicit(starts)).toMatchObject({ ok: true, value: { thread: "general" } });
    }
    expect(implicit(["general", "work", "general"])).toMatchObject({ ok: false, error: {
      code: "thread_required", message: expect.stringMatching(/#general, #work/),
    } });
    expect(implicit([])).toMatchObject({ ok: false, error: { code: "thread_required", message: expect.stringMatching(/none/i) } });
    expect(call("messages.send", { text: "No context" }, mira)).toMatchObject(refused("thread_required"));
    expect(call("messages.send", { text: "Malformed", context: { turnThreads: "general" } }, mira)).toMatchObject(refused("invalid_args"));
    expect(send(mira, "work", "Explicit", { context: { turnThreads: ["general", "work"] } })).toMatchObject({ ok: true, value: { thread: "work" } });
    expect(send(theo, "dm-mira", "DM start").ok).toBe(true);
    expect(implicit([pair, "dm-theo"])).toMatchObject(refused("unread_items"));
    expect(implicit([pair, "dm-theo"])).toMatchObject({ ok: true, value: { thread: pair } });
  });

  it("accepts a received local number and names the latest local sender and number on a miss", () => {
    expect(create("work", mira, ["t"]).ok).toBe(true);
    expect(send(theo, "work", "Bad", { refs: ["#1"] })).toMatchObject({ ok: false, error: { message: expect.stringMatching(/no messages/i) } });
    expect(send(mira, "general", "First").ok).toBe(true);
    expect(send(mira, "general", "Second").ok).toBe(true);
    expect(send(mira, "work", "Only one, @Theo").ok).toBe(true);
    expect(send(theo, "work", "Wrong thread", { refs: ["#2"] })).toMatchObject({ ok: false, error: {
      code: "unknown_ref", message: expect.stringMatching(/#2 isn't in this thread.*latest from Mira is #1/i),
    } });
    for (const ref of ["1", "#01", "#0", "#1.1", 0, 3.5, NaN, 2 ** 53]) {
      expect(send(theo, "work", "Bad number", { refs: [ref] })).toMatchObject(refused("invalid_args"));
    }
    expect(read("work", theo).ok).toBe(true);
    expect(send(theo, "work", "Before delivery", { refs: ["#1"] })).toMatchObject(refused("unknown_ref"));
    expect(call("host.advance", { ms: 2000 }, host).ok).toBe(true);
    startDelivery("t");
    expect(send(theo, "work", "Reply", { refs: ["#1"] })).toMatchObject({ ok: true, value: { number: 2, refs: ["#1"] } });
    expect(send(user, "work", "Reply", { refs: ["#2"] })).toMatchObject({ ok: true, value: { number: 3, refs: ["#2"] } });
    expect(send(theo, "work", "Missing", { refs: ["#41"] })).toMatchObject({ ok: false, error: { message: expect.stringMatching(/latest from the user is #3/i) } });
    expect(send(bea, "work", "No access", { refs: ["#41"] })).toMatchObject(refused("not_found"));
  });

  it("matches whole sanitized names, handles punctuation and accents, and deduplicates mentions", () => {
    add("ml", "[Mi](ra)  Lee");
    add("p", "C++");
    add("e", "Écho");
    expect(send(user, "general", "(@MIRA LEE), @ÉCHO! @c++ and @mira lee.")).toMatchObject({
      ok: true, value: { tagged: ["ml", "p", "e"], needsReply: true },
    });
    expect(send(user, "general", "mail@mira.com @theo2 @mira-else @unknown @everyoneElse")).toMatchObject({
      ok: true, value: { tagged: [], needsReply: false },
    });
    expect(send(user, "general", "@tHeO", { needsReply: false })).toMatchObject({ ok: true, value: { tagged: ["t"], needsReply: false } });
    expect(send(user, "general", "Question", { needsReply: true })).toMatchObject({ ok: true, value: { tagged: [], needsReply: true } });
  });

  it("checks every target before publishing and rechecks private threads and files for each reader", () => {
    expect(create("index-design", mira, ["t"]).ok).toBe(true);
    ids.mockReturnValueOnce("7");
    expect(call("raise", { kind: "plan", body: { tasks: [{ title: "Index", acceptanceCriteria: ["Works"] }] } }, mira)).toMatchObject({ ok: true, value: { id: "7" } });
    expect(send(mira, "general", "Original").ok).toBe(true);
    const refs = ["#1", "decision:7", "#index-design", "path:src/index.ts"];
    for (const ref of ["decision:8", "#unknown", "#dm-bea"]) {
      expect(send(mira, "general", "Miss", { refs: ["#1", ref] })).toMatchObject(refused("unknown_ref"));
    }
    expect(send(bea, "general", "Cannot see it", { refs: ["#index-design"] })).toMatchObject(refused("unknown_ref"));
    expect(send(mira, "general", "@everyone see these", { refs })).toMatchObject({ value: { number: 2, refs } });
    expect(read("general", theo)).toMatchObject({ value: [{}, { refs }] });
    expect(read("general", bea)).toMatchObject({ value: [{}, { refs: ["#1", "decision:7", "path:src/index.ts"] }] });
    validate.mockReturnValue(false);
    expect(read("general", theo)).toMatchObject({ value: [{}, { refs: ["#1", "decision:7", "#index-design"] }] });
    expect(call("host.advance", { ms: 2000 }, host).ok).toBe(true);
    const delivery = kernel.drainOutbox().find(e => e.kind === "deliver" && e.payload.agent === "t");
    expect(delivery).toMatchObject({ payload: { items: [{}, { text: expect.stringContaining(", re #1, re decision 7, re #index-design. Sent by an agent") }] } });
  });

  it("expands @everyone to active thread participants and keeps private mentions within their audience", () => {
    expect(call("participants.remove", { id: "b" }).ok).toBe(true);
    expect(send(user, "general", "@eVeRyOnE, @MIRA and @Bea")).toMatchObject({
      ok: true, value: { tagged: ["m", "t", "s"], needsReply: true },
    });
    expect(create("private", mira, ["t"]).ok).toBe(true);
    expect(send(user, "private", "@Sam")).toMatchObject({ ok: true, value: { tagged: [], needsReply: false } });
    expect(send(mira, "private", "@everyone")).toMatchObject(refused("unread_items"));
    expect(send(mira, "private", "@everyone")).toMatchObject({ ok: true, value: { tagged: ["m", "t"], needsReply: true } });
    expect(send(mira, "dm-theo", "@everyone")).toMatchObject({ ok: true, value: { tagged: ["m", "t"] } });
  });

  it("rechecks access on publish, keyed reads and keyed listings after membership changes", () => {
    expect(create("private", mira, ["t"]).ok).toBe(true);
    expect(send(theo, "private", "Confidential").ok).toBe(true);
    expect(read("private", theo, "page").ok).toBe(true);
    expect(call("threads.list", {}, theo, "board")).toMatchObject({ ok: true, value: [{ name: "general" }, { name: "private" }] });
    expect(call("participants.remove", { id: "t" }).ok).toBe(true);
    expect(read("private", theo, "page")).toMatchObject(refused("not_member"));
    expect(send(theo, "private", "Spoof", { actor: mira }).ok).toBe(false);
    expect(call("threads.list", {}, theo, "board")).toMatchObject(refused("not_member"));
    expect(read("private", mira, "page").ok).toBe(true);
    expect(call("participants.remove", { id: "m" }).ok).toBe(true);
    expect(read("private", mira, "page")).toMatchObject(refused("not_member"));
    expect(send(mira, "general", "Back")).toMatchObject(refused("not_member"));
    expect(read("private")).toMatchObject({ ok: true, value: [{ text: "Confidential" }] });
  });

  it("pages in order with an exclusive cursor and reading never consumes posts or produces effects", () => {
    for (const text of ["one", "two", "three", "four"]) expect(send(mira, "general", text).ok).toBe(true);
    const page = (after: number, limit: number) => call("messages.read", { thread: "general", after, limit }, theo);
    const effects = kernel.drainOutbox();
    expect(page(0, 2)).toMatchObject({ ok: true, value: [{ number: 1 }, { number: 2 }] });
    expect(page(1, 2)).toMatchObject({ ok: true, value: [{ number: 2 }, { number: 3 }] });
    expect(page(3, 2)).toMatchObject({ ok: true, value: [{ number: 4 }] });
    expect(page(4, 2)).toMatchObject({ ok: true, value: [] });
    expect(page(0, 2)).toMatchObject({ ok: true, value: [{ number: 1 }, { number: 2 }] });
    expect(page(-1, 2)).toMatchObject(refused("invalid_args"));
    expect(page(0, 1.5)).toMatchObject(refused("invalid_args"));
    expect(kernel.drainOutbox()).toEqual(effects);
  });

  it("validates every ref before first-DM creation and replays a keyed send exactly once", () => {
    const args = { thread: "dm-mira", text: "Files", refs: ["path:files/a", "path:outside"] };
    validate.mockImplementation(path => path.startsWith("files/"));
    expect(call("messages.send", args, theo, "once")).toMatchObject(refused("unknown_ref"));
    for (const refs of ["files/a", [null], [{ path: "files/a" }], [""], Array(1)]) {
      expect(call("messages.send", { ...args, refs }, theo, "once")).toMatchObject(refused("invalid_args"));
    }
    expect(call("threads.list")).toMatchObject({ ok: true, value: [{ name: "general" }] });
    expect(kernel.drainOutbox()).toEqual([]);
    args.refs.pop();
    const first = call("messages.send", args, theo, "once");
    expect(first).toMatchObject({ ok: true, value: { thread: pair, number: 1 } });
    expect(call("messages.send", args, theo, "once")).toEqual(first);
    expect(read(pair)).toMatchObject({ ok: true, value: [{ number: 1 }] });
    expect(kernel.drainOutbox()).toHaveLength(1);
  });

  it("rolls back the first post, DM and key together if the outbox write fails", () => {
    const args = { thread: "dm-mira", text: "First" };
    ids.mockImplementationOnce(() => { throw new Error("effect failed"); });
    expect(() => call("messages.send", args, theo, "first")).toThrow("effect failed");
    expect(call("threads.list")).toMatchObject({ ok: true, value: [{ name: "general" }] });
    expect(kernel.drainOutbox()).toEqual([]);
    const retry = call("messages.send", args, theo, "first");
    expect(retry).toMatchObject({ ok: true, value: { number: 1 } });
    expect(call("messages.send", args, theo, "first")).toEqual(retry);
    expect(kernel.drainOutbox()).toHaveLength(1);
  });
});

describe("thread storage", () => {
  it("enforces immutable history and scopes closure to the source-owned thread", () => {
    const dir = mkdtempSync(join(tmpdir(), "acf-messages-"));
    const file = join(dir, "team.sqlite3");
    try {
      const team = createKernel({ file, clock: () => 2 });
      const post = { actor: mira, op: "messages.send", args: { thread: "general", text: "Original" }, key: "once" };
      try {
        expect(team.dispatch({ actor: user, op: "participants.add", args: { id: "m", displayName: "Mira", userName: "User" } }).ok).toBe(true);
        expect(team.dispatch(post)).toMatchObject({ ok: true, value: { number: 1 } });
        expect(team.dispatch({ actor: mira, op: "messages.read", args: { thread: "general" }, key: "page" }).ok).toBe(true);
        expect(team.dispatch({ actor: mira, op: "threads.create", args: { name: "manual" } }).ok).toBe(true);
      } finally {
        team.close();
      }
      const store = new Store({ file });
      try {
        expect(store.db.prepare("SELECT key FROM dispatch_results").all()).toEqual([{ key: "once" }]);
        expect(() => store.db.exec("UPDATE messages SET text = 'edited'")).toThrow(/immutable/i);
        expect(() => store.db.exec("DELETE FROM messages")).toThrow(/immutable/i);
        expect(() => store.db.exec("INSERT OR REPLACE INTO messages SELECT * FROM messages")).toThrow(/immutable/i);
        store.transaction(() => {
          expect(createSourceThread(store, "decision", "decision-1", ["m"]).ok).toBe(true);
          expect(createSourceThread(store, "task", "task-1", ["m"]).ok).toBe(true);
          closeSourceThread(store, "decision", "decision-1");
          closeSourceThread(store, "task", "manual");
          closeSourceThread(store, "decision", "task-1");
        });
      } finally {
        store.db.close();
      }
      const reopened = createKernel({ file });
      try {
        expect(reopened.dispatch(post)).toMatchObject({ ok: true, value: { number: 1 } });
        expect(reopened.drainOutbox()).toHaveLength(1);
        expect(reopened.dispatch({ actor: mira, op: "messages.read", args: { thread: "general" } }))
          .toMatchObject({ ok: true, value: [{ number: 1, text: "Original" }] });
        expect(reopened.dispatch({ actor: mira, op: "threads.close", args: { thread: "task-1" } })).toMatchObject(refused("forbidden"));
        expect(reopened.dispatch({ actor: mira, op: "threads.list", args: {} })).toMatchObject({ ok: true, value: [
          { name: "general" }, { name: "manual", closed: false }, { name: "decision-1", source: "decision", closed: true },
          { name: "task-1", source: "task", closed: false },
        ] });
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
