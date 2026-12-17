import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BusyError, type HarnessEvent, type SessionConfig } from "@terret/harness-api";
import { AcpAgent, HarnessCatalog, SessionEvent, type UserInput } from "@terret/protocol";
import { AcpHarness, createAcpHarness, type AcpSession } from "../src/index.ts";

const scratch = new Map<AcpHarness, string>();
afterEach(async () => {
  for (const [agent, cwd] of scratch) {
    await agent.dispose();
    rmSync(cwd, { recursive: true, force: true });
  }
  scratch.clear();
});

class QuickTitles extends AcpHarness {
  protected override get titleWaitMs() { return 300; }
  protected override get titleTimeoutMs() { return 300; }
}

function fixture(scenario = "normal", make = createAcpHarness) {
  const cwd = mkdtempSync(join(tmpdir(), "acp-test-"));
  const log = join(cwd, "calls.jsonl");
  const args = [fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url)), scenario, log, "literal & | "];
  const agent = make("acp-fake", { displayName: "Test", command: process.execPath,
    args, env: { EXAMPLE: "env" }, enabled: true });
  scratch.set(agent, cwd);
  const config: SessionConfig = { cwd, mode: "default" };
  const calls = () => readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const methods = () => calls().map(c => c.method);
  const handle = { harness: agent.id, nativeId: "native", cwd };
  return { agent, config, cwd, calls, methods, handle };
}

function record(session: AcpSession) {
  const events: HarnessEvent[] = [];
  void (async () => { for await (const event of session.events()) events.push(event); })();
  const wait = async <T extends HarnessEvent["type"]>(type: T, index = 0) => {
    const event = await vi.waitUntil(() => events.filter(e => e.type === type)[index], { timeout: 4500, interval: 10 });
    return event as Extract<HarnessEvent, { type: T }>;
  };
  return { events, wait };
}

function input(text: string): UserInput { return [{ type: "text", text }]; }

function tools(revoke: () => void, token = "test-secret"): SessionConfig["toolServers"] {
  return [{ kind: "http", tokenEnvVar: "NO_TOKEN", url: "http://127.0.0.1:1234", name: "test", token, revoke }];
}

it("initializes without creating a session, rejects incompatible versions and identifies signed-out agents", async () => {
  const { agent, methods, calls } = fixture();
  expect(await agent.probe()).toMatchObject({ ready: true, installed: true, auth: { state: "unknown" } });
  expect(methods()).toEqual(["initialize", "auth/status"]);
  expect(calls()[0].params.clientCapabilities).toMatchObject({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
  expect(await fixture("invalid").agent.probe()).toMatchObject({ ready: false, error: expect.stringMatching(/version 1/) });
  expect(await fixture("unauthenticated").agent.probe()).toMatchObject({ ready: false, auth: { state: "signed-out" } });
});

it("appends terminal sign-in arguments and environment only to the configured agent", async () => {
  const { agent } = fixture("unauthenticated");
  agent.configureCli({ extraArgs: ["--flag"] });
  const probe = await agent.probe();
  expect(probe).toMatchObject({ terminalLogin: true, auth: { state: "signed-out" } });
  const login = agent.terminalLogin()!;
  expect(login.command[0]).toBe(probe.path);
  expect(login.command.slice(-4)).toEqual(["literal & | ", "--flag", "--login", "x y"]);
  expect(login.env).toEqual({ EXAMPLE: "login" });
  expect(JSON.stringify(probe)).not.toContain("--login");
  agent.configureCli({});
  expect(agent.terminalLogin()).toBeUndefined();
  const other = fixture();
  await other.agent.probe();
  expect(other.agent.terminalLogin()).toBeUndefined();
});

it("forks the current conversation only when the agent advertises fork and resume", async () => {
  const { agent, config, calls, handle } = fixture("fork");
  const live = await agent.createSession(config);
  expect((await live.catalog()).availability?.fork).toBe(true);
  await expect(live.fork({ turnId: "past", position: "after" })).rejects.toThrow(/full/);
  expect(await live.fork()).toEqual({ ...handle, nativeId: "separate" });
  expect(live.handle()).toEqual(handle);
  expect(calls().slice(-2)).toEqual([
    { method: "session/fork", params: { sessionId: "native", cwd: config.cwd, mcpServers: [] } },
    { method: "session/close", params: { sessionId: "separate" } },
  ]);
  for (const scenario of ["normal", "new-only", "same-id"]) {
    const other = fixture(scenario);
    const session = await other.agent.createSession(other.config);
    await expect(session.fork()).rejects.toThrow(/cannot fork|separate/);
    expect(other.methods().includes("session/fork")).toBe(scenario === "same-id");
    expect(other.methods()).not.toContain("session/close");
  }
});

it("keeps native cost units and records cumulative USD as a per-turn difference on resume", async () => {
  const { agent, config, handle } = fixture();
  const previousItems = [{ kind: "user_message" as const, id: "p", turnId: "past", input: input("hello"),
    status: "completed" as const, startedAt: 1, completedAt: 2 }];
  const resume = agent.prepareResume(config, { previousCwd: config.cwd, previousItems, costBaseline: { turnId: "past", totalUsd: 1 } });
  expect(agent.prepareResume(config, { previousCwd: config.cwd, previousItems,
    costBaseline: { turnId: "older", totalUsd: 1 } }).previousCostUsd).toBeUndefined();
  const live = await agent.resumeSession(handle, { ...config, ...resume });
  const { wait } = record(live);
  const { turnId } = await live.send(input("usd"));
  await wait("turn.completed");
  expect(await wait("usage.updated", 1)).toMatchObject({
    usage: { cost: { amount: 5, currency: "USD" }, costBaseline: { turnId, totalUsd: 5 } }, turn: { turnId, costUsd: 4 },
  });
  await live.send(input("credits"));
  const credits = await wait("usage.updated", 3);
  expect(credits.usage.cost).toEqual({ amount: 5, currency: "credits" });
  expect(credits.turn).toBeUndefined();
});

it("shares temporary catalog discovery, receives late commands, deletes only its own probe and prefers read-only options", async () => {
  const { agent, cwd, methods } = fixture();
  const [a, b] = await Promise.all([agent.catalog(cwd), agent.catalog(cwd)]);
  expect(a).toBe(b);
  expect(HarnessCatalog.parse(a).commands[0]?.name).toBe("late");
  expect(methods()).toEqual(["initialize", "auth/status", "session/new", "session/close", "session/delete"]);
  const other = fixture("options");
  await other.agent.catalog(other.cwd);
  expect(other.methods()).toEqual(["initialize", "auth/status", "session/options"]);
});

it("normalizes streaming replies, tool snapshots, diffs, plans and usage while suppressing user echoes", async () => {
  const { agent, config, calls } = fixture();
  const live = await agent.createSession(config);
  const { events, wait } = record(live);
  const check = vi.fn();
  const { turnId } = await live.send(input("/late"), { clientMessageId: "client", beforeDispatch: async () => check });
  expect(check).toHaveBeenCalledOnce();
  expect(await wait("turn.completed")).toMatchObject({ turnId, outcome: "completed" });
  for (const e of events) SessionEvent.parse(e);
  const items = events.filter(e => e.type === "item.completed").map(e => e.item);
  expect(items.map(i => i.kind)).toEqual(["user_message", "reasoning", "assistant_message", "tool", "assistant_message", "todo"]);
  expect(items[2]).toMatchObject({ text: "literal & | env" });
  expect(items[3]).toMatchObject({ tool: "edit", input: { file: "f" }, changes: [{ kind: "update",
    diff: "--- a/f\n+++ b/f\n@@ -2,1 +2,1 @@\n-b\n+c\n" }] });
  expect(events).toContainEqual({ type: "title.updated", title: "New title" });
  expect(await wait("usage.updated")).toMatchObject({ usage: { contextTokens: 20, contextWindow: 100 } });
  expect(calls().at(-1).params.prompt).toEqual(input("/late"));
  expect(events.some(e => e.type === "catalog.updated" && !e.catalog.commands.length)).toBe(true);
});

it("refreshes per-model efforts before setting them and validates dynamic options and fallback modes", async () => {
  const { agent, config } = fixture();
  const live = await agent.createSession(config);
  expect(await live.updateSettings({ model: "b", effort: "high", adapterOptions: { toggle: true, mode: "work" } }))
    .toMatchObject({ model: "b", effort: "high", adapterOptions: { toggle: true, mode: "work" } });
  expect((await live.catalog()).models[0]?.efforts).toEqual([]);
  await expect(live.updateSettings({ adapterOptions: { toggle: "yes" } })).rejects.toThrow(/available/);
});

it.each([["yes", "completed"], ["stop", "declined"]])("keeps the proposed diff after choosing %s and marks the edit %s", async (id, status) => {
  const { agent, config } = fixture();
  const live = await agent.createSession(config);
  const { wait, events } = record(live);
  await live.send(input("edit"));
  const { request } = await wait("request.opened");
  const changes = [{ path: "f", kind: "update", diff: "--- a/f\n+++ b/f\n@@ -2,1 +2,1 @@\n-b\n+c\n" }];
  expect(request).toMatchObject({ kind: "file_change", changes, choices: [{ id: "yes" }, { id: "stop" }] });
  await live.respond(request.id, { kind: "approval_choice", id });
  await wait("turn.completed");
  expect(events.filter(e => e.type === "item.completed" && e.item.kind === "tool"))
    .toMatchObject([{ item: { id: request.itemId, status, changes } }]);
});

it("preserves exact approval options, rejects stale and fabricated responses, and redacts launch headers", async () => {
  const { agent, config, calls, cwd } = fixture();
  expect(await agent.supportsHttpTools(cwd)).toBe(true);
  const revoke = vi.fn();
  const live = await agent.createSession({ ...config, toolServers: tools(revoke) });
  const { wait, events } = record(live);
  await live.send(input("permission"));
  const { request } = await wait("request.opened");
  expect(request).toMatchObject({ kind: "tool", choices: [{ id: "yes", label: "Only this time" }] });
  await expect(live.respond(request.id, { kind: "approval_choice", id: "bad" })).rejects.toThrow();
  await live.respond(request.id, { kind: "approval_choice", id: "yes" });
  await wait("turn.completed");
  await expect(live.respond(request.id, { kind: "approval_choice", id: "yes" })).rejects.toThrow();
  await live.send(input("echo"));
  await wait("turn.completed", 1);
  expect(JSON.stringify(events)).not.toContain("test-secret");
  expect(calls().find(c => c.method === "session/new").params.mcpServers[0].headers)
    .toEqual([{ name: "Authorization", value: "Bearer test-secret" }]);
  await live.close();
  expect(revoke).toHaveBeenCalledOnce();
});

it("settles pending permissions and waits for the prompt's cancellation acknowledgment", async () => {
  const { agent, config } = fixture();
  const live = await agent.createSession(config);
  const { wait } = record(live);
  const { turnId } = await live.send(input("permission"));
  await wait("request.opened");
  await expect(live.send(input("busy"))).rejects.toBeInstanceOf(BusyError);
  const ack = vi.fn();
  const stopped = live.interrupt(true, turnId, ack);
  await wait("request.resolved");
  expect(ack).not.toHaveBeenCalled();
  await stopped;
  expect(ack).toHaveBeenCalledOnce();
  expect(await wait("turn.completed")).toMatchObject({ outcome: "interrupted", stoppedByUser: true });
});

it("terminates a stuck process without pretending cancellation was acknowledged", async () => {
  const { agent, config } = fixture("stuck");
  const live = await agent.createSession(config);
  const { wait } = record(live);
  const { turnId } = await live.send(input("wait"));
  const ack = vi.fn();
  await live.interrupt(true, turnId, ack);
  expect(ack).not.toHaveBeenCalled();
  expect(await wait("turn.completed")).toMatchObject({ outcome: "failed", stoppedByUser: true });
  expect(live.needsRestart).toBe(true);
});

it.each(["denied", "no-http"])("revokes credentials on launch failure (%s)", async scenario => {
  const { agent, config } = fixture(scenario);
  const revoke = vi.fn();
  await expect(agent.createSession({ ...config, toolServers: tools(revoke) })).rejects.toThrow(/Sign in|HTTP/);
  expect(revoke).toHaveBeenCalledOnce();
});

it("restarts after process death with fresh credentials and prefers resume to load", async () => {
  const { agent, config, methods, calls } = fixture("resume");
  const revoke = vi.fn();
  const live = await agent.createSession({ ...config, toolServers: tools(revoke),
    onRestart: () => ({ ...config, toolServers: tools(revoke, "fresh-token") }) });
  const { wait } = record(live);
  await live.send(input("die"));
  expect(await wait("turn.completed")).toMatchObject({ outcome: "failed", failure: "exit" });
  expect(revoke).toHaveBeenCalledOnce();
  await live.send(input("next"));
  await wait("turn.completed", 1);
  expect(methods()).not.toContain("session/load");
  expect(calls().find(c => c.method === "session/resume").params.mcpServers[0].headers[0].value).toBe("Bearer fresh-token");
  await live.close();
  expect(revoke).toHaveBeenCalledTimes(2);
});

it("quarantines load replay and preserves native errors without exposing private details", async () => {
  const { agent, config, handle } = fixture();
  const live = await agent.resumeSession(handle, config);
  const { wait, events } = record(live);
  await live.send(input("error"));
  expect(await wait("turn.completed")).toMatchObject({ outcome: "failed" });
  await live.send(input("refusal"));
  expect(await wait("turn.completed", 1)).toMatchObject({ error: expect.stringContaining("refusal") });
  expect(JSON.stringify(events)).not.toMatch(/past|sensitive/);
  expect(live.handle()).toEqual(handle);
});

it("never creates a fresh session for an unsupported resume", async () => {
  const { agent, config, handle, methods } = fixture("new-only");
  await expect(agent.resumeSession(handle, config)).rejects.toThrow(/cannot resume/);
  expect(methods()).not.toContain("session/new");
  expect(agent.capabilities.nativeImport).toBe(false);
});

describe("suggested titles", () => {
  const quick = (scenario: string) => fixture(scenario, (id, definition) => new QuickTitles(id, AcpAgent.parse(definition)));
  async function firstTurn(scenario: string, config?: Partial<SessionConfig>) {
    const f = quick(scenario);
    const live = await f.agent.createSession({ ...f.config, ...config });
    const recorded = record(live);
    const { turnId } = await live.send(input("Why do tides happen?"));
    await recorded.wait("turn.completed");
    return { ...f, live, turnId: turnId!, ...recorded };
  }
  const titleRequests = (calls: () => { method: string; params: { prompt?: { text: string }[] } }[]) =>
    calls().filter(c => c.method === "session/prompt" && c.params.prompt?.[0]?.text.startsWith("Generate a thread title"));

  it("asks in a throwaway conversation that it deletes, and keeps the title in Terret", async () => {
    const { live, turnId, calls } = await firstTurn("untitled");
    expect(await live.suggestTitle!(turnId)).toBe("Tides and the Moon");
    const [request] = titleRequests(calls);
    expect(request!.params.prompt![0]!.text).toContain("<user_prompt>\nWhy do tides happen?\n</user_prompt>");
    const methods = calls().map(c => c.method);
    expect(methods.slice(methods.lastIndexOf("session/prompt"))).toEqual(["session/prompt", "session/close", "session/delete"]);
    await expect(live.setSuggestedTitle!("Tides and the Moon")).resolves.toBeUndefined();
  });

  it("never asks an agent that names conversations itself", async () => {
    const { live, turnId, calls, events } = await firstTurn("normal");
    expect(events).toContainEqual({ type: "title.updated", title: "New title" });
    expect(await live.suggestTitle!(turnId)).toBeUndefined();
    expect(titleRequests(calls)).toEqual([]);
  });

  it("waits for a title the agent sends just after its reply instead of asking", async () => {
    const { live, turnId, calls, wait } = await firstTurn("late-title");
    expect(await live.suggestTitle!(turnId)).toBeUndefined();
    expect(await wait("title.updated")).toEqual({ type: "title.updated", title: "Late title" });
    expect(titleRequests(calls)).toEqual([]);
    // Later conversations with the same agent skip the wait as well as the request.
    const next = await live.send(input("And the Sun?"));
    await wait("turn.completed", 1);
    expect(await live.suggestTitle!(next.turnId!)).toBeUndefined();
    expect(titleRequests(calls)).toEqual([]);
  });

  it("skips agents that cannot delete the throwaway conversation", async () => {
    const { live, turnId, calls } = await firstTurn("no-delete");
    expect(await live.suggestTitle!(turnId)).toBeUndefined();
    expect(calls().filter(c => c.method === "session/new")).toHaveLength(1);
  });

  it("gives up on an agent that does not answer without disturbing the conversation", async () => {
    const { live, turnId, wait } = await firstTurn("title-hangs");
    expect(await live.suggestTitle!(turnId)).toBeUndefined();
    await live.send(input("Still there?"));
    expect(await wait("turn.completed", 1)).toMatchObject({ outcome: "completed" });
  });

  it("only names a conversation from a completed turn it saw", async () => {
    const { live, calls } = await firstTurn("untitled");
    expect(await live.suggestTitle!("other-turn")).toBeUndefined();
    expect(titleRequests(calls)).toEqual([]);
  });

  it("ignores the agent's own titles when automatic naming is off", async () => {
    const { events } = await firstTurn("normal", { autoTitle: () => false });
    expect(events.some(e => e.type === "title.updated")).toBe(false);
  });
});

describe("team members", () => {
  const member = { role: "teamMember", mode: "ask", teamInstructions: ["Team rules", "Your role"] } as const;

  it("says which capabilities an agent lacks for teams", async () => {
    expect((await fixture("team").agent.probe()).team).toEqual({ capable: true });
    expect((await fixture("team-resume").agent.probe()).team).toEqual({ capable: true });
    const reason = async (scenario: string) => (await fixture(scenario).agent.probe()).team;
    expect(await reason("normal")).toEqual({ capable: false, reason: expect.stringMatching(/: native instructions\.$/) });
    expect(await reason("no-http")).toEqual({ capable: false, reason: expect.stringMatching(/: HTTP tools, native instructions\.$/) });
    expect(await reason("new-only")).toEqual({ capable: false, reason: expect.stringMatching(/: native instructions, resuming conversations\.$/) });
    expect(await reason("invalid")).toEqual({ capable: false, reason: expect.stringMatching(/version 1/) });
  });

  it.each([["team", "session/load"], ["team-resume", "session/resume"]])("passes team rules natively to new and reopened conversations (%s)", async (scenario, reopen) => {
    const { agent, config, calls, handle } = fixture(scenario);
    await (await agent.createSession({ ...config, ...member, instructions: "Core" })).close();
    await agent.resumeSession(handle, { ...config, ...member, teamInstructions: ["Newer rules"] });
    const sent = (method: string) => calls().find(c => c.method === method).params.systemPrompt;
    expect(sent("session/new")).toMatchObject({ mode: "append", content: [{ text: expect.stringMatching(/Core[^]*Team rules[^]*Your role/) }] });
    expect(sent(reopen)).toMatchObject({ mode: "append", content: [{ text: "Newer rules" }] });
  });

  it("refuses to launch a member without its rules or with a permission the agent cannot honor", async () => {
    const plain = fixture();
    await expect(plain.agent.createSession({ ...plain.config, ...member })).rejects.toThrow(/team instructions/);
    const { agent, config, methods } = fixture("team");
    for (const mode of ["read-only", "full-access"] as const)
      await expect(agent.createSession({ ...config, ...member, mode })).rejects.toThrow(/Ask permission/);
    expect(methods()).not.toContain("session/new");
  });

  it("binds each turn to the team message that started it", async () => {
    const { agent, config } = fixture("team");
    const live = await agent.createSession({ ...config, ...member });
    const { wait, events } = record(live);
    await live.send(input("hello"), { clientMessageId: "m1", origin: "fabric" });
    const bound = { dispatchId: "m1", kind: "fabric", echoed: ["m1"], folded: [] };
    expect(await wait("turn.started")).toMatchObject({ ...bound, clientMessageId: "m1" });
    expect(await wait("turn.completed")).toMatchObject({ ...bound, outcome: "completed" });
    expect(events.find(e => e.type === "item.completed" && e.item.kind === "user_message")).toMatchObject({ clientMessageId: "m1" });
    await live.send(input("die"), { clientMessageId: "m2", origin: "private" });
    expect(await wait("turn.completed", 1)).toMatchObject({ dispatchId: "m2", kind: "private", outcome: "failed", failure: "exit" });
  });
});
