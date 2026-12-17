import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createKernel, type Actor, type Kernel, type Role } from "../src/index.ts";

const user: Actor = { kind: "user" };
const host: Actor = { kind: "host" };
const agent = (id: string): Actor => ({ kind: "agent", id });
let kernel: Kernel;

beforeEach(() => {
  let sequence = 0;
  kernel = createKernel({ file: ":memory:", clock: () => 100, ids: () => `effect-${++sequence}` });
});
afterEach(() => kernel.close());

function call(op: string, args: unknown, actor: Actor = user) {
  return kernel.dispatch({ actor, op: `participants.${op}`, args });
}

function add(id: string, role: Role = "Contributor") {
  expect(call("add", { id, displayName: id, role, userName: "User" })).toMatchObject({ ok: true });
}

const forbidden = { ok: false, error: { code: "forbidden" } };

describe("participants", () => {
  it("reserves the broadcast mention as a member name", () => {
    const result = kernel.dispatch({ actor: { kind: "host" }, op: "participants.add",
      args: { id: "someone", displayName: " eVeRyOnE ", userName: "User" } });
    expect(result).toMatchObject({ ok: false, error: { code: "reserved_name" } });
  });
  it("lists active participants in join order and keeps removed participants addressable by id", () => {
    const mira = { id: "m", displayName: "Mira Lee", role: "Contributor", permissions: ["implement", "review"], removed: false };
    const theo = { id: "t", displayName: "Theo", role: "Reviewer", permissions: ["review"], removed: false };
    expect(call("add", { id: "m", displayName: " [Mi](ra)\n Lee #", userName: "User" }, host))
      .toMatchObject({ ok: true, value: mira });
    expect(call("add", { id: "t", displayName: "Theo", role: "Reviewer", userName: "User" }))
      .toMatchObject({ ok: true, value: theo });
    expect(call("list", {}, agent("m"))).toMatchObject({ ok: true, value: [mira, theo] });
    expect(call("get", { id: "t" }, agent("m"))).toMatchObject({ ok: true, value: theo });

    const removed = { ...mira, removed: true };
    expect(call("remove", { id: "m" }, host)).toMatchObject({ ok: true, value: removed });
    expect(call("get", { id: "m" })).toMatchObject({ ok: true, value: removed });
    expect(call("list", {})).toMatchObject({ ok: true, value: [theo] });
    expect(call("remove", { id: "m" })).toMatchObject({ ok: true, value: removed });
    expect(kernel.drainOutbox()).toEqual([
      { id: "effect-1", kind: "participant.removed", payload: { participantId: "m" }, created_at: 100 },
    ]);
    expect(kernel.dispatch({ actor: user, op: "raise", args: { kind: "role", body: { agent: "m", role: "Supervisor" } } })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(call("get", { id: "missing" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(call("remove", { id: "missing" })).toMatchObject({ ok: false, error: { code: "not_found" } });
  });

  it("uses the bound actor for membership and management authority", () => {
    add("lead", "Administrator");
    const forged = { id: "other", displayName: "Other", userName: "User", actor: user };
    expect(call("add", forged, agent("lead"))).toMatchObject(forbidden);
    expect(call("remove", { id: "lead", actor: host }, agent("lead"))).toMatchObject(forbidden);
    expect(call("list", {}, agent("other"))).toMatchObject({ ok: false, error: { code: "not_member" } });
    expect(call("remove", { id: "lead" })).toMatchObject({ ok: true });
    expect(call("list", {}, agent("lead"))).toMatchObject({ ok: false, error: { code: "not_member" } });
  });

  it.each(["[YOU]", "uS#eR", "The\r\nUser", "f(L)oW"])("refuses reserved name %j after sanitizing", displayName => {
    expect(call("add", { id: "a", displayName, userName: "[Fl]ow" })).toMatchObject({
      ok: false, error: { code: "reserved_name" },
    });
    expect(call("list", {})).toMatchObject({ ok: true, value: [] });
  });

  it("reserves sanitized names case-insensitively and keeps both name and identity after removal", () => {
    const original = { id: "a", displayName: "[É]cho", userName: "User" };
    const sameName = { ...original, id: "b", displayName: " éC#hO " };
    expect(call("add", original)).toMatchObject({ ok: true, value: { displayName: "Écho" } });
    expect(call("add", sameName)).toMatchObject({ ok: false, error: { code: "name_taken" } });
    expect(call("remove", { id: "a" })).toMatchObject({ ok: true });
    expect(call("add", sameName)).toMatchObject({ ok: false, error: { code: "name_taken" } });
    expect(call("add", { ...original, displayName: "New name" })).toMatchObject({ ok: false, error: { code: "id_taken" } });
  });

  it("returns refusals for malformed arguments", () => {
    const valid = { id: "a", displayName: "Mira", userName: "User" };
    for (const args of [null, [], {}, { ...valid, id: "" }, { ...valid, displayName: "[()]#" },
      { ...valid, userName: null }, { ...valid, role: "toString" }]) {
      expect(call("add", args)).toMatchObject({ ok: false, error: { code: "invalid_args" } });
    }
    add("a");
    expect(kernel.dispatch({ actor: user, op: "raise", args: { kind: "role", body: { agent: "a", role: "__proto__" } } })).toMatchObject({ ok: false, error: { code: "invalid_args" } });
    expect(call("get", { id: "a" })).toMatchObject({ ok: true, value: { role: "Contributor" } });
  });
});

describe("role presets and authority", () => {
  it.each([
    ["Contributor", ["implement", "review"]],
    ["Implementor", ["implement"]],
    ["Reviewer", ["review"]],
    ["Administrator", ["implement", "review", "supervise"]],
    ["Supervisor", ["supervise"]],
  ] as const)("%s grants exactly its preset permissions", (role, permissions) => {
    add("member", role);
    expect(call("get", { id: "member" })).toMatchObject({ ok: true, value: { role, permissions } });
  });

  const changeRole = (id: string, role: Role, actor: Actor = user) =>
    kernel.dispatch({ actor, op: "raise", args: { kind: "role", body: { agent: id, role } } });

  it.each(["Administrator", "Supervisor"] as const)("%s can change only roles strictly below its tier", role => {
    add("lead", role);
    add("peer", "Supervisor");
    add("worker", "Implementor");
    const change = (id: string, role: Role) => changeRole(id, role, agent("lead"));
    expect(change("worker", "Reviewer")).toMatchObject({ ok: true, value: { state: "approved" } });
    expect(change("worker", "Supervisor")).toMatchObject({ ok: true, value: { state: "open" } });
    expect(change("worker", "Administrator")).toMatchObject({ ok: true, value: { state: "open" } });
    expect(change("peer", "Contributor")).toMatchObject({ ok: true, value: { state: "open" } });
    expect(change("lead", "Implementor")).toMatchObject({ ok: true, value: { state: "open" } });
    expect(call("get", { id: "worker" })).toMatchObject({ ok: true, value: { role: "Reviewer" } });
  });

  it.each(["Contributor", "Implementor", "Reviewer"] as const)("%s needs approval to change a peer's role", role => {
    add("member", role);
    add("other", "Implementor");
    expect(changeRole("other", "Reviewer", agent("member"))).toMatchObject({ ok: true, value: { state: "open" } });
  });

  it("takes promotions and demotions by the user into account on the very next dispatch", () => {
    add("member");
    add("worker");
    const changeWorker = () => changeRole("worker", "Reviewer", agent("member"));
    expect(changeWorker()).toMatchObject({ ok: true, value: { state: "open" } });
    expect(changeRole("member", "Supervisor", host)).toMatchObject({ error: { code: "forbidden" } });
    expect(changeRole("member", "Supervisor")).toMatchObject({ ok: true });
    expect(changeWorker()).toMatchObject({ error: { code: "unread_items" } });
    expect(changeWorker()).toMatchObject({ ok: true, value: { state: "approved" } });
    expect(changeRole("member", "Implementor")).toMatchObject({ ok: true });
    expect(changeWorker()).toMatchObject({ error: { code: "unread_items" } });
    expect(changeWorker()).toMatchObject({ ok: true, value: { state: "open" } });
    expect(changeRole("member", "Administrator")).toMatchObject({ ok: true });
    expect(call("remove", { id: "member" })).toMatchObject({ ok: true });
    expect(changeWorker()).toMatchObject({ ok: false, error: { code: "not_member" } });
  });
});
