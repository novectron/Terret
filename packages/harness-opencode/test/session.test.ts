import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { BusyError, RequestNotPendingError, type HarnessEvent, type HarnessSession } from "@terret/harness-api";
import { HarnessCatalog, SessionEvent } from "@terret/protocol";
import { OpenCodeHarness } from "../src/index.ts";
import { startServer } from "../src/server-process.ts";

const fixture = fileURLToPath(new URL("./fixtures/server.mjs", import.meta.url));
const harness = new OpenCodeHarness();
const prompt = [{ type: "text" as const, text: "Hi" }];
let cwd: string;
function setup(mode: string) {
  cwd = mkdtempSync(join(tmpdir(), "opencode-test-"));
  harness.configureCli({ executable: process.execPath, extraArgs: [fixture, cwd, mode] });
  return { cwd, mode: "ask" };
}
function requests() {
  return readFileSync(join(cwd, "requests"), "utf8").trim().split("\n").map(row => JSON.parse(row));
}
function collect(session: HarnessSession) {
  const events: HarnessEvent[] = [];
  void (async () => { for await (const event of session.events()) events.push(event); })();
  return events;
}
afterEach(async () => {
  await harness.dispose();
  rmSync(cwd, { recursive: true, force: true });
});

test("inspects the CLI without starting the server or loading models", async () => {
  setup("old");
  harness.configureCli({ executable: process.execPath, extraArgs: ["-e",
    "if (process.argv[1] === '--version') console.log('opencode v2.4.3')", "--"] });
  const update = await harness.updates.probe(async () => undefined);
  expect(update).toMatchObject({ version: "2.4.3", action: { command: ["opencode", "upgrade"], executablePolicy: "configured-cli" } });
  expect(update?.source).toBeUndefined();
  expect(requests).toThrow(/ENOENT/);
});

test("resolves the npm shim only when its native OpenCode binary exists", () => {
  setup("old");
  const shim = join(cwd, "opencode.cmd");
  writeFileSync(shim, "");
  harness.configureCli({ executable: shim });
  expect(harness.cliExecutable()).toBeUndefined();
  const bin = join(cwd, "node_modules", "@opencode", "cli", "bin");
  mkdirSync(bin, { recursive: true });
  const file = join(bin, "opencode.exe");
  writeFileSync(file, "");
  expect(harness.cliExecutable()).toBe(file);
});

test("reports the incompatible server version without a second launch", async () => {
  setup("old");
  expect(await harness.probe()).toMatchObject({ ready: false, version: "1.0.0", error: "OpenCode 2 is required." });
});

test.each(["old", "timeout"])("rejects %s servers and kills the child", async mode => {
  setup(mode);
  await expect(startServer(process.execPath, [fixture, cwd, mode], {}, 1200)).rejects.toThrow(mode === "old" ? "OpenCode 2" : "timed out");
  expect(() => process.kill(requests()[0].pid, 0)).toThrow();
});

test.each(["early", "late", "drop"])("correlates %s stream with native receipt, history and replacement instructions", async mode => {
  const config = setup(mode);
  const session = await harness.createSession({ ...config, role: "teamMember", teamInstructions: ["first role"] });
  const events = collect(session);
  const catalog = HarnessCatalog.parse(await session.catalog());
  expect(catalog.models[0]).toMatchObject({ id: "vendor/m", label: "Test", provider: "Vendor", efforts: [{ id: "high", label: "High" }] });
  expect(catalog.commands.map(c => c.name)).toEqual(["lint"]);
  expect(catalog.sessionOptions).toMatchObject([{ choices: [{ id: "build" }] }]);
  const { turnId } = await session.send(prompt, { clientMessageId: "dispatch-1", origin: "fabric" });
  await vi.waitFor(() => expect(events.find(e => e.type === "turn.completed")).toMatchObject({ turnId, outcome: "completed" }), { timeout: 3000 });
  expect(events.filter(e => e.type === "session.status").map(e => e.status)).toEqual(["idle", "working", "idle"]);
  expect(events).toContainEqual(expect.objectContaining({ type: "item.completed", item: expect.objectContaining({ text: "ok", turnId }) }));
  for (const event of events) SessionEvent.parse(event);
  const handle = session.handle();
  await session.close();
  const snapshot = await harness.history.read(handle);
  expect(snapshot.clientMessageTurns?.get("dispatch-1")).toBe(turnId);
  expect(snapshot.turnCompletions?.[turnId]?.outcome).toBe("completed");
  const resumed = await harness.resumeSession(handle, { ...config, role: "teamMember", teamInstructions: ["second role"] });
  await resumed.close();
  await (await harness.resumeSession(handle, config)).close();
  const calls = requests();
  expect(calls.filter(r => r.path.endsWith("/entries/terret")).map(r => [r.method, r.body.value]))
    .toEqual([["PUT", "first role"], ["PUT", "second role"], ["DELETE", undefined]]);
  expect(calls.find(r => r.path.endsWith("/prompt")).body).toMatchObject({ text: "Hi", id: turnId });
  expect(calls.findIndex(r => r.path === "/event")).toBeLessThan(calls.findIndex(r => r.path.endsWith("/prompt")));
});

test("uses the cursor alone for subsequent pages of native sessions", async () => {
  setup("pages");
  const ids = [];
  for await (const page of harness.history.list({ cwd })) ids.push(...page.map(s => s.nativeId));
  expect(ids).toEqual(["ses_one", "ses_two"]);
});

test("sends the catalog default on creation and leaves an unpinned resume alone", async () => {
  const config = setup("early");
  const session = await harness.createSession(config);
  expect(requests().find(r => r.path === "/session").body.model).toEqual({ providerID: "vendor", id: "m" });
  const handle = session.handle();
  await session.close();
  const resumed = await harness.resumeSession(handle, config);
  expect(requests().filter(r => r.body.model)).toHaveLength(1);
  await resumed.close();
});

test("resumes a native default variant without requesting an effort named default", async () => {
  const config = { ...setup("default-variant"), model: "vendor/m" };
  const session = await harness.resumeSession({ harness: harness.id, nativeId: "ses_one", cwd }, config);
  expect(session.settings().effort).toBeNull();
  expect(requests().find(r => r.body.model).body.model).toEqual({ providerID: "vendor", id: "m" });
  await session.close();
});

test("uses native per-file patches in the approval, tool result and history", async () => {
  const session = await harness.createSession(setup("edit"));
  const events = collect(session);
  await session.send(prompt);
  await vi.waitUntil(() => events.some(e => e.type === "turn.completed"));
  const changes = [{ path: "f", kind: "update", diff: expect.stringContaining("@@ -1,1 +1,1 @@\n-before\n+after\n") }];
  const id = "a1:tool:call";
  expect(events.find(e => e.type === "request.opened")).toMatchObject({ request: { itemId: id, kind: "file_change", changes } });
  expect(events.find(e => e.type === "item.completed" && e.item.kind === "tool")).toMatchObject({ item: { id, changes } });
  await session.close();
  const snapshot = await harness.history.read(session.handle());
  expect(snapshot.items.find(i => i.kind === "tool")).toMatchObject({ id, changes });
});

test("waits for provider discovery before resolving the selected model", async () => {
  const session = await harness.createSession({ ...setup("discovering"), model: "vendor/m" });
  expect((await session.catalog()).models[0]?.id).toBe("vendor/m");
  await session.close();
});

test("rejects a mismatched native send receipt", async () => {
  const session = await harness.createSession(setup("mismatch"));
  await expect(session.send(prompt)).rejects.toThrow("unrelated receipt");
});

test("projects plans, child sessions, shell activity and resumed usage from OpenCode", async () => {
  const config = setup("parity");
  const session = await harness.resumeSession({ harness: harness.id, nativeId: "ses_one", cwd }, config);
  const events = collect(session);
  expect(session.tasks.list()).toMatchObject([{ nativeId: "terminal", kind: "terminal", title: "build" }]);
  const { turnId } = await session.send(prompt);
  await vi.waitUntil(() => events.some(e => e.type === "usage.updated"), { timeout: 5000 });
  expect(events.find(e => e.type === "usage.updated")).toMatchObject({
    usage: { contextTokens: 160, contextWindow: 64000, totalTokens: 230, cost: { amount: 2.25, currency: "USD" } },
    turn: { turnId, costUsd: 0.25, inputTokens: 140, cachedInputTokens: 30, cacheWriteTokens: 10, totalTokens: 160 },
  });
  const todo = { kind: "todo", entries: [{ text: "Review", status: "in_progress" }] };
  expect(events.find(e => e.type === "item.completed" && e.item.kind === "todo")).toMatchObject({ item: todo });
  expect(events.find(e => e.type === "child.updated")).toMatchObject({ child: {
    rootTurnId: turnId, parentItemId: "a1:tool:call2", subagent: { harness: "opencode" }, status: "completed",
  } });
  expect(events.find(e => e.type === "child.item")).toMatchObject({ childId: "ses_child" });
  expect(events.find(e => e.type === "request.opened")).toMatchObject({ request: {
    rememberedRule: "*.ts", choices: [{ id: "allow" }, { id: "always", label: "Always allow" }, { id: "deny" }],
  } });
  await session.respond("permit", { kind: "approval_choice", id: "always" });
  expect(requests().at(-1).body.decision).toBe("always");
  await vi.waitUntil(() => events.some(e => e.type === "turn.completed"));
  expect(session.tasks.list()).toEqual([]);
  for (const event of events) SessionEvent.parse(event);
  const handle = session.handle();
  await session.close();
  const { items } = await harness.history.read(handle);
  expect(items.slice(1)).toMatchObject([todo, { kind: "tool", name: "todowrite" }, { kind: "tool", tool: "subagent" },
    { kind: "tool", name: "task" }, { kind: "todo", entries: [{ text: "Done", status: "completed" }] }]);
  expect(await harness.history.readChildren(handle, items)).toMatchObject([
    { id: "ses_child", items: [{ kind: "user_message" }, { kind: "assistant_message", text: "Looks good" }] },
  ]);
});

test("isolates authenticated tools and revokes bindings on close", async () => {
  const config = setup("late");
  const revoke = vi.fn();
  const sessions = await Promise.all(["token-one", "token-two"].map(token => harness.createSession({ ...config,
    role: "teamMember", teamInstructions: ["Use Terret tools."], toolServers: [{
    kind: "http", name: "terret", url: "http://127.0.0.1:1234", tokenEnvVar: "UNUSED", token,
    revoke, preapprovedTools: ["terret_guide"],
  }] })));
  const calls = requests().filter(r => r.path.endsWith("/mcp/terret"));
  expect(new Set(calls.map(r => r.pid)).size).toBe(2);
  expect(calls.map(r => r.body.config.headers.Authorization).sort()).toEqual(["Bearer token-one", "Bearer token-two"]);
  expect(requests().find(r => r.path === "/session").body.permissions).toEqual([
    { action: "*", resource: "*", effect: "ask" }, { action: "terret_terret_guide", resource: "*", effect: "allow" },
  ]);
  const events = collect(sessions[0]!);
  await sessions[0]!.send(prompt, { origin: "fabric", clientMessageId: "dispatch" });
  await vi.waitFor(() => expect(events.some(e => e.type === "turn.completed")).toBe(true), { timeout: 5000 });
  expect(JSON.stringify(events)).toContain("Bearer [redacted]");
  expect(JSON.stringify(events)).not.toContain("token-one");
  await Promise.all(sessions.map(session => session.close()));
  expect(revoke).toHaveBeenCalledTimes(2);
});

test("updates native choices, executes a command and compacts", async () => {
  const session = await harness.createSession(setup("late"));
  const events = collect(session);
  const selected = await session.updateSettings({ model: "vendor/m", effort: "high", mode: "full-access",
    adapterOptions: { agent: "build" } });
  expect(selected).toMatchObject({ model: "vendor/m", effort: "high", mode: "full-access" });
  expect(requests().at(-1).body.model).toEqual({ providerID: "vendor", id: "m", variant: "high" });
  await session.send([{ type: "text", text: "/lint all" }]);
  await vi.waitFor(() => expect(events.some(e => e.type === "turn.completed")).toBe(true), { timeout: 5000 });
  expect(requests().at(-1).body).toMatchObject({ name: "lint", text: "all" });
  await session.compact();
  await vi.waitFor(() => expect(events.filter(e => e.type === "turn.completed")).toHaveLength(2), { timeout: 5000 });
  expect(events).toContainEqual(expect.objectContaining({ type: "item.completed", item: expect.objectContaining({ kind: "compaction" }) }));
});

test.each(["early", "late", "lost", "cancel", "next"])("checks the native turn for a team steer with %s delivery", async mode => {
  const session = await harness.createSession(setup("steer-" + mode));
  const events = collect(session);
  const { turnId } = await session.send(prompt, { origin: "fabric" });
  expect(session.steerReceipts).toBe(true);
  const send = session.steer(prompt, { origin: "fabric", clientMessageId: "target", expectedTurnId: turnId });
  if (mode === "cancel") await expect(send).rejects.toBeInstanceOf(BusyError);
  else if (mode === "next") await expect(send).rejects.toThrow(/confirm delivery/);
  else {
    await expect(send).resolves.toBe("msg_terret_target");
    await vi.waitFor(() => expect(events.filter(e => e.type === "item.completed" && e.item.id === "msg_terret_target")).toHaveLength(1));
  }
  await session.interrupt();
});

test("keeps Stop available when a team prompt has no delivery event", async () => {
  const session = await harness.createSession(setup("steer-stop"));
  const events = collect(session);
  const { turnId } = await session.send(prompt, { origin: "fabric" });
  const pending = session.steer(prompt, { origin: "fabric", clientMessageId: "target", expectedTurnId: turnId });
  const result = expect(pending).rejects.toThrow(/confirm delivery/);
  await vi.waitFor(() => expect(requests().some(r => r.body?.delivery === "steer")).toBe(true));
  await session.interrupt();
  await result;
  expect(events.some(e => e.type === "turn.completed" && e.outcome === "interrupted")).toBe(true);
  expect(events.some(e => e.type === "item.completed" && e.item.id === "msg_terret_target")).toBe(false);
});

test("answers forms, handles already answered permission, steers and interrupts", async () => {
  const session = await harness.createSession(setup("ask"));
  const events = collect(session);
  const { turnId } = await session.send(prompt);
  await expect(session.send(prompt)).rejects.toBeInstanceOf(BusyError);
  await vi.waitFor(() => expect(events.filter(e => e.type === "request.opened")).toHaveLength(2), { timeout: 5000 });
  await expect(session.respond("p", { kind: "decision", decision: "allow" })).rejects.toBeInstanceOf(RequestNotPendingError);
  await session.respond("q", { kind: "answers", answers: { value: ["A"] } });
  expect(requests().find(r => r.path.endsWith("/form/q/reply")).body.answer.value).toBe("a");
  const id = await session.steer(prompt, { expectedTurnId: turnId });
  const ack = vi.fn();
  await session.interrupt(true, turnId, ack);
  expect(ack).toHaveBeenCalledOnce();
  expect(events).toContainEqual(expect.objectContaining({ type: "item.completed", item: expect.objectContaining({ id, turnId }) }));
  await vi.waitFor(() => expect(events.find(e => e.type === "turn.completed")).toMatchObject({ outcome: "interrupted" }), { timeout: 5000 });
  expect(events.filter(e => e.type === "session.status").map(e => e.status))
    .toEqual(["idle", "working", "awaiting-input", "working", "idle"]);
});

test("forks exactly after the first turn and reverts the second without touching files", async () => {
  const session = await harness.createSession(setup("late"));
  const events = collect(session);
  const first = await session.send(prompt);
  await vi.waitFor(() => expect(events.findLast(e => e.type === "turn.completed")).toMatchObject(first), { timeout: 5000 });
  const second = await session.send(prompt);
  await vi.waitFor(() => expect(events.findLast(e => e.type === "turn.completed")).toMatchObject(second), { timeout: 5000 });
  const fork = await session.fork({ ...first, position: "after" });
  expect(fork.sourceTurns?.get(first.turnId)).toBe("copy_" + first.turnId);
  expect(fork.sourceTurns?.has(second.turnId)).toBe(false);
  await session.rewind(second.turnId);
  expect(requests().find(r => r.path.endsWith("/revert/stage")).body).toEqual({ messageID: second.turnId, files: false });
  expect(requests().at(-1).path).toMatch(/revert\/commit$/);
});
