import type { EffortState } from "../src/effort.ts";
import { BusyError, type HarnessSession } from "@terret/harness-api";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { applySessionEvent, emptyView, type SessionEvent } from "@terret/protocol";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { CodexHarness } from "../src/harness.ts";
import { commandDisplay, mapItem, mapRateLimits } from "../src/mapping.ts";
import { FakeCodex, thread, threadStartResponse, tokenUsage, turn, userMessage } from "./fake-codex.ts";

const ctx = { log: () => {} };

function testDocumentCopies() {
  const uses = new Map<string, number>();
  const retain = (path: string) => {
    uses.set(path, (uses.get(path) ?? 0) + 1);
    return () => {
      const next = (uses.get(path) ?? 1) - 1;
      if (next > 0) uses.set(path, next);
      else {
        uses.delete(path);
        rmSync(path, { force: true });
      }
    };
  };
  return {
    retain: (path: string) => (uses.has(path) ? retain(path) : undefined),
    copy: (source: string, name: string, cwd: string) => {
      const dir = join(cwd, ".terret-attachments");
      mkdirSync(dir, { recursive: true });
      const bytes = readFileSync(source);
      const path = join(dir, createHash("sha256").update(bytes).digest("hex") + (extname(name).toLowerCase() || ".txt"));
      const release = retain(path);
      if (!existsSync(path)) writeFileSync(path, bytes);
      return { path, release };
    },
  };
}

function setup() {
  const fake = new FakeCodex();
  const harness = new CodexHarness(ctx, { connector: fake.connector });
  return { fake, harness };
}

it("recaps from a native fork with the source model and provider, without sending a transcript excerpt", async () => {
  const { fake, harness } = setup();
  fake.on("thread/read", () => ({ thread: { ...thread("parent"), model: "original-model", modelProvider: "private" } }));
  fake.on("config/read", () => ({ config: { mcp_servers: { docs: { enabled: true } } } }));
  fake.on("thread/fork", ({ cwd }) => ({ ...threadStartResponse("recap", cwd), model: "original-model", modelProvider: "private",
    sandbox: { type: "readOnly", networkAccess: false }, approvalPolicy: "never",
    thread: { ...thread("recap", cwd), ephemeral: true, forkedFromId: "parent", modelProvider: "private" } }));
  fake.on("turn/start", () => {
    fake.notify("item/completed", { threadId: "recap", item: { type: "agentMessage", text: '{"summary":"A recap","next_action":"Run checks"}' } });
    fake.notify("turn/completed", { threadId: "recap", turn: turn("one", "completed") });
    return { turn: turn("one") };
  });
  await expect(harness.recap({ cwd: "C:/work", harness: "codex", nativeId: "parent" }, "other-model", {
    lastTurnId: "t", attribution: '{"thread":"general","number":3,"sender":"Mira","unverified":false}',
  })).resolves.toEqual({ summary: "A recap", next: "Run checks" });
  expect(fake.calls("thread/start")).toEqual([]);
  expect(fake.calls("thread/fork")).toEqual([expect.objectContaining({ threadId: "parent", lastTurnId: "t",
    model: "original-model", modelProvider: "private", ephemeral: true, sandbox: "read-only",
    config: expect.objectContaining({ mcp_servers: { docs: { enabled: false } } }) })]);
  expect(fake.calls("turn/start")).toEqual([expect.objectContaining({ threadId: "recap", input: [expect.objectContaining({ text: expect.stringContaining('"sender":"Mira"') })],
    outputSchema: expect.objectContaining({ required: ["summary", "next_action"] }) })]);
});

it.each(["unknown source", "provider mismatch", "model mismatch", "persistent fork"])("refuses to run a recap with %s", async failure => {
  const { fake, harness } = setup();
  fake.on("thread/read", () => ({ thread: { ...thread("parent"), model: "original-model", modelProvider: failure === "unknown source" ? "" : "private" } }));
  fake.on("config/read", () => ({ config: {} }));
  fake.on("thread/fork", () => ({ ...threadStartResponse("recap"), model: failure === "model mismatch" ? "other-model" : "original-model",
    modelProvider: failure === "provider mismatch" ? "default" : "private",
    thread: { ...thread("recap"), ephemeral: failure !== "persistent fork", forkedFromId: "parent", modelProvider: "private" } }));
  await expect(harness.recap({ cwd: "C:/work", harness: "codex", nativeId: "parent" }, null, { lastTurnId: "t", attribution: "" }))
    .rejects.toThrow(/provider/);
  expect(fake.calls("turn/start")).toEqual([]);
  expect(fake.calls("thread/start")).toEqual([]);
});

it.each(["recap", "sideQuestion"] as const)("keeps Codex %s out of a fork with a different policy", async action => {
  const { fake, harness } = setup();
  const source = { cwd: "C:/work", harness: "codex", nativeId: "parent" };
  fake.on("thread/read", () => ({ thread: { ...thread("parent"), model: "gpt-test", modelProvider: "openai" } }));
  fake.on("thread/fork", ({ cwd }) => ({ ...threadStartResponse("temporary", cwd),
    sandbox: { type: "readOnly", networkAccess: true }, approvalPolicy: "never",
    thread: { ...thread("temporary", cwd), ephemeral: true, forkedFromId: "parent", modelProvider: "openai" } }));
  const reply = action === "recap" ? harness.recap(source, null, { lastTurnId: "t", attribution: "" })
    : harness.sideQuestion(source, null, "t", "Why?", { mcpChoices: {} });
  await expect(reply).rejects.toThrow(/did not confirm read-only permissions/);
  expect(fake.calls("turn/start")).toEqual([]);
});

it.each(["recap", "sideQuestion"] as const)("verifies the fallback Codex model for %s", async action => {
  const { fake, harness } = setup();
  const source = { cwd: "C:/work", harness: "codex", nativeId: "parent" };
  fake.on("thread/read", () => ({ thread: { ...thread("parent"), model: null, modelProvider: "openai" } }));
  fake.on("thread/fork", ({ cwd }) => ({ ...threadStartResponse("temporary", cwd), model: "different-model",
    sandbox: { type: "readOnly", networkAccess: false }, approvalPolicy: "never",
    thread: { ...thread("temporary", cwd), ephemeral: true, forkedFromId: "parent", modelProvider: "openai" } }));
  const reply = action === "recap" ? harness.recap(source, "fallback-model", { lastTurnId: "t", attribution: "" })
    : harness.sideQuestion(source, "fallback-model", "t", "Why?", { mcpChoices: {} });
  await expect(reply).rejects.toThrow(/same provider and model/);
  expect(fake.calls("thread/fork")[0].model).toBe("fallback-model");
  expect(fake.calls("turn/start")).toEqual([]);
});

it("asks a Codex side question in an ephemeral fork through the settled boundary", async () => {
  const { fake, harness } = setup();
  fake.on("thread/read", () => ({ thread: { ...thread("parent"), model: "original-model", modelProvider: "private" } }));
  fake.on("config/read", () => ({ config: { mcp_servers: { blocked: {}, allowed: { enabled: false } } } }));
  fake.on("thread/fork", ({ cwd }) => ({ ...threadStartResponse("side", cwd), model: "original-model", modelProvider: "private",
    sandbox: { type: "readOnly", networkAccess: false }, approvalPolicy: "never",
    thread: { ...thread("side", cwd), ephemeral: true, forkedFromId: "parent", modelProvider: "private" } }));
  fake.on("turn/start", () => {
    fake.notify("item/completed", { threadId: "side", item: { type: "agentMessage", text: "From the inherited context." } });
    fake.notify("turn/completed", { threadId: "side", turn: turn("side-turn", "completed") });
    return { turn: turn("side-turn") };
  });
  await expect(harness.sideQuestion({ cwd: "C:/work", harness: "codex", nativeId: "parent" }, "gpt-test", "latest", "Why?",
    { mcpChoices: { blocked: false, allowed: true, removed: false } }))
    .resolves.toBe("From the inherited context.");
  expect(fake.calls("thread/fork")).toEqual([expect.objectContaining({ threadId: "parent", lastTurnId: "latest", ephemeral: true,
    model: "original-model", modelProvider: "private",
    config: { "mcp_servers.blocked.enabled": false, "mcp_servers.allowed.enabled": true } })]);
  expect(fake.calls("turn/start")).toEqual([expect.objectContaining({ threadId: "side", input: [expect.objectContaining({ text: "Why?" })] })]);
});

it.each(["missing provider", "wrong source", "fork provider", "thread provider", "wrong parent", "source ID", "persistent fork", "wrong model"])(
  "refuses to start a side turn with %s", async failure => {
    const { fake, harness } = setup();
    fake.on("thread/read", () => ({ thread: { ...thread(failure === "wrong source" ? "other" : "parent"),
      model: "original-model", modelProvider: failure === "missing provider" ? "" : "private" } }));
    fake.on("thread/fork", () => ({ ...threadStartResponse("side"), model: failure === "wrong model" ? "other" : "original-model",
      modelProvider: failure === "fork provider" ? "other" : "private",
      thread: { ...thread(failure === "source ID" ? "parent" : "side"), ephemeral: failure !== "persistent fork",
        forkedFromId: failure === "wrong parent" ? "other" : "parent", modelProvider: failure === "thread provider" ? "other" : "private" } }));
    await expect(harness.sideQuestion({ cwd: "C:/work", harness: "codex", nativeId: "parent" }, null, "latest", "Why?", { mcpChoices: {} }))
      .rejects.toThrow(/provider/);
    if (failure === "missing provider" || failure === "wrong source") expect(fake.calls("thread/fork")).toEqual([]);
    expect(fake.calls("turn/start")).toEqual([]);
  });

function collect(session: HarnessSession) {
  const events: SessionEvent[] = [];
  void (async () => {
    for await (const e of session.events()) events.push(e);
  })();
  const until = (pred: (e: SessionEvent) => boolean) =>
    vi.waitFor(() => {
      const hit = events.find(pred);
      if (!hit) throw new Error("not yet");
      return hit;
    });
  const types = () => events.map((e) => e.type);
  return { events, until, types };
}

const userText = (text: string) => [{ type: "text" as const, text }] as [{ type: "text"; text: string }];

function effortStorage() {
  let stored: EffortState | undefined;
  return { read: () => stored, save: (state: unknown) => { stored = state as EffortState; } };
}

describe("CodexSession", () => {
  it("does not replace /init typed as a message with a bundled prompt", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    await session.send(userText("/init"));
    expect(fake.calls("turn/start")[0].input).toEqual([{ type: "text", text: "/init", text_elements: [] }]);
  });

  it("round-trips a picked filename with spaces and a citation line through native history", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const name = "src/my file.ts", path = "C:/work/" + name;
    const input = [{ type: "text" as const, text: "Check @" + name + ":27", mentions: { [name]: path } }];
    await session.send(input);
    const content = fake.calls("turn/start")[0].input;
    expect(content).toEqual([{ type: "mention", name, path }, { type: "text", text: input[0]!.text, text_elements: [] }]);
    expect(mapItem({ type: "userMessage", id: "native", clientId: null, content }, "t", "completed")).toMatchObject({ input });
  });

  it("reports context from the last request even when cumulative usage is larger", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { until } = collect(session);
    fake.notify("thread/tokenUsage/updated", { threadId: session.handle().nativeId, turnId: "one", tokenUsage: tokenUsage(321, 200_000) });
    expect(await until(e => e.type === "usage.updated")).toMatchObject({
      usage: { contextTokens: 321, contextWindow: 200_000, totalTokens: 900_000, contextReadAt: expect.any(Number) },
    });
  });

  it("reports the thread name Codex generates, not a subagent's", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { events, until } = collect(session);
    fake.notify("thread/name/updated", { threadId: "child", threadName: "Subagent work" });
    fake.notify("thread/name/updated", { threadId: session.handle().nativeId });
    fake.notify("thread/name/updated", { threadId: session.handle().nativeId, threadName: "Find the article of the day" });
    expect(await until(e => e.type === "title.updated")).toEqual({ type: "title.updated", title: "Find the article of the day" });
    expect(events.filter(e => e.type === "title.updated")).toHaveLength(1);
  });

  it("samples and applies a title when the host requests it", async () => {
    const { fake, harness } = setup();
    fake.on("thread/sample", ({ expectedTurnId }) => ({ sourceTurnId: expectedTurnId, responseId: "r", text: '"Tides and the Moon."\nextra',
      inputTokens: null, cachedInputTokens: null, outputTokens: null }));
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const threadId = session.handle().nativeId;
    fake.notify("turn/completed", { threadId, turn: turn("first", "completed") });
    expect(await session.suggestTitle!("first")).toBe("Tides and the Moon");
    expect(fake.calls("thread/sample")).toEqual([expect.objectContaining({ threadId, expectedTurnId: "first", effort: "low" })]);
    expect(fake.calls("thread/name/set")).toEqual([]);
    await session.setSuggestedTitle!("Tides and the Moon");
    expect(fake.calls("thread/name/set")).toEqual([{ threadId, name: "Tides and the Moon" }]);
  });

  it("shows hook stops, guardian denials and terminal interactions in their own thread", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { events, until } = collect(session);
    const scope = { threadId: session.handle().nativeId, turnId: "turn" };
    const hook = (id: string, kind: string, status = "completed") => ({ id, status, entries: [{ kind, text: "Tests must pass" }] });
    fake.notify("hook/completed", { ...scope, run: hook("stop", "stop") });
    fake.notify("hook/completed", { ...scope, run: hook("ordinary", "context") });
    fake.notify("hook/completed", { ...scope, run: hook("feedback", "feedback") });
    fake.notify("hook/completed", { ...scope, run: hook("denied", "feedback", "blocked") });
    const review = { ...scope, reviewId: "review", review: { status: "denied", rationale: "Outside the requested folder" } };
    fake.notify("item/autoApprovalReview/completed", { ...review, review: { status: "approved" } });
    fake.notify("item/autoApprovalReview/completed", { ...review, threadId: "unrelated" });
    fake.notify("item/autoApprovalReview/completed", review);
    const terminal = { ...scope, itemId: "cmd", processId: "42", stdin: "" };
    fake.notify("item/commandExecution/terminalInteraction", terminal);
    fake.notify("item/commandExecution/terminalInteraction", terminal);
    await until(e => e.type === "item.completed" && e.item.id === "terminal-interaction-cmd-42");
    const view = () => events.reduce(applySessionEvent, emptyView(session.settings()));
    expect(view().items).toMatchObject([
      { kind: "notice", turnId: "turn", level: "warning", text: "Hook stopped work: Tests must pass" },
      { kind: "notice", id: "hook-denied", level: "warning", text: "Hook stopped work: Tests must pass" },
      { kind: "notice", text: "Auto-review blocked the action: Outside the requested folder" },
      { kind: "notice", text: "Waiting on background terminal 42." },
    ]);
    fake.notify("item/commandExecution/terminalInteraction", { ...terminal, stdin: "private input" });
    await until(e => e.type === "item.completed" && e.item.kind === "notice" && e.item.text === "Sent input to background terminal 42.");
    expect(view().items).toHaveLength(4);
    expect(view()).toMatchObject({ activeTurnId: null, status: "idle" });
  });

  it("shows only the denial from automatic reviews in a completed turn", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { events, until } = collect(session);
    const threadId = session.handle().nativeId;
    fake.notify("turn/started", { threadId, turn: turn("reviewed") });
    fake.notify("guardianWarning", { threadId,
      message: "Automatic approval review approved (risk: low, authorization: high): The action reads the integration guide." });
    fake.notify("item/autoApprovalReview/completed", { threadId, turnId: "reviewed", reviewId: "denied",
      review: { status: "denied", rationale: "Outside the requested folder" } });
    fake.notify("turn/completed", { threadId, turn: turn("reviewed", "completed") });
    await until(e => e.type === "turn.completed");
    const view = events.reduce(applySessionEvent, emptyView(session.settings()));
    expect(view.items).toMatchObject([{ kind: "notice", turnId: "reviewed", text: "Auto-review blocked the action: Outside the requested folder" }]);
  });

  it("logs deprecations from both connections and keeps actionable warnings in the transcript", async () => {
    const fake = new FakeCodex();
    const log = vi.fn();
    const harness = new CodexHarness({ ...ctx, log }, { connector: fake.connector });
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(async () => { await Promise.all([session.close(), harness.dispose()]); });
    const { events, until } = collect(session);
    fake.notify("deprecationNotice", { summary: "Session API deprecated", details: "Use the new session API." });
    fake.notify("configWarning", { summary: "Set the Windows sandbox in Codex settings." });
    fake.notify("guardianWarning", { threadId: session.handle().nativeId, message: "Automatic approval review timed out." });
    await until(e => e.type === "item.completed" && e.item.kind === "notice" && /timed out/.test(e.item.text));
    fake.on("thread/list", () => {
      fake.notify("deprecationNotice", { summary: "Utility API deprecated", details: null });
      return { data: [], nextCursor: null };
    });
    for await (const _ of harness.history.list()) { /* Empty catalog. */ }
    expect(fake.connections).toBe(2);
    expect(log.mock.calls).toContainEqual(["warn", "Codex deprecation: Session API deprecated\nUse the new session API."]);
    expect(log.mock.calls).toContainEqual(["warn", "Codex deprecation: Utility API deprecated"]);
    const view = events.reduce(applySessionEvent, emptyView(session.settings()));
    expect(view.items).toMatchObject([
      { kind: "notice", level: "warning", text: "Set the Windows sandbox in Codex settings." },
      { kind: "notice", level: "warning", text: "Automatic approval review timed out." },
    ]);
  });

  it.each(["root", "child"])("streams indexed raw reasoning alongside the summary in the %s transcript", async scope => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { events } = collect(session);
    expect(fake.calls("initialize")[0].capabilities.optOutNotificationMethods).not.toContain("item/reasoning/textDelta");
    const root = session.handle().nativeId;
    if (scope === "child") fake.notify("thread/started", { thread: { id: "child", parentThreadId: root } });
    const target = { threadId: scope === "child" ? "child" : root, turnId: "turn" };
    const item = { type: "reasoning", id: "r", summary: [], content: [] };
    const delta = { ...target, itemId: "r" };
    fake.notify("item/started", { ...target, item });
    fake.notify("item/reasoning/textDelta", { ...delta, contentIndex: 0, delta: "First" });
    fake.notify("item/reasoning/summaryTextDelta", { ...delta, summaryIndex: 0, delta: "Outline" });
    fake.notify("item/reasoning/textDelta", { ...delta, contentIndex: 1, delta: "Second" });
    fake.notify("item/reasoning/textDelta", { ...delta, contentIndex: 0, delta: " part" });
    const rows = () => {
      const view = events.reduce(applySessionEvent, emptyView(session.settings()));
      return scope === "child" ? view.children?.[0]?.items : view.items;
    };
    await vi.waitFor(() => expect(rows()).toMatchObject([{ id: "r", text: "Outline", rawContent: ["First part", "Second"] }]));
    fake.notify("item/completed", { ...target, item: { ...item, summary: ["Final summary"], content: ["Final detail"] } });
    await vi.waitFor(() => expect(rows()).toMatchObject([{ status: "completed", text: "Final summary", rawContent: ["Final detail"] }]));
  });
  it("pages a saved child's history and desktop identity without acquiring its writer", async () => {
    const { fake, harness } = setup();
    onTestFinished(() => harness.dispose());
    fake.on("thread/read", ({ threadId, includeTurns }) => {
      if (includeTurns) throw new Error("Full-history hydration is deprecated");
      return { thread: { ...thread(threadId), historyMode: "paginated", parentThreadId: "root",
        agentRole: "reviewer", agentNickname: "Delta" } };
    });
    fake.on("thread/turns/list", ({ cursor }) => ({ data: [turn(cursor ? "last" : "review-turn", "completed", { itemsView: "notLoaded" })],
      nextCursor: cursor ? null : "last-turn" }));
    fake.on("thread/items/list", ({ turnId }) => ({
      data: [{ turnId, item: { type: "agentMessage", id: turnId === "last" ? "result" : "progress", text: turnId === "last" ? "Reviewed" : "Reading" } }],
      nextCursor: null,
    }));
    const children = await harness.history.readChildren({ nativeId: "root", harness: "codex", cwd: "C:/work" }, [{
      kind: "tool", tool: "subagent", name: "spawnAgent", title: "Review", id: "spawn", turnId: "turn", status: "completed",
      input: { receivers: ["child"] }, changes: [], output: null, exitCode: null, durationMs: null, startedAt: null, completedAt: null,
    }]);
    expect(children).toMatchObject([{ id: "child", parentId: "root", parentItemId: "spawn", agentRole: "reviewer",
      agentNickname: "Delta", status: "completed", items: [{ turnId: "review-turn", text: "Reading" }, { turnId: "last", text: "Reviewed" }] }]);
    expect(fake.calls("thread/resume")).toEqual([]);
    expect(fake.calls("thread/read")).toEqual([{ threadId: "child", includeTurns: false }]);
    expect(fake.calls("thread/turns/list").map(p => p.cursor)).toEqual([null, "last-turn"]);
    expect(fake.calls("thread/items/list").map(p => p.turnId)).toEqual(["review-turn", "last"]);
  });

  it("pages a live delegated child's history when item notifications are missing", async () => {
    const { fake, harness } = setup();
    fake.on("thread/read", ({ threadId, includeTurns }) => {
      if (includeTurns) {
        fake.notify("deprecationNotice", { summary: "Full-history hydration is deprecated" });
        throw new Error("A paginated child cannot be read in full");
      }
      return { thread: { ...thread(threadId), historyMode: "paginated", agentNickname: "Maple" } };
    });
    fake.on("thread/turns/list", () => ({ data: [turn("child-turn", "completed", { itemsView: "notLoaded" })], nextCursor: null }));
    fake.on("thread/items/list", ({ cursor }) => ({
      data: [{ turnId: "child-turn", item: { type: "agentMessage", id: cursor ? "reply" : "progress", text: cursor ? "Reviewed" : "Reading" } }],
      nextCursor: cursor ? null : "next",
    }));
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { events, until } = collect(session);
    const root = session.handle().nativeId;
    fake.notify("turn/started", { threadId: root, turn: turn("parent") });
    fake.notify("item/completed", { threadId: root, turnId: "parent", item: {
      id: "spawn", type: "collabAgentToolCall", tool: "spawnAgent", status: "completed",
      senderThreadId: root, receiverThreadIds: ["child"], prompt: "Review",
    } });
    await until(e => e.type === "child.updated" && e.child.status === "completed");
    const view = events.reduce(applySessionEvent, emptyView(session.settings()));
    expect(view.children).toMatchObject([{ id: "child", agentNickname: "Maple", items: [{ text: "Reading" }, { text: "Reviewed" }] }]);
    expect(view.items.filter(i => i.kind === "notice")).toEqual([]);
    expect(fake.calls("thread/read")).toEqual([{ threadId: "child", includeTurns: false }]);
    expect(fake.calls("thread/turns/list")).toMatchObject([{ threadId: "child", itemsView: "notLoaded" }]);
    expect(fake.calls("thread/items/list").map(p => p.cursor)).toEqual([null, "next"]);
  });

  it("polls from the last settled item and preserves native time when a disconnected child resumes", async () => {
    const { fake, harness } = setup();
    fake.on("thread/read", ({ threadId }) => ({ thread: { ...thread(threadId), historyMode: "paginated", status: { type: "active" } } }));
    fake.on("thread/turns/list", () => ({ data: [turn("one", "inProgress", { itemsView: "notLoaded" })], nextCursor: null }));
    fake.on("thread/items/list", ({ cursor }) => ({ data: [{ turnId: "one", completedAtMs: 2000,
      item: { type: "agentMessage", id: cursor ? "second" : "first", text: "Saved" } }], nextCursor: null }));
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { events, until } = collect(session);
    fake.notify("thread/started", { thread: { ...thread("child"), parentThreadId: session.handle().nativeId } });
    await until(e => e.type === "child.item" && "item" in e.event && e.event.item.id === "first");
    await vi.waitFor(() => expect(fake.calls("thread/items/list")).toContainEqual(expect.objectContaining({
      threadId: "child", turnId: "one", cursor: { type: "item", itemId: "first" },
    })), { timeout: 6500 });
    fake.notify("thread/closed", { threadId: "child" });
    await until(e => e.type === "child.updated" && !!e.child.detached);
    const view = () => events.reduce(applySessionEvent, emptyView(session.settings())).children[0];
    expect(view()).toMatchObject({ status: "in_progress", detached: true, stopId: undefined });
    fake.notify("turn/completed", { threadId: "child", turn: turn("one", "interrupted") });
    await until(e => e.type === "child.updated" && e.child.status === "interrupted");
    fake.notify("turn/started", { threadId: "child", turn: turn("two", "inProgress", { startedAt: 12 }) });
    await until(e => e.type === "child.updated" && e.child.stopId === "two");
    expect(view()).toMatchObject({ status: "in_progress", startedAt: 12000, runId: "two", detached: undefined });
  });

  it("joins early child output to its spawn, preserves team edit attribution and targets the child's own turn and fork", async () => {
    const { fake, harness } = setup();
    const recordSubagentEdit = vi.fn();
    fake.on("turn/interrupt", () => ({})).on("thread/fork", () => threadStartResponse("forked"))
      .on("thread/unsubscribe", () => ({}));
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask", recordSubagentEdit });
    onTestFinished(() => session.close());
    const { events, until } = collect(session);
    const root = session.handle().nativeId;
    const { turnId } = await session.send(userText("delegate"));
    if (!turnId) throw Error("Missing parent turn");
    fake.notify("turn/started", { threadId: root, turn: turn(turnId) });
    const spawn = { type: "collabAgentToolCall", tool: "spawnAgent", id: "spawn", senderThreadId: root, prompt: "Inspect changes", model: "child-model" };
    fake.notify("item/started", { threadId: root, turnId, item: { ...spawn, status: "inProgress", receiverThreadIds: [] } });
    const scope = { threadId: "child", turnId: "child-turn" };
    fake.notify("turn/started", { ...scope, turn: turn(scope.turnId) });
    fake.notify("item/completed", { ...scope, item: { type: "fileChange", id: "edit", status: "completed",
      changes: [{ path: "file.ts", kind: { type: "add" }, diff: "+test" }] } });
    fake.notify("item/completed", { threadId: root, turnId, item: { ...spawn, status: "completed", receiverThreadIds: ["child"] } });
    fake.notify("thread/started", { thread: { id: "child", agentRole: "explorer", agentNickname: "Maple",
      source: { subAgent: { thread_spawn: { parent_thread_id: root } } } } });
    fake.notify("item/started", { ...scope, item: { type: "agentMessage", id: "reply", text: "" } });
    fake.notify("item/agentMessage/delta", { ...scope, itemId: "reply", delta: "Inspecting" });
    await until(e => e.type === "child.item" && e.event.type === "item.delta");
    const view = () => events.reduce(applySessionEvent, emptyView(session.settings()));
    expect(view().children).toMatchObject([{ id: "child", parentId: root, parentItemId: "spawn", parentTurnId: turnId,
      subagent: { harness: "codex", model: "child-model" }, startedAt: expect.any(Number),
      agentRole: "explorer", agentNickname: "Maple", stopId: "child-turn", items: [{ id: "edit" }, { text: "Inspecting" }] }]);
    expect(recordSubagentEdit).toHaveBeenCalledTimes(1);
    expect(recordSubagentEdit.mock.calls[0]).toMatchObject([turnId, JSON.stringify(["child", "child-turn", "edit"]), [{ path: "file.ts" }], expect.any(Number)]);
    await expect(session.stopChild!("child", turnId)).rejects.toThrow();
    await session.stopChild!("child", "child-turn");
    expect(fake.calls("turn/interrupt")).toEqual([scope]);
    fake.notify("turn/completed", { threadId: "child", turn: turn("child-turn", "interrupted") });
    await until(e => e.type === "child.updated" && e.child.status === "interrupted");
    expect(view().activeTurnId).toBe(turnId);
    expect(await session.fork!(undefined, [], "child")).toMatchObject({ nativeId: "forked" });
    expect(fake.calls("thread/fork")).toMatchObject([{ threadId: "child" }]);
    fake.notify("thread/closed", { threadId: "child" });
    fake.notify("turn/completed", { threadId: root, turn: turn(turnId, "completed", { items: [{
      ...spawn, status: "completed", receiverThreadIds: ["child"], agentsStates: { child: { status: "pendingInit" } },
    }] }) });
    await until(e => e.type === "turn.completed" && e.turnId === turnId);
    expect(view().children?.[0]).toMatchObject({ status: "interrupted", stopId: undefined });
  });

  it.each([false, true])("attributes a nested agent's early edit once its root turn is known (child metadata early: %s)", async early => {
    const { fake, harness } = setup();
    const recordSubagentEdit = vi.fn();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask", recordSubagentEdit });
    onTestFinished(() => session.close());
    const { until } = collect(session);
    const root = session.handle().nativeId;
    const child = () => fake.notify("thread/started", { thread: { id: "child", parentThreadId: root } });
    if (early) child();
    fake.notify("turn/started", { threadId: root, turn: turn("root-turn") });
    if (!early) child();
    const rootScope = { threadId: root, turnId: "root-turn" };
    const rootSpawn = { type: "collabAgentToolCall", tool: "spawnAgent", id: "root-spawn", senderThreadId: root };
    if (early) fake.notify("item/started", { ...rootScope, item: { ...rootSpawn, status: "inProgress", receiverThreadIds: [] } });
    const parent = { threadId: "child", turnId: "child-turn" };
    const spawn = { type: "collabAgentToolCall", tool: "spawnAgent", id: "nested-spawn", senderThreadId: parent.threadId };
    fake.notify("item/started", { ...parent, item: { ...spawn, status: "inProgress", receiverThreadIds: [] } });
    fake.notify("item/completed", { threadId: "grandchild", turnId: "nested-turn", item: {
      type: "fileChange", id: "edit", status: "completed", changes: [{ path: "nested.ts", kind: { type: "add" }, diff: "+test" }],
    } });
    fake.notify("item/completed", { ...parent, item: { ...spawn, status: "completed", receiverThreadIds: ["grandchild"] } });
    if (early) fake.notify("item/completed", { ...rootScope, item: { ...rootSpawn, status: "completed", receiverThreadIds: ["child"] } });
    await until(e => e.type === "child.item" && e.childId === "grandchild");
    expect(recordSubagentEdit).toHaveBeenCalledExactlyOnceWith("root-turn", JSON.stringify(["grandchild", "nested-turn", "edit"]),
      [expect.objectContaining({ path: "nested.ts" })], expect.any(Number));
  });

  it("stops the selected terminal and keeps the parent running", async () => {
    const { fake, harness } = setup();
    fake.on("thread/backgroundTerminals/list", () => ({ nextCursor: null,
      data: [{ itemId: "cmd", processId: "proc", command: "watch" }] }));
    fake.on("thread/backgroundTerminals/terminate", () => ({ terminated: true }));
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { events, until } = collect(session);
    const threadId = session.handle().nativeId;
    const { turnId } = await session.send(userText("work"));
    if (!turnId) throw Error("Missing parent turn");
    fake.notify("turn/started", { threadId, turn: turn(turnId) });
    await until(e => e.type === "turn.started");
    const found = await until(e => e.type === "child.updated" && e.child.kind === "terminal");
    if (found.type !== "child.updated") throw Error();
    expect(found.child.stopId).toBe("proc");
    await session.stopChild!(found.child.id, "proc");
    await until(e => e.type === "item.completed" && e.item.kind === "notice" && e.item.text === "Background terminal proc was terminated.");
    expect(fake.calls("thread/backgroundTerminals/terminate")).toEqual([{ threadId, processId: "proc" }]);
    expect(fake.calls("turn/interrupt")).toEqual([]);
    expect(events.reduce(applySessionEvent, emptyView(session.settings())).activeTurnId).toBe(turnId);
  });

  it("offers native review without starting a review or a thread", async () => {
    const { fake, harness } = setup();
    fake.on("model/list", () => ({ data: [], nextCursor: null }));
    expect((await harness.catalog("C:/work")).nativeReview).toBe(true);
    expect(fake.calls("review/start")).toEqual([]);
    expect(fake.calls("thread/start")).toEqual([]);
    await harness.dispose();
  });

  it("starts each inline review target and shows its findings even when completion precedes the receipt", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until } = collect(session);
    const threadId = session.handle().nativeId;
    const targets = [{ type: "uncommittedChanges" }, { type: "baseBranch", branch: "refs/heads/main" },
      { type: "commit", sha: "abcd1234" }, { type: "custom", instructions: "Check file handling." }] as const;
    await session.updateSettings({ mode: "read-only" });
    fake.on("review/start", ({ target }) => {
      const turnId = target.type;
      fake.notify("turn/started", { threadId, turn: turn(turnId) });
      fake.notify("item/completed", { threadId, turnId, item: { type: "enteredReviewMode", id: turnId + "-start", review: "Reviewing code" } });
      fake.notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: turnId + "-reply", text: "A finding for " + turnId } });
      fake.notify("item/completed", { threadId, turnId, item: { type: "exitedReviewMode", id: turnId + "-end", review: "Review finished" } });
      fake.notify("turn/completed", { threadId, turn: turn(turnId, "completed") });
      return { turn: turn(turnId), reviewThreadId: threadId };
    });
    for (const target of targets) {
      expect(await session.review!({ harness: "codex", target })).toEqual({ turnId: target.type });
      expect(fake.calls("review/start").at(-1)).toEqual({ threadId, target: target.type === "commit" ? { ...target, title: null } : target });
      await until(e => e.type === "item.completed" && e.item.turnId === target.type && e.item.kind === "assistant_message" && e.item.text === "A finding for " + target.type);
    }
    expect(fake.calls("thread/settings/update")).toMatchObject([{ threadId, sandboxPolicy: { type: "readOnly" } }]);
    expect(fake.calls("turn/start")).toEqual([]);
    await session.close();
  });

  it.each(["before", "after"])("keeps one inline review turn when its start arrives %s the receipt", async order => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { events, until } = collect(session);
    const view = () => events.reduce(applySessionEvent, emptyView(session.settings()));
    const threadId = session.handle().nativeId;
    const findings = "sum subtracts its second argument.";
    const notifyReview = () => {
      fake.notify("turn/started", { threadId, turn: turn("B") });
      for (const item of [
        { type: "enteredReviewMode", id: "enter", review: "Reviewing changes" },
        { type: "userMessage", id: "user", content: userText("Review uncommitted changes") },
        { type: "commandExecution", id: "command", command: "git diff", commandActions: [], status: "completed" },
        { type: "agentMessage", id: "findings", text: findings },
        { type: "exitedReviewMode", id: "exit", review: "Review finished" },
      ]) {
        for (const method of ["item/started", "item/completed"]) fake.notify(method, { threadId, turnId: "B", item });
      }
    };
    fake.on("review/start", () => {
      if (order === "before") notifyReview();
      return { turn: turn("A"), reviewThreadId: threadId };
    });
    expect(await session.review!({ harness: "codex", target: { type: "uncommittedChanges" } })).toEqual({ turnId: "A" });
    if (order === "after") notifyReview();
    await until(e => e.type === "item.completed" && e.item.id === "findings");
    expect(view().items.find(item => item.id === "enter")).toMatchObject({ text: "Reviewing changes" });
    expect(view()).toMatchObject({ activeTurnId: "A", status: "working" });
    fake.notify("turn/completed", { threadId, turn: turn("A", "completed") });
    await until(e => e.type === "turn.completed");
    expect(events.filter(e => e.type === "turn.started" || e.type === "turn.completed")).toMatchObject([
      { type: "turn.started", turnId: "A" }, { type: "turn.completed", turnId: "A", outcome: "completed" },
    ]);
    const review = view();
    expect(review).toMatchObject({ activeTurnId: null, status: "idle" });
    expect(review.items.map(i => [i.id, i.kind, i.turnId])).toEqual([
      ["enter", "notice", "A"], ["user", "user_message", "A"], ["command", "tool", "A"],
      ["findings", "assistant_message", "A"], ["exit", "notice", "A"],
    ]);
    expect(review.items.filter(i => i.kind === "assistant_message")).toMatchObject([{ id: "findings", text: findings }]);

    const { turnId } = await session.send(userText("Follow up"));
    expect(turnId).toBe("turn_1");
    fake.notify("turn/started", { threadId, turn: turn("turn_1") });
    fake.notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: "next", text: "Follow-up reply" } });
    fake.notify("turn/completed", { threadId, turn: turn("turn_1", "completed") });
    await until(e => e.type === "turn.completed" && e.turnId === turnId);
    expect(view()).toMatchObject({ activeTurnId: null, status: "idle" });
    expect(view().items.at(-1)).toMatchObject({ kind: "assistant_message", turnId, text: "Follow-up reply" });
  });

  it("reviews only within the current workspace after a task checkout grant", async () => {
    const { fake, harness } = setup();
    const roots = ["C:/work"];
    const applied = vi.fn();
    fake.on("thread/resume", () => ({ ...threadStartResponse(), runtimeWorkspaceRoots: ["C:/elsewhere"] }));
    const session = await harness.createSession({ cwd: roots[0]!, mode: "ask", taskWorkspace: { current: () => roots, applied } });
    const review = { harness: "codex", target: { type: "uncommittedChanges" } } as const;
    await expect(session.review!(review)).rejects.toThrow("workspace folders");
    expect(fake.calls("review/start")).toEqual([]);
    expect(applied).not.toHaveBeenCalled();
    fake.on("thread/resume", () => ({ ...threadStartResponse(), runtimeWorkspaceRoots: roots }));
    fake.on("review/start", () => ({ turn: turn("review-turn"), reviewThreadId: "thr_1" }));
    expect(await session.review!(review)).toEqual({ turnId: "review-turn" });
    expect(fake.calls("thread/resume").at(-1)).toEqual({ threadId: "thr_1", runtimeWorkspaceRoots: roots, excludeTurns: true });
    expect(applied).toHaveBeenCalledWith(roots);
    await session.close();
  });

  it("mentions readable documents from inside and outside the actual thread folder and retains their previews", async () => {
    const root = mkdtempSync(join(tmpdir(), "codex-documents-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const cwd = join(root, "worktree");
    mkdirSync(cwd);
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd, mode: "ask", documents: { copies: testDocumentCopies() } });
    onTestFinished(() => session.close());
    const { until } = collect(session);
    const docs = [cwd, root].map(dir => {
      const path = join(dir, "notes.md");
      writeFileSync(path, dir);
      return { type: "document", name: "notes.md", mediaType: "text/plain", path, size: Buffer.byteLength(dir) } as const;
    });
    await session.send(docs);
    const params = fake.calls("turn/start")[0];
    const [inside, outside] = params.input;
    expect(inside).toEqual({ type: "mention", name: "notes.md", path: docs[0]!.path });
    expect(outside).toMatchObject({ type: "mention", name: "notes.md" });
    expect(dirname(outside.path)).toBe(join(cwd, ".terret-attachments"));
    expect(readFileSync(inside.path, "utf8")).toBe(cwd);
    expect(readFileSync(outside.path, "utf8")).toBe(root);
    fake.echo("turn_1", params);
    expect(await until(e => e.type === "item.completed")).toMatchObject({ item: { kind: "user_message", input: docs } });
  });

  it("reuses content and rolls back only unaccepted copies on mapping, start and steer failures", async () => {
    const root = mkdtempSync(join(tmpdir(), "codex-rollback-")), cwd = join(root, "workspace");
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(cwd);
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd, mode: "ask", documents: { copies: testDocumentCopies() } });
    onTestFinished(() => session.close());
    const path = join(root, "outside.txt");
    const doc = { type: "document", path, name: "brief.txt", mediaType: "text/plain", size: 5 } as const;
    writeFileSync(path, "first");
    const files = () => readdirSync(join(cwd, ".terret-attachments")).filter(n => n !== ".gitignore");
    await expect(session.send([doc, { ...doc, path: path + ".missing" }])).rejects.toThrow();
    expect(files()).toEqual([]);
    fake.on("turn/start", () => { throw new Error("start failed"); });
    await expect(session.send([doc])).rejects.toThrow("start failed");
    expect(files()).toEqual([]);
    fake.on("turn/start", () => ({ turn: turn("t") }));
    await session.send([doc]);
    const copy = fake.calls("turn/start").at(-1).input[0].path;
    expect(files()).toHaveLength(1);
    const mention = fake.calls("turn/start").at(-1).input[0];
    expect(mapItem({ type: "userMessage", id: "native", clientId: null, content: [mention] }, "t", "completed")).toMatchObject({
      input: [{ type: "file", name: "brief.txt", path: copy }],
    });
    fake.on("turn/steer", () => ({}));
    await session.steer!([{ ...doc, name: "renamed.txt" }]);
    expect(fake.calls("turn/steer")[0].input[0]).toEqual({ type: "mention", name: "renamed.txt", path: copy });
    writeFileSync(path, "second");
    await expect(session.send([doc])).rejects.toThrow(BusyError);
    expect(files()).toHaveLength(1);
    fake.on("turn/steer", () => { throw new Error("steer failed"); });
    await expect(session.steer!([doc])).rejects.toThrow("steer failed");
    expect(existsSync(fake.calls("turn/steer").at(-1).input[0].path)).toBe(false);
    expect(readFileSync(copy, "utf8")).toBe("first");
  });

  it.each(["turn/start", "turn/steer"] as const)("retains the attachment when Codex loses the %s reply after acceptance", async method => {
    const root = mkdtempSync(join(tmpdir(), "codex-unknown-receipt-")), cwd = join(root, "workspace");
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(cwd);
    const path = join(root, "outside.txt");
    writeFileSync(path, "notes");
    const doc = { type: "document", path, name: "brief.txt", mediaType: "text/plain", size: 5 } as const;
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd, mode: "ask", documents: { copies: testDocumentCopies() } });
    onTestFinished(() => session.close());
    const turnId = method === "turn/steer" ? (await session.send(userText("start"))).turnId! : "accepted";
    fake.on(method, params => {
      fake.rollout(cwd, () => [turn(turnId, "completed", { items: [userMessage(params)] })]);
      fake.crash();
    });
    const options = { clientMessageId: "attachment-receipt" };
    await expect(method === "turn/start" ? session.send([doc], options) : session.steer!([doc], options)).rejects.toThrow("closed");
    const copy = fake.calls(method).at(-1).input[0].path;
    expect(readFileSync(copy, "utf8")).toBe("notes");
    const history = await harness.history.read({ ...session.handle(), includeCompletions: true });
    expect(history?.clientMessageTurns?.get("attachment-receipt")).toBe(turnId);
    await harness.dispose();
  });

  it("explains when an outside document cannot be copied into the session folder", async () => {
    const root = mkdtempSync(join(tmpdir(), "codex-copy-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const cwd = join(root, "worktree");
    mkdirSync(cwd);
    writeFileSync(join(cwd, ".terret-attachments"), "existing file");
    const path = join(root, "notes.md");
    writeFileSync(path, "hello");
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd, mode: "ask", documents: { copies: testDocumentCopies() } });
    onTestFinished(() => session.close());
    await expect(session.send([{ type: "document", path, name: "notes.md", mediaType: "text/plain", size: 5 }]))
      .rejects.toThrow(/notes.md.*readable copy in the session folder/);
    expect(fake.calls("turn/start")).toEqual([]);
    expect(readFileSync(join(cwd, ".terret-attachments"), "utf8")).toBe("existing file");
  });

  it.each(["accept", "cancel", "decline"] as const)("answers an MCP form with %s", async action => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until } = collect(session);
    const schema = { type: "object", properties: { count: { type: "integer" }, enabled: { type: "boolean" } } };
    const answer = fake.request("mcpServer/elicitation/request", { threadId: "thr_1", turnId: null, serverName: "calendar",
      mode: "form", message: "Choose", requestedSchema: schema });
    const opened = await until(e => e.type === "request.opened") as Extract<SessionEvent, { type: "request.opened" }>;
    expect(opened.request).toMatchObject({ mode: "form", schema });
    await expect(session.respond(opened.request.id, { kind: "decision", decision: "allow" })).rejects.toThrow(/Submit the MCP form/);
    await expect(session.respond(opened.request.id, { kind: "elicitation", action: "accept", content: { enabled: "false" } })).rejects.toThrow(/enabled/);
    const content = { count: 3, enabled: false };
    await session.respond(opened.request.id, { kind: "elicitation", action, content });
    expect(await answer).toEqual({ action, content: action === "accept" ? content : null, _meta: null });
    await session.close();
  });

  it.each([["allow", "accept", true], ["deny", "decline", true], ["allow", "accept", false], ["deny", "decline", false]] as const)(
    "answers a fieldless tool request with %s (%s, choice %s)", async (decision, action, choice) => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until } = collect(session);
    const message = 'Allow the terret MCP server to run tool "send_message"?';
    const answer = fake.request("mcpServer/elicitation/request", { threadId: "thr_1", turnId: "turn_1", serverName: "terret",
      mode: "form", message, requestedSchema: { type: "object", properties: {} }, _meta: null });
    const { request } = await until(e => e.type === "request.opened") as Extract<SessionEvent, { type: "request.opened" }>;
    expect(request).toMatchObject({ kind: "tool", name: "mcp__terret__send_message", title: "terret send_message", reason: null, choices: [{ id: "allow" }, { id: "deny" }] });
    await session.respond(request.id, choice ? { kind: "approval_choice", id: decision } : { kind: "decision", decision });
    expect(await answer).toEqual({ action, content: action === "accept" ? {} : null, _meta: null });
    await session.close();
  });

  it("directs user verification to Codex without publishing the challenge or an approval form", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { events, until } = collect(session);
    await expect(fake.request("mcpServer/elicitation/request", { threadId: "thr_1", turnId: null, serverName: "accounts",
      mode: "openai/userVerification", title: "Verify", description: "Confirm this action", challenge: "private challenge" }))
      .rejects.toMatchObject({ message: expect.stringContaining("Open this conversation in the Codex CLI") });
    const notice = await until(e => e.type === "item.completed" && e.item.kind === "notice");
    expect(notice).toMatchObject({ item: { text: expect.stringContaining("Open this conversation in the Codex CLI") } });
    expect(JSON.stringify(events)).not.toContain("private challenge");
    expect(events.some(event => event.type === "request.opened")).toBe(false);
  });

  it("passes MCP choices on start and resume alongside other thread overrides", async () => {
    const { fake, harness } = setup();
    const config = { cwd: "C:/work", mode: "ask", effort: "low", mcpChoices: { calendar: false, docs: true } } as const;
    fake.on("config/read", () => ({ config: { mcp_servers: { calendar: { command: "calendar" }, docs: { command: "docs", enabled: false } } } }));
    const overrides = { "mcp_servers.calendar.enabled": false, "mcp_servers.docs.enabled": true };
    const session = await harness.createSession(config);
    expect(fake.calls("thread/start")).toMatchObject([{ config: { ...overrides, model_reasoning_effort: "low" } }]);
    const handle = session.handle();
    await session.close();
    fake.on("config/read", () => ({ config: { mcp_servers: { docs: { command: "docs", enabled: false } } } }));
    const resumed = await harness.resumeSession(handle, config);
    expect(fake.calls("thread/resume")[0].config).toEqual({ "mcp_servers.docs.enabled": true });
    expect(fake.received.some(frame => frame.method?.match(/^config\/.*write/i))).toBe(false);
    await resumed.close();
  });

  it("hands off MCP sign-in and reloads all servers", async () => {
    const { fake, harness } = setup();
    const row = { name: "calendar", runtimeStatus: "authenticationRequired", authStatus: "notLoggedIn" };
    expect(harness.mcpLoginCommand(row.name)).toEqual({ args: ["mcp", "login", "--", row.name] });
    fake.on("mcpServerStatus/list", () => ({ data: [row], nextCursor: null }));
    fake.on("config/mcpServer/reload", () => ({}));
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    expect(await session.configuration!.mcpStatus!()).toMatchObject([{ status: "needs-auth", canSignIn: true, reconnect: "all" }]);
    row.runtimeStatus = "failed";
    fake.notify("mcpServer/startupStatus/updated", { threadId: "thr_1", name: row.name, status: "failed", error: "Server offline" });
    expect(await session.configuration!.mcpStatus!()).toMatchObject([{ status: "failed", detail: "Server offline" }]);
    await session.configuration!.mcpReconnect!(row.name);
    expect(fake.calls("config/mcpServer/reload")).toEqual([undefined]);
    row.runtimeStatus = "connected";
    row.authStatus = "oAuth";
    expect(await session.configuration!.mcpStatus!()).toMatchObject([{ status: "connected" }]);
    fake.on("config/mcpServer/reload", () => { throw Object.assign(new Error("Reload failed"), { code: -32603 }); });
    await expect(session.configuration!.mcpReconnect!(row.name)).rejects.toThrow("Reload failed");
    expect(await session.configuration!.mcpStatus!()).toMatchObject([{ reconnect: "all" }]);
    await session.close();
  });

  it("uses one launch config read for MCP choices, effort defaults and the reasoning summary", async () => {
    const { fake, harness } = setup();
    fake.on("config/read", () => ({ config: { model_reasoning_effort: "high", model_reasoning_summary: "concise",
      mcp_servers: { calendar: { command: "calendar" } } }, origins: {} }));
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask", mcpChoices: { calendar: false } });
    onTestFinished(() => session.close());
    await session.send(userText("Continue"));
    expect(fake.calls("config/read")).toEqual([{ cwd: "C:/work" }]);
    expect(fake.calls("thread/start")[0].config).toEqual({ "mcp_servers.calendar.enabled": false });
  });

  it("retains a startup failure reported before thread/start returns", async () => {
    const { fake, harness } = setup();
    fake.on("thread/start", ({ cwd }) => {
      fake.notify("mcpServer/startupStatus/updated", { threadId: "thr_1", name: "calendar", status: "failed", error: "Connection refused" });
      return threadStartResponse("thr_1", cwd);
    });
    fake.on("mcpServerStatus/list", () => ({ data: [{ name: "calendar", runtimeStatus: null, authStatus: "unsupported" }], nextCursor: null }));
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    expect(await session.configuration!.mcpStatus!()).toMatchObject([{ status: "failed", detail: "Connection refused", reconnect: "all" }]);
    await session.close();
  });

  it("offers Ultra only on models that list it and sends the selected effort on the next turn", async () => {
    const { fake, harness } = setup();
    const model = { model: "gpt-test", displayName: "GPT", inputModalities: ["text"] };
    fake.on("model/list", () => ({ nextCursor: null, data: [
      { ...model, supportedReasoningEfforts: ["xhigh", "max", "ultra"].map(reasoningEffort => ({ reasoningEffort })) },
      { ...model, model: "gpt-other", upgrade: "gpt-test", supportedReasoningEfforts: [{ reasoningEffort: "high" }] },
      { ...model, model: "retiring", deprecated: true, supportedReasoningEfforts: [] },
    ] }));
    const { models } = await harness.catalog("C:/work");
    expect(models.map(m => m.older)).toEqual([false, true, true]);
    expect(models[0]?.efforts.map(e => e.label)).toEqual(["Extra high", "Max", "Ultra"]);
    expect(models[1]?.efforts.map(e => e.label)).toEqual(["High"]);
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    await session.updateSettings({ effort: "ultra" });
    await session.send(userText("use the selected effort"));
    expect(fake.calls("turn/start")[0]).toMatchObject({ effort: "ultra" });
    await session.close();
    await harness.dispose();
  });

  it.each([
    { source: "thread reply", reply: "max", config: "high", expected: "max" },
    { source: "project config", reply: null, config: "max", expected: "max" },
    { source: "model default", reply: null, config: undefined, expected: "medium" },
  ])("restores the effort from the $source explicitly and leaves untouched turns alone", async ({ reply, config, expected }) => {
    const { fake, harness } = setup();
    onTestFinished(() => harness.dispose());
    fake.on("config/read", ({ cwd }) => ({ config: { model_reasoning_effort: cwd === "C:/work" ? config : "high" } }));
    fake.on("thread/start", ({ cwd }) => ({ ...threadStartResponse("thr_1", cwd), reasoningEffort: reply }));
    const model = { displayName: "GPT", inputModalities: ["text"], supportedReasoningEfforts: [] };
    fake.on("model/list", () => ({ nextCursor: null, data: [
      { ...model, model: "gpt-other", defaultReasoningEffort: "high" },
      { ...model, model: "gpt-test", defaultReasoningEffort: "medium", isDefault: true },
    ] }));
    const catalog = await harness.catalog("C:/work");
    expect(catalog.configuredModel).toBeUndefined();
    expect(catalog.models.find(m => m.isDefault)?.defaultEffort).toBe("medium");

    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { until } = collect(session);
    const send = async (prompt: string) => {
      const { turnId } = await session.send(userText(prompt));
      fake.notify("turn/completed", { threadId: "thr_1", turn: turn(turnId!, "completed") });
      await until(e => e.type === "turn.completed" && e.turnId === turnId);
      return fake.calls("turn/start").at(-1);
    };
    expect(fake.calls("thread/start")[0]).not.toHaveProperty("config.model_reasoning_effort");
    expect(session.settings()).toMatchObject({ effort: null,
      effortInfo: { override: null, effective: expected, recommended: "medium",
        inherited: { value: expected, source: reply ? "thread" : config ? "user" : "model" } } });
    expect(await send("Untouched")).not.toHaveProperty("effort");

    const choose = (effort: string | null) => session.updateSettings({ effort });
    expect(await choose("low")).toMatchObject({ effort: "low", effortInfo: { override: "low", effective: "low" } });
    expect(await send("Low")).toHaveProperty("effort", "low");
    expect(await choose(null)).toMatchObject({ effort: null, effortInfo: { override: null, effective: expected } });
    expect(await send("Default")).toHaveProperty("effort", expected);
    expect(session.settings().effortInfo?.effective).toBe(expected);
    expect(await send("Default again")).not.toHaveProperty("effort");
  });

  it.each([
    { configured: true, initial: null }, { configured: false, initial: null }, { configured: false, initial: "medium" },
  ])("retries an effort reset until config or model discovery supplies a replacement (configured: $configured, initial: $initial)", async ({ configured, initial }) => {
    const { fake, harness } = setup();
    onTestFinished(() => harness.dispose());
    fake.on("thread/start", () => ({ ...threadStartResponse(), reasoningEffort: initial }));
    fake.on("model/list", () => ({ nextCursor: null, data: [
      { model: configured ? "gpt-test" : "gpt-other", isDefault: configured, defaultReasoningEffort: "medium" },
    ] }));
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { until } = collect(session);
    await session.updateSettings({ effort: "low" });
    const { turnId } = await session.send(userText("Low"));
    fake.notify("turn/completed", { threadId: "thr_1", turn: turn(turnId!, "completed") });
    await until(e => e.type === "turn.completed");
    await session.updateSettings({ effort: null });

    if (configured) {
      const modelReadsAtStart = fake.calls("model/list").length;
      fake.on("config/read", () => { throw new Error("Config unavailable"); });
      await expect(session.send(userText("Default"))).rejects.toThrow("Config unavailable");
      expect(fake.calls("model/list")).toHaveLength(modelReadsAtStart);
      expect(fake.calls("turn/start")).toHaveLength(1);
      expect(session.settings().effortInfo?.override).toBeNull();
      fake.on("config/read", () => ({ config: { model_reasoning_effort: "max" } }));
    } else {
      await expect(session.send(userText("Default"))).rejects.toThrow(/effort/i);
      expect(fake.calls("turn/start")).toHaveLength(1);
      fake.on("model/list", () => ({ nextCursor: null, data: [{ model: "gpt-test", isDefault: true, defaultReasoningEffort: "medium" }] }));
    }

    const next = await session.send(userText("Use default"));
    const request = fake.calls("turn/start").at(-1);
    expect(request).toHaveProperty("effort", configured ? "max" : "medium");
    fake.notify("turn/completed", { threadId: "thr_1", turn: turn(next.turnId!, "completed") });
    await until(e => e.type === "turn.completed" && e.turnId === next.turnId);
    await session.send(userText("Send again"));
    expect(fake.calls("turn/start").at(-1)).not.toHaveProperty("effort");
  });

  it("returns a pinned thread to the configured model while keeping the choice inherited", async () => {
    const { fake, harness } = setup();
    fake.on("config/read", () => ({ config: { model: "gpt-configured" } }));
    fake.on("model/list", () => ({ data: [], nextCursor: null }));
    const catalog = await harness.catalog("C:/work");
    expect(catalog.models.find(m => m.id === catalog.configuredModel)?.label).toBe("gpt-configured");
    const session = await harness.createSession({ cwd: "C:/work", model: "gpt-test", mode: "ask" });
    onTestFinished(() => session.close());
    expect(await session.updateSettings({ model: null })).toMatchObject({ model: null, appliedModel: "gpt-test" });
    const { until } = collect(session);
    const first = await session.send(userText("Use default"));
    expect(session.settings()).toMatchObject({ model: null, appliedModel: "gpt-configured" });
    expect(fake.calls("turn/start").at(-1)).toHaveProperty("model", "gpt-configured");
    expect(session.settings().model).toBeNull();
    fake.notify("turn/completed", { threadId: "thr_1", turn: turn(first.turnId!, "completed") });
    await until(e => e.type === "turn.completed");
    fake.on("model/list", () => ({ data: [{ model: "gpt-configured", defaultReasoningEffort: "high" }], nextCursor: null }));
    await session.send(userText("Use its reported effort"));
    expect(fake.calls("turn/start").at(-1)).toHaveProperty("effort", "high");
  });

  it("discards an effort read superseded by a model change during turn preparation", async () => {
    const { fake, harness } = setup();
    fake.on("model/list", () => ({ nextCursor: null, data: [
      { model: "gpt-test", isDefault: true, defaultReasoningEffort: "medium" },
      { model: "gpt-latest", isDefault: false, defaultReasoningEffort: "high" },
    ] }));
    const session = await harness.createSession({ cwd: "C:/work", model: "gpt-test", effort: "high", mode: "ask" });
    onTestFinished(() => session.close());
    await session.updateSettings({ effort: null });
    let release!: () => void;
    fake.on("config/read", () => new Promise(resolve => {
      release = () => resolve({ config: { model_reasoning_effort: "low" } });
    }));
    const abandoned = expect(session.send(userText("Use the default"))).rejects.toThrow("settings changed");
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    fake.on("config/read", () => ({ config: {} }));
    expect(await session.updateSettings({ model: "gpt-latest" })).toMatchObject({ model: "gpt-latest", appliedModel: "gpt-test" });
    release();
    await abandoned;
    expect(fake.calls("turn/start")).toEqual([]);
    await session.send(userText("Use the updated model"));
    expect(fake.calls("turn/start")).toMatchObject([{ model: "gpt-latest", effort: "high" }]);
    expect(session.settings().appliedModel).toBe("gpt-latest");
  });

  it("retains a pending default across resume and retries after a refused turn", async () => {
    const { fake, harness } = setup();
    const config = { cwd: "C:/work", mode: "ask", effortState: effortStorage() } as const;
    fake.on("thread/start", () => ({ ...threadStartResponse(), reasoningEffort: "max" }));
    const first = await harness.createSession(config);
    await first.updateSettings({ effort: "low" });
    await first.send(userText("Low"));
    await first.updateSettings({ effort: null });
    await first.close();

    fake.on("model/list", () => ({ data: [{ model: "gpt-test", isDefault: true, defaultReasoningEffort: "medium" }], nextCursor: null }));
    fake.on("thread/resume", () => ({ ...threadStartResponse(), reasoningEffort: "low", collaborationMode: null }));
    const resumed = await harness.resumeSession(first.handle(), config);
    onTestFinished(() => resumed.close());
    fake.on("turn/start", () => { throw new Error("Turn refused"); });
    await expect(resumed.send(userText("Default"))).rejects.toThrow("Turn refused");
    expect(resumed.settings()).toMatchObject({ effort: null, effortInfo: { override: null, effective: "max" } });
    fake.on("turn/start", () => ({ turn: turn("next") }));
    await resumed.send(userText("Retry"));
    expect(fake.calls("turn/start").at(-1)).toHaveProperty("effort", "max");
    expect(resumed.settings().effortInfo?.effective).toBe("max");
  });

  it("re-resolves inherited effort for a new model and a config edit while pinned", async () => {
    const { fake, harness } = setup();
    let configured = "max";
    fake.on("config/read", () => ({ config: { model_reasoning_effort: configured },
      origins: { model_reasoning_effort: { name: { type: "project" } } } }));
    fake.on("model/list", () => ({ nextCursor: null, data: [
      { model: "gpt-test", defaultReasoningEffort: "medium" },
      { model: "gpt-other", defaultReasoningEffort: "xhigh" },
    ] }));
    fake.on("thread/start", () => ({ ...threadStartResponse(), reasoningEffort: "low" }));
    const config = { cwd: "C:/work", mode: "ask", effort: "low", effortState: effortStorage() } as const;
    const first = await harness.createSession(config);
    onTestFinished(() => first.close());
    expect(first.settings().effortInfo).toMatchObject({ override: "low", effective: "low", recommended: "medium",
      inherited: { value: "max", source: "project" } });
    expect((await first.updateSettings({ model: "gpt-other" })).effortInfo).toMatchObject({ recommended: "xhigh" });
    configured = "high";
    await first.refreshEffort!();
    expect(first.settings().effortInfo?.inherited).toEqual({ value: "high", source: "project" });
    configured = "max";
    const reset = await first.updateSettings({ effort: null });
    expect(reset.effortInfo).toMatchObject({ override: null, effective: "max", recommended: "xhigh" });
    const handle = first.handle();
    await first.close();
    const resumed = await harness.resumeSession(handle, { ...config, model: reset.model, effort: null });
    onTestFinished(() => resumed.close());
    await resumed.send(userText("Use the inherited effort"));
    expect(fake.calls("turn/start").at(-1)).toMatchObject({ model: "gpt-other", effort: "max" });
  });

  it("inherits the native policy through the first turn and sends configured reasoning defaults", async () => {
    const { fake, harness } = setup();
    fake.on("thread/start", () => ({ ...threadStartResponse(), sandbox: { type: "readOnly", networkAccess: false } }));
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask", effort: "ultra",
      options: { inheritPermissionMode: true, adapterOptions: { reasoningSummary: "concise", serviceTier: "priority" } } });
    expect(fake.calls("thread/start")[0]).toMatchObject({ serviceTier: "priority",
      config: { model_reasoning_effort: "ultra", model_reasoning_summary: "concise" } });
    for (const key of ["approvalPolicy", "approvalsReviewer", "sandbox"]) expect(fake.calls("thread/start")[0]).not.toHaveProperty(key);
    expect(session.settings().mode).toBe("read-only");
    await session.send(userText("first"));
    expect(fake.calls("turn/start")[0]).toMatchObject({ summary: "concise", effort: "ultra" });
    expect(fake.calls("turn/start")[0]).not.toHaveProperty("sandboxPolicy");
    await session.close();
  });

  it("applies a chosen service tier and clears it on return to standard speed", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask", options: { adapterOptions: { serviceTier: "priority" } } });
    const { until } = collect(session);
    await session.send(userText("first"));
    expect(fake.calls("turn/start")[0]).toMatchObject({ serviceTier: "priority" });
    fake.notify("turn/completed", { threadId: "thr_1", turn: turn("turn_1", "completed") });
    await until(e => e.type === "turn.completed");
    await session.updateSettings({ adapterOptions: { serviceTier: null } });
    await session.send(userText("second"));
    expect(fake.calls("turn/start")[1]).toMatchObject({ serviceTier: "default" });
    await session.close();
  });

  it("exposes Standard as null while retaining the native setting id", async () => {
    const { fake, harness } = setup();
    fake.on("model/list", () => ({ nextCursor: null, data: [
      { model: "base", displayName: "Base", isDefault: true, supportedReasoningEfforts: [], inputModalities: [],
        serviceTiers: [{ id: "default", name: "Standard", description: "" }], defaultServiceTier: "default" },
    ] }));
    fake.on("config/read", () => ({ config: { service_tier: "default" } }));
    expect(await harness.catalog("C:/work")).toMatchObject({ configuredServiceTier: null, models: [{
      configuredServiceTier: null, defaultServiceTier: null, serviceTiers: [{ id: "default", standard: true }],
    }] });
  });

  it("keeps inherited and applied speed separate from a pending explicit Standard choice", async () => {
    const { fake, harness } = setup();
    fake.on("model/list", () => ({ nextCursor: null, data: [
      { model: "priority-model", displayName: "Priority", isDefault: true, supportedReasoningEfforts: [], inputModalities: [],
        serviceTiers: [{ id: "priority", name: "Fast", description: "" }] },
      { model: "fast-model", displayName: "Fast", isDefault: false, supportedReasoningEfforts: [], inputModalities: [],
        serviceTiers: [{ id: "fast", name: "Fast", description: "" }] },
      { model: "turbo-model", displayName: "Turbo", isDefault: false, supportedReasoningEfforts: [], inputModalities: [],
        serviceTiers: [{ id: "turbo", name: "Turbo", description: "" }], defaultServiceTier: "turbo" },
    ] }));
    fake.on("config/read", () => ({ config: { service_tier: "fast" } }));
    fake.on("thread/start", () => ({ ...threadStartResponse(), serviceTier: "priority" }));
    const catalog = await harness.catalog("C:/work");
    expect(catalog.configuredServiceTier).toBe("priority");
    expect(catalog.models.map(m => m.configuredServiceTier)).toEqual(["priority", "fast", "turbo"]);
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    expect(fake.calls("thread/start")[0]).not.toHaveProperty("serviceTier");
    expect(session.settings().adapterOptions?.serviceTier).toBeUndefined();
    expect(session.settings().appliedServiceTier).toBe("priority");
    expect(await session.updateSettings({ adapterOptions: { serviceTier: null } })).toMatchObject({ adapterOptions: { serviceTier: null }, appliedServiceTier: "priority" });
    expect(session.settings()).toMatchObject({ adapterOptions: { serviceTier: null }, appliedServiceTier: "priority" });
    await session.send(userText("Run at standard speed"));
    expect(fake.calls("turn/start")[0]).toMatchObject({ serviceTier: "default" });
    const { until } = collect(session);
    const { sandbox, ...thread } = threadStartResponse();
    fake.notify("thread/settings/updated", { threadId: "thr_1", threadSettings: { ...thread, effort: thread.reasoningEffort,
        collaborationMode: { mode: "default" }, sandboxPolicy: sandbox, serviceTier: "default" } });
    expect(await until(e => e.type === "settings.updated" && e.settings.appliedServiceTier === null))
      .toMatchObject({ settings: { adapterOptions: { serviceTier: null }, appliedServiceTier: null } });
  });

  it("reads a named permission profile and keeps it when the workspace is reopened", async () => {
    const { fake, harness } = setup();
    fake.on("permissionProfile/list", () => ({ data: [{ id: "limited", allowed: true }, { id: "blocked", allowed: false }], nextCursor: null }));
    const folders = { cwd: "C:/work", extraRoots: ["C:/docs"] };
    const choice = { kind: "profile", id: "limited" } as const;
    const config = { cwd: folders.cwd, mode: "custom", options: { nativePermission: choice }, folders } as const;
    const first = await harness.createSession(config);
    expect(first.settings()).toMatchObject({ mode: "custom", permissionReport: { profile: "limited" } });
    const handle = first.handle();
    await first.close();
    const moved = { cwd: "C:/next", extraRoots: [] };
    const reopened = await harness.resumeSession(handle, { ...config, folders: moved });
    onTestFinished(() => reopened.close());
    expect(fake.calls("thread/resume").at(-1)).toMatchObject({ cwd: moved.cwd, runtimeWorkspaceRoots: [moved.cwd], permissions: "limited" });
    await expect(reopened.readWorkspace!()).resolves.toMatchObject({ cwd: moved.cwd, extraRoots: [] });
    await expect(reopened.updateSettings({ mode: "custom", nativePermission: { kind: "profile", id: "blocked" } }))
      .rejects.toThrow("organization");
    expect(fake.calls("thread/settings/update")).toHaveLength(0);
  });

  it.each(["danger-full-access", "read-only"] as const)("checks readiness for the selected custom sandbox when leaving %s", async outgoing => {
    const { fake, harness } = setup();
    const custom = (sandbox: string) => ({ kind: "custom", sandbox, approvalPolicy: "on-request", reviewer: "user" }) as const;
    fake.on("windowsSandbox/readiness", () => ({ status: "notConfigured" }));
    const config = { cwd: "C:/work", mode: "custom", options: { nativePermission: custom(outgoing) } } as const;
    const session = outgoing === "read-only"
      ? await harness.resumeSession({ harness: "codex", cwd: config.cwd, nativeId: "thr_1" }, config)
      : await harness.createSession(config);
    onTestFinished(() => session.close());
    const target = custom(outgoing === "read-only" ? "danger-full-access" : "read-only");
    if (outgoing === "read-only") {
      fake.on("windowsSandbox/readiness", () => { throw new Error("Full access should not check readiness"); });
      await expect(session.updateSettings({ nativePermission: target })).resolves.toMatchObject({ nativePermission: target });
      expect(fake.calls("thread/settings/update")).toHaveLength(1);
      expect(fake.calls("windowsSandbox/readiness")).toHaveLength(1);
    } else {
      await expect(session.updateSettings({ nativePermission: target })).rejects.toThrow("needs setup");
      expect(session.settings().nativePermission).toEqual(custom(outgoing));
      expect(fake.calls("thread/settings/update")).toHaveLength(0);
      expect(fake.calls("windowsSandbox/readiness")).toHaveLength(2);
    }
  });

  it("waits for matching permission settings after an unrelated native update", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const threadId = session.handle().nativeId;
    const { sandbox, ...thread } = threadStartResponse();
    const notify = (sandboxPolicy: unknown) => fake.notify("thread/settings/updated", { threadId,
      threadSettings: { ...thread, effort: thread.reasoningEffort, collaborationMode: { mode: "default" }, sandboxPolicy } });
    fake.on("thread/settings/update", () => { notify(sandbox); return {}; });
    const settings = session.updateSettings({ mode: "read-only" });
    const settled = vi.fn();
    void settings.then(settled, settled);
    await vi.waitFor(() => expect(fake.calls("thread/settings/update")).toHaveLength(1));
    expect(settled).not.toHaveBeenCalled();
    notify({ type: "readOnly", networkAccess: false });
    await expect(settings).resolves.toMatchObject({ mode: "read-only", permissionReport: { mode: "read-only" } });
  });

  it("blocks turns when Codex acknowledges a permission change but reports a different policy", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    fake.on("thread/settings/update", ({ threadId }) => {
      const { sandbox, ...thread } = threadStartResponse();
      fake.notify("thread/settings/updated", { threadId, threadSettings: { ...thread, effort: thread.reasoningEffort,
        collaborationMode: { mode: "default" }, sandboxPolicy: sandbox } });
      return {};
    });
    await expect(session.updateSettings({ mode: "read-only" })).rejects.toThrow("did not confirm");
    expect(session.settings().mode).toBe("ask");
    await expect(session.send(userText("Never sent"))).rejects.toThrow("did not confirm");
    expect(fake.calls("turn/start")).toEqual([]);
  });

  it("uses a session-owned Guardian event for one approved retry", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "auto" });
    onTestFinished(() => session.close());
    const { until } = collect(session);
    const threadId = session.handle().nativeId;
    fake.on("thread/approveGuardianDeniedAction", () => ({}));
    const denial = {
      threadId, turnId: "turn_1", reviewId: "guard-1", targetItemId: "item-1", decisionSource: "agent",
      startedAtMs: 1, completedAtMs: 2,
      review: { status: "denied", riskLevel: "medium", userAuthorization: "low", rationale: "Needs approval" },
      action: { type: "command", source: "shell", command: "git status", cwd: "C:/work" },
    };
    fake.notify("item/autoApprovalReview/completed", denial);
    const notice = await until(e => e.type === "item.completed" && e.item.kind === "notice" && !!e.item.guardianRetry);
    expect(notice).toMatchObject({ item: { guardianRetry: { state: "available", command: "git status", cwd: "C:/work" } } });
    if (notice.type !== "item.completed" || notice.item.kind !== "notice" || !notice.item.guardianRetry) throw new Error("Missing retry");
    const { actionId } = notice.item.guardianRetry;
    fake.notify("item/autoApprovalReview/completed", { ...denial, action: { ...denial.action, command: "unexpected" } });
    await expect(session.retryGuardianDenial!("different action")).rejects.toThrow("no longer available");
    await session.retryGuardianDenial!(actionId);
    expect(fake.calls("thread/approveGuardianDeniedAction")).toMatchObject([{
      threadId, event: { id: "guard-1", status: "denied", turn_id: "turn_1", action: { command: "git status" } },
    }]);
    fake.notify("item/autoApprovalReview/completed", denial);
    await new Promise(resolve => setImmediate(resolve));
    await expect(session.retryGuardianDenial!(actionId)).rejects.toThrow("no longer available");
    expect(fake.calls("thread/approveGuardianDeniedAction")).toHaveLength(1);
  });

  it("shows broader workspace overrides as Custom and checks a newly selected preset before sending", async () => {
    const { fake, harness } = setup();
    const sandbox = { type: "workspaceWrite", writableRoots: ["C:/another"], networkAccess: true, excludeTmpdirEnvVar: true, excludeSlashTmp: true };
    fake.on("thread/start", ({ cwd }) => ({ ...threadStartResponse("thr_1", cwd), sandbox }));
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    expect(session.settings().permissionReport).toMatchObject({ mode: "custom", label: "Custom", policy: { networkAccess: true, writableRoots: ["C:/another"] } });
    await expect(session.send(userText("Hold this"))).rejects.toThrow("did not confirm");
    await session.updateSettings({ mode: "auto" });
    await session.send(userText("first"));
    expect(fake.calls("thread/settings/update")[0]).toMatchObject({ approvalsReviewer: "auto_review",
      sandboxPolicy: { type: "workspaceWrite", networkAccess: false, writableRoots: [] } });
    expect(fake.calls("turn/start")[0]).not.toHaveProperty("sandboxPolicy");
    await session.close();
  });

  it("blocks steering if Codex reports broader permissions mid-turn", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { until } = collect(session);
    await session.send(userText("Start"));
    const { sandbox, ...thread } = threadStartResponse();
    fake.notify("thread/settings/updated", { threadId: session.handle().nativeId,
      threadSettings: { ...thread, effort: thread.reasoningEffort,
        collaborationMode: { mode: "default" }, sandboxPolicy: { ...sandbox, networkAccess: true } } });
    await until(e => e.type === "settings.updated" && e.settings.permissionReport?.mode === "custom");
    await expect(session.steer!(userText("Hold this"))).rejects.toThrow("did not confirm");
    expect(fake.calls("turn/steer")).toEqual([]);
  });

  it("verifies an unchanged team's Ask preset before dispatching to a broader resumed sandbox", async () => {
    const { fake, harness } = setup();
    fake.on("thread/resume", () => ({ ...threadStartResponse(), sandbox: { type: "dangerFullAccess" } }));
    fake.on("thread/settings/update", ({ threadId }) => {
      const { sandbox: _, ...thread } = threadStartResponse();
      fake.notify("thread/settings/updated", { threadId, threadSettings: { ...thread, effort: thread.reasoningEffort,
        collaborationMode: { mode: "default" }, sandboxPolicy: { type: "dangerFullAccess" } } });
      return {};
    });
    const session = await harness.resumeSession({ cwd: "C:/work", nativeId: "thr_1", harness: "codex" },
      { cwd: "C:/work", mode: "ask", role: "teamMember" });
    onTestFinished(() => session.close());
    await expect(session.send(userText("Hold team message"))).rejects.toThrow("did not confirm");
    expect(fake.calls("thread/settings/update")).toEqual([expect.objectContaining({ sandboxPolicy: { type: "workspaceWrite",
      writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false } })]);
    expect(fake.calls("turn/start")).toEqual([]);
  });

  it("shows reasoning after the native summary setting changes", async () => {
    const { fake, harness } = setup();
    fake.on("config/read", () => ({ config: { model_reasoning_summary: "concise" } }));
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until } = collect(session);
    await session.send(userText("first"));
    const item = { type: "reasoning", id: "reasoning-before-update", summary: ["A thought"], content: [] };
    fake.notify("item/completed", { threadId: "thr_1", turnId: "turn_1", item });
    expect(await until(e => e.type === "item.completed")).toMatchObject({ item: { text: "A thought" } });
    const { sandbox, ...thread } = threadStartResponse("thr_1", "C:/work");
    fake.notify("thread/settings/updated", { threadId: "thr_1", threadSettings: { ...thread, effort: thread.reasoningEffort,
        collaborationMode: { mode: "default" }, sandboxPolicy: sandbox, summary: "detailed" } });
    fake.notify("item/completed", { threadId: "thr_1", turnId: "turn_1", item: { ...item, id: "reasoning-after-update" } });
    expect(await until(e => e.type === "item.completed" && e.item.id === "reasoning-after-update")).toMatchObject({ item: { text: "A thought" } });
    await session.close();
  });

  it.each([null, "read-only", "workspace-write", "danger-full-access"])("checks the inherited Windows sandbox before thread/start (%s)", async sandbox => {
    const { fake, harness } = setup();
    fake.on("model/list", () => ({ data: [], nextCursor: null }));
    fake.on("windowsSandbox/readiness", () => ({ status: "notConfigured" }));
    fake.on("config/read", () => ({ config: { sandbox_mode: sandbox } }));
    const catalog = await harness.catalog("C:/work");
    const create = () => harness.createSession({ cwd: "C:/work", mode: "ask", options: { inheritPermissionMode: true } });
    if (sandbox === "danger-full-access") {
      expect(catalog.defaultMode).toBeUndefined();
      fake.on("thread/start", () => ({ ...threadStartResponse(), approvalPolicy: "never", sandbox: { type: "dangerFullAccess" } }));
      const session = await create();
      await session.send(userText("first"));
      expect(fake.calls("thread/start")[0]).not.toHaveProperty("sandbox");
      expect(fake.calls("turn/start")[0]).not.toHaveProperty("sandboxPolicy");
      await session.close();
    } else {
      expect(catalog.defaultMode).not.toBe("full-access");
      await expect(create()).rejects.toThrow(/Set up in Codex/);
      expect(fake.calls("thread/start")).toEqual([]);
    }
    await harness.dispose();
  });

  it.each(["ready", "notConfigured", "updateRequired"] as const)("respects Windows sandbox readiness %s", async status => {
    const { fake, harness } = setup();
    fake.on("model/list", () => ({ data: [], nextCursor: null }));
    fake.on("windowsSandbox/readiness", () => ({ status }));
    expect((await harness.catalog("C:/work")).windowsSandbox).toBe(status);
    const create = (mode: "ask" | "full-access") => harness.createSession({ cwd: "C:/work", mode });
    if (status === "ready") await (await create("ask")).close();
    else {
      const message = status === "notConfigured" ? /needs setup/ : /needs an update/;
      await expect(create("ask")).rejects.toThrow(message);
      expect(fake.calls("thread/start")).toEqual([]);
      const session = await create("full-access");
      for (const mode of ["ask", "auto", "read-only"] as const) await expect(session.updateSettings({ mode })).rejects.toThrow(message);
      expect(session.settings().mode).toBe("full-access");
      fake.on("windowsSandbox/readiness", () => ({ status: "ready" }));
      expect((await session.updateSettings({ mode: "ask" })).mode).toBe("ask");
      await session.close();
    }
    await harness.dispose();
  });
  it.each(["implement", "revise"] as const)("carries the chosen plan and mode into a %s turn", async action => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask", planMode: true });
    const { until } = collect(session);
    await session.send(userText("Make a plan"));
    expect(fake.calls("turn/start")[0].collaborationMode.mode).toBe("plan");
    const markdown = "# Plan\n\n1. Create a file";
    fake.notify("item/completed", { threadId: "thr_1", turnId: "turn_1", item: { type: "plan", id: "p", text: markdown } });
    fake.notify("turn/completed", { threadId: "thr_1", turn: turn("turn_1", "completed") });
    await until(e => e.type === "turn.completed");
    const feedback = action === "revise" ? userText("Use the existing file instead") : [];
    await session.send([{ type: "text", text: markdown, planAction: action }, ...feedback]);
    const next = fake.calls("turn/start")[1];
    expect(next.collaborationMode).toMatchObject({ mode: action === "implement" ? "default" : "plan", settings: { model: "gpt-test", reasoning_effort: "medium" } });
    expect(next.input.map((p: { text: string }) => p.text)).toEqual([expect.stringContaining(markdown), ...feedback.map(p => p.text)]);
    expect(session.settings().planMode).toBe(action === "revise");
    expect(fake.calls("thread/prepareApprovedPlan")).toEqual([]);
    await session.close();
  });

  it("leaves a fresh thread idle when native plan preparation fails", async () => {
    const { fake, harness } = setup();
    fake.on("thread/prepareApprovedPlan", () => { throw new Error("Could not save the plan"); });
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    await expect(session.send([{ type: "text", planAction: "implement", text: "# Approved plan" }])).rejects.toThrow("Could not save the plan");
    expect(fake.calls("turn/start")).toEqual([]);
    expect(await session.send(userText("Try a different approach"))).toEqual({ turnId: "turn_1" });
  });

  it("prepares a fresh implementation thread before starting the turn", async () => {
    const { fake, harness } = setup();
    fake.on("thread/prepareApprovedPlan", () => ({ prompt: "Use the prepared plan" }));
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    await session.send([{ type: "text", text: "# Approved plan", planAction: "implement" }]);
    expect(fake.calls("thread/prepareApprovedPlan")).toEqual([{ threadId: "thr_1", markdown: "# Approved plan" }]);
    expect(fake.calls("turn/start")[0].input[0].text).toBe("Use the prepared plan");
    await session.close();
  });

  it("preserves mentions and feedback when replacing the plan with Codex's prepared prompt", async () => {
    const { fake, harness } = setup();
    fake.on("thread/prepareApprovedPlan", () => ({ prompt: "Prepared plan" }));
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    await session.send([
      { type: "text", text: "Follow @feedback.ts", mentions: { "feedback.ts": "C:/work/feedback.ts" } },
      { type: "text", text: "# Approved plan", planAction: "implement", mentions: { "plan.md": "C:/work/plan.md" } },
      { type: "text", text: "Keep the existing test." },
    ]);
    expect(fake.calls("turn/start")[0].input).toEqual([
      { type: "mention", name: "feedback.ts", path: "C:/work/feedback.ts" },
      { type: "text", text: "Follow @feedback.ts", text_elements: [] },
      { type: "mention", name: "plan.md", path: "C:/work/plan.md" },
      { type: "text", text: "Prepared plan", text_elements: [] },
      { type: "text", text: "Keep the existing test.", text_elements: [] },
    ]);
  });

  it.each(["allow", "deny"] as const)("shows the native implementation request and answers %s", async decision => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask", planMode: true });
    const { until } = collect(session);
    const params = { threadId: "thr_1", turnId: "t", planContent: "# Plan" };
    const result = fake.request("item/plan/requestImplementation", params);
    expect(await until(e => e.type === "item.completed")).toMatchObject({ item: { kind: "plan", turnId: "t", text: "# Plan" } });
    const event = await until(e => e.type === "request.opened");
    if (event.type !== "request.opened") throw new Error("Expected a request");
    expect(event.request).toMatchObject({ kind: "plan_approval", plan: "# Plan" });
    const receipt = await session.respond(event.request.id, { kind: "decision", decision });
    expect(receipt).toBeUndefined();
    expect(fake.calls("turn/start")).toEqual([]);
    expect(await result).toEqual({ decision: decision === "allow" ? "accept" : "decline" });
    await expect(fake.request("item/plan/requestImplementation", { ...params, planContent: [] })).rejects.toBeTruthy();
    await session.close();
  });

  it("starts one replacement for an unsaved thread, then sends on its new id", async () => {
    const { fake, harness } = setup();
    fake.on("thread/resume", () => { throw Object.assign(new Error("no rollout found for thread id old"), { code: -32600 }); });
    const handle = { nativeId: "old", cwd: "C:/moved", harness: "codex" };
    const session = await harness.resumeSession(handle, { cwd: handle.cwd, mode: "ask", instructions: "Project notes", mayStartFresh: true });
    const { until } = collect(session);
    expect(await until(e => e.type === "session.ready")).toMatchObject({ nativeId: "thr_1", cwd: handle.cwd });
    expect(fake.calls("thread/start")).toEqual([expect.objectContaining({ cwd: handle.cwd, developerInstructions: "Project notes" })]);
    await session.send(userText("hello"));
    expect(fake.calls("turn/start")).toEqual([expect.objectContaining({ threadId: session.handle().nativeId })]);
    await session.close();
  });

  it.each([
    [true, -32000, "no rollout found for thread id old"],
    [true, -32600, "no rollout found for thread id old-other"],
    [true, -32600, "permission denied"],
    [false, -32600, "no rollout found for thread id old"],
  ] as const)("preserves resume errors (may start fresh %s, %i, %s)", async (mayStartFresh, code, message) => {
    const { fake, harness } = setup();
    fake.on("thread/resume", () => { throw Object.assign(new Error(message), { code }); });
    const handle = { harness: "codex", nativeId: "old", cwd: "C:/work" };
    await expect(harness.resumeSession(handle, { cwd: handle.cwd, mode: "ask", mayStartFresh }))
      .rejects.toMatchObject({ method: "thread/resume", code, message: "thread/resume: " + message });
    expect(fake.calls("thread/start")).toEqual([]);
  });

  it("resumes a relocated chat by its saved thread id in the repaired working folder", async () => {
    const { fake, harness } = setup();
    const first = await harness.createSession({ cwd: "C:/old/chats/one", mode: "ask", chat: true });
    const handle = first.handle();
    await first.close();
    const cwd = "C:/moved/chats/one";
    const resumed = await harness.resumeSession({ ...handle, cwd }, { cwd, mode: "ask", chat: true });
    expect(fake.calls("thread/resume")).toEqual([expect.objectContaining({ threadId: handle.nativeId, cwd })]);
    expect(resumed.handle()).toEqual({ ...handle, cwd });
    await resumed.close();
  });

  it("starts a thread with the mode's policy and reports ready", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until } = collect(session);

    const init = fake.calls("initialize")[0];
    expect(init.capabilities.experimentalApi).toBe(true);
    expect(init.capabilities.optOutNotificationMethods).toContain("turn/diff/updated");
    expect(fake.calls("thread/start")[0]).toMatchObject({
      cwd: "C:/work",
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandbox: "workspace-write",
    });
    const ready = await until((e) => e.type === "session.ready");
    expect(ready).toMatchObject({ nativeId: "thr_1", settings: { model: null, appliedModel: "gpt-test", effort: null, mode: "ask",
      effortInfo: { effective: "medium" } } });
    expect(session.handle()).toEqual({ harness: "codex", nativeId: "thr_1", cwd: "C:/work" });
  });

  it("streams a turn: items, deltas, completion, status", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until, events } = collect(session);

    const { turnId } = await session.send(userText("hello"));
    expect(turnId).toBe("turn_1");
    expect(fake.calls("turn/start")[0].input).toEqual([{ type: "text", text: "hello", text_elements: [] }]);

    fake.notify("turn/started", { threadId: "thr_1", turn: turn("turn_1") });
    fake.notify("item/started", { threadId: "thr_1", turnId: "turn_1", startedAtMs: 1, item: { type: "agentMessage", id: "msg_1", text: "", phase: null, moderation: null, memoryCitation: null, delivery: null, questions: null } });
    fake.notify("item/agentMessage/delta", { threadId: "thr_1", turnId: "turn_1", itemId: "msg_1", delta: "Hel" });
    fake.notify("item/agentMessage/delta", { threadId: "thr_1", turnId: "turn_1", itemId: "msg_1", delta: "lo" });
    fake.notify("item/completed", { threadId: "thr_1", turnId: "turn_1", completedAtMs: 2, item: { type: "agentMessage", id: "msg_1", text: "Hello", phase: null, moderation: null, memoryCitation: null, delivery: null, questions: null } });
    // Another thread's events on the same process must be ignored.
    fake.notify("item/agentMessage/delta", { threadId: "other", turnId: "x", itemId: "msg_1", delta: "nope" });
    fake.notify("turn/completed", { threadId: "thr_1", turn: turn("turn_1", "completed") });

    const done = await until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ turnId: "turn_1", outcome: "completed", durationMs: 1234 });
    const deltas = events.filter((e) => e.type === "item.delta").map((e) => (e as { delta: string }).delta);
    expect(deltas).toEqual(["Hel", "lo"]);
    const completed = events.find((e) => e.type === "item.completed");
    expect(completed).toMatchObject({ item: { kind: "assistant_message", text: "Hello", status: "completed" } });
    const statuses = events.filter((e) => e.type === "session.status").map((e) => (e as { status: string }).status);
    expect(statuses).toEqual(["idle", "working", "idle"]);
  });

  it("updates an existing reply when the final-answer phase arrives in the turn snapshot", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until, events } = collect(session);
    const { turnId } = await session.send(userText("Start"));
    const scope = { threadId: "thr_1", turnId };
    fake.notify("turn/started", { ...scope, turn: turn(turnId!) });
    fake.notify("item/completed", { ...scope, item: { type: "agentMessage", id: "answer", text: "First answer", startedAtMs: 10, completedAtMs: 20 } });
    fake.notify("item/completed", { ...scope, item: { type: "reasoning", id: "more", summary: ["More work"], content: [] } });
    fake.notify("turn/completed", { ...scope, turn: turn(turnId!, "completed", {
      items: [{ type: "agentMessage", id: "answer", text: "First answer", phase: "final_answer" }],
    }) });
    await until(e => e.type === "turn.completed");
    const answers = events.filter(e => e.type === "item.completed" && e.item.id === "answer");
    expect(answers.at(-1)).toMatchObject({ item: { finalAnswer: true, text: "First answer", startedAt: 10, completedAt: 20 } });
  });

  it("leaves busy messages with the host until it retries", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until } = collect(session);
    await session.send(userText("first"));
    await expect(session.send(userText("second"))).rejects.toBeInstanceOf(BusyError);
    expect(fake.calls("turn/start")).toHaveLength(1);

    fake.notify("turn/completed", { threadId: "thr_1", turn: turn("turn_1", "completed") });
    await until(e => e.type === "turn.completed");
    expect(fake.calls("turn/start")).toHaveLength(1);
    await session.send(userText("second"));
    await vi.waitFor(() => expect(fake.calls("turn/start")).toHaveLength(2));
    expect(fake.calls("turn/start")[1].input[0].text).toBe("second");
  });

  it("reports native compaction progress and the context samples on either side", async () => {
    const { fake, harness } = setup();
    fake.on("thread/compact/start", () => ({}));
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until, events } = collect(session);
    const threadId = session.handle().nativeId, turnId = "compact-turn";
    const item = { type: "contextCompaction", id: "compact" };
    fake.notify("thread/tokenUsage/updated", { threadId, turnId: "previous", tokenUsage: tokenUsage(182_000, 200_000) });
    await session.compact!();
    expect(fake.calls("thread/compact/start")).toEqual([{ threadId }]);
    fake.notify("turn/started", { threadId, turn: turn(turnId) });
    fake.notify("item/started", { threadId, turnId, item });
    expect(await until(e => e.type === "item.started")).toMatchObject({
      item: { id: item.id, status: "in_progress", tokensBefore: 182_000, contextWindow: 200_000 },
    });
    fake.notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: tokenUsage(24_000, 200_000) });
    fake.notify("thread/tokenUsage/updated", { threadId: "child", turnId, tokenUsage: tokenUsage(888) });
    fake.notify("item/completed", { threadId, turnId, item });
    fake.notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: tokenUsage(30_000) });
    fake.notify("turn/completed", { threadId, turn: turn(turnId, "completed") });
    await until(e => e.type === "turn.completed");
    const completed = events.filter(e => e.type === "item.completed");
    expect(completed).toMatchObject([{ item: { kind: "compaction", id: item.id, status: "completed",
      tokensBefore: 182_000, tokensAfter: 24_000, contextWindow: 200_000 } }]);
    expect(events.flatMap(e => e.type === "usage.updated" ? [e.usage.contextTokens] : [])).toEqual([182_000, 24_000, 30_000]);
    await session.close();
  });

  it("leaves counts absent for unmeasured compactions and ignores usage from other turns", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until, events } = collect(session);
    const threadId = session.handle().nativeId, turnId = "auto";
    const compact = (phase: string, id: string) => fake.notify("item/" + phase, { threadId, turnId, item: { type: "contextCompaction", id } });
    compact("completed", "boundary");
    fake.notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: tokenUsage(182_000) });
    compact("started", "first");
    fake.notify("thread/tokenUsage/updated", { threadId, turnId: "other-turn", tokenUsage: tokenUsage(500) });
    compact("completed", "first");
    compact("started", "second");
    compact("completed", "second");
    fake.notify("turn/completed", { threadId, turn: turn(turnId, "completed") });
    await until(e => e.type === "turn.completed");
    const completed = events.flatMap(e => e.type === "item.completed" && e.item.kind === "compaction" ? [e.item] : []);
    expect(completed.map(i => [i.id, i.status, i.tokensBefore, i.tokensAfter])).toEqual([
      ["boundary", "completed", undefined, undefined], ["first", "completed", 182_000, undefined], ["second", "completed", undefined, undefined],
    ]);
    await session.close();
  });

  it("settles a compaction when its turn fails without an item completion", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until } = collect(session);
    const threadId = session.handle().nativeId, turnId = "compact-turn";
    fake.notify("item/started", { threadId, turnId, item: { type: "contextCompaction", id: "compact" } });
    fake.notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: tokenUsage(99) });
    fake.notify("turn/completed", { threadId, turn: turn(turnId, "failed", { error: { message: "Request failed" } }) });
    const done = await until(e => e.type === "item.completed" && e.item.kind === "compaction");
    expect(done).toMatchObject({ item: { id: "compact", status: "failed", error: "Request failed", tokensAfter: undefined } });
    await session.close();
  });

  it("shows a failed manual compaction when the CLI refuses the request", async () => {
    const { fake, harness } = setup();
    fake.on("thread/compact/start", () => { throw new Error("Cannot compact this thread"); });
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until } = collect(session);
    await expect(session.compact!()).rejects.toThrow("Cannot compact this thread");
    expect(await until(e => e.type === "item.completed")).toMatchObject({
      item: { kind: "compaction", status: "failed", error: expect.stringContaining("Cannot compact this thread") },
    });
    await session.close();
  });

  it("steers the running turn", async () => {
    const { fake, harness } = setup();
    fake.on("turn/steer", () => ({ turnId: "turn_1" }));
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    collect(session);
    await session.send(userText("go"));
    await session.steer!(userText("also this"));
    expect(fake.calls("turn/steer")[0]).toMatchObject({ threadId: "thr_1", expectedTurnId: "turn_1" });
  });

  it.each([
    { response: "plain", message: "no active turn to steer", data: undefined },
    { response: "structured", message: "The active turn cannot be steered",
      data: { codexErrorInfo: { activeTurnNotSteerable: { turnKind: "review" } } } },
  ])("reports a definitive $response steer rejection as busy after completion", async ({ message, data }) => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    collect(session);
    await session.send(userText("go"));
    // The turn completes while the steer is in flight; Codex rejects it.
    fake.on("turn/steer", () => {
      fake.notify("turn/completed", { threadId: "thr_1", turn: turn("turn_1", "completed") });
      throw Object.assign(new Error(message), { code: -32600, data });
    });
    await expect(session.steer!(userText("also this"))).rejects.toBeInstanceOf(BusyError);
    expect(fake.calls("turn/start")).toHaveLength(1);
  });

  it("leaves idle or reserved steers for the host to queue", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    await expect(session.steer!(userText("Idle"))).rejects.toBeInstanceOf(BusyError);
    let acknowledge!: () => void;
    fake.on("turn/start", () => new Promise(resolve => { acknowledge = () => resolve({ turn: turn("native") }); }));
    const sending = session.send(userText("First"));
    await vi.waitFor(() => expect(acknowledge).toBeTypeOf("function"));
    await expect(session.steer!(userText("Reserved"))).rejects.toBeInstanceOf(BusyError);
    acknowledge();
    await sending;
    expect(fake.calls("turn/start")).toHaveLength(1);
    expect(fake.calls("turn/steer")).toEqual([]);
  });

  it("rejects a stale steer target even when another turn is running", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { until } = collect(session);
    const { turnId } = await session.send(userText("First"));
    fake.notify("turn/completed", { threadId: "thr_1", turn: turn(turnId!, "completed") });
    await until(e => e.type === "turn.completed");
    await session.send(userText("Second"));
    await expect(session.steer!(userText("Late"), { expectedTurnId: turnId! })).rejects.toBeInstanceOf(BusyError);
    expect(fake.calls("turn/steer")).toEqual([]);
  });

  it.each(["disconnect", "internal error", "permission check"])("surfaces a steer %s without dispatching twice", async failure => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { until } = collect(session);
    await session.send(userText("First"));
    const complete = () => fake.notify("turn/completed", { threadId: "thr_1", turn: turn("turn_1", "completed") });
    fake.on("turn/steer", () => {
      if (failure === "disconnect") fake.crash();
      else complete();
      throw Object.assign(new Error("Could not confirm the steer"), { code: -32600 });
    });
    const options = failure === "permission check" ? { beforeDispatch: async () => {
      complete();
      await until(e => e.type === "turn.completed");
      return () => { throw new Error("Permission check failed"); };
    } } : {};
    await expect(session.steer!(userText("Steer"), { ...options, clientMessageId: "steer-id" }))
      .rejects.toThrow(failure === "disconnect" ? "app-server closed" : failure === "internal error" ? "Could not confirm" : "Permission check failed");
    expect(fake.calls("turn/start")).toHaveLength(1);
    expect(fake.calls("turn/steer")).toEqual(failure === "permission check" ? [] : [expect.objectContaining({ clientUserMessageId: "steer-id" })]);
  });

  it.each([false, true])("reports a disconnect using the native turn ID once known (%s)", async started => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { events, until } = collect(session);
    fake.on("turn/start", () => {
      if (started) fake.notify("turn/started", { threadId: "thr_1", turn: turn("native") });
      return new Promise(() => {});
    });
    const sending = expect(session.send(userText("Start"))).rejects.toThrow("app-server closed");
    await vi.waitFor(() => expect(fake.calls("turn/start")).toHaveLength(1));
    if (started) await until(e => e.type === "turn.started");
    fake.crash();
    await sending;
    const status = await until(e => e.type === "session.status" && e.status === "error");
    expect(status).toMatchObject(started ? { failedTurnId: "native" } : { message: expect.stringContaining("Codex stopped") });
    expect(events.filter(e => e.type === "turn.completed")).toEqual(started
      ? [expect.objectContaining({ turnId: "native", outcome: "failed" })] : []);
  });

  it("honors Stop once the reserved turn has a native ID, even if the start reply is lost", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { until } = collect(session);
    fake.on("turn/start", () => new Promise(() => {}));
    fake.on("turn/interrupt", ({ threadId, turnId }) => {
      fake.notify("turn/completed", { threadId, turn: turn(turnId, "interrupted") });
      return {};
    });
    const sending = expect(session.send(userText("Start"))).rejects.toThrow("app-server closed");
    await vi.waitFor(() => expect(fake.calls("turn/start")).toHaveLength(1));
    const acknowledged = vi.fn();
    await session.interrupt(true, undefined, acknowledged);
    expect(fake.calls("turn/interrupt")).toEqual([]);
    fake.notify("turn/started", { threadId: "thr_1", turn: turn("native") });
    expect(await until(e => e.type === "turn.completed")).toMatchObject({ turnId: "native", outcome: "interrupted", stoppedByUser: true });
    expect(fake.calls("turn/interrupt")).toEqual([{ threadId: "thr_1", turnId: "native" }]);
    expect(acknowledged).toHaveBeenCalledOnce();
    fake.crash();
    await sending;
  });

  it("keeps a native turn steerable when Codex announces it and then rejects the start reply", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { until } = collect(session);
    fake.on("turn/start", () => {
      fake.notify("turn/started", { threadId: "thr_1", turn: turn("native") });
      throw new Error("Failed to confirm start");
    });
    await expect(session.send(userText("Start"))).rejects.toThrow("Failed to confirm start");
    await until(e => e.type === "turn.started");
    await expect(session.send(userText("Second"))).rejects.toBeInstanceOf(BusyError);
    fake.on("turn/steer", () => ({ turnId: "native" }));
    await session.steer!(userText("Continue"));
    expect(fake.calls("turn/steer")).toMatchObject([{ expectedTurnId: "native" }]);
    expect(fake.calls("turn/start")).toHaveLength(1);
  });

  it("lets a native follow-up take ownership during local preparation without dispatching the reservation", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { until } = collect(session);
    let release!: () => void;
    const sending = expect(session.send(userText("Reserved"), {
      beforeDispatch: () => new Promise(resolve => { release = () => resolve(() => {}); }),
    })).rejects.toBeInstanceOf(BusyError);
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    fake.notify("turn/started", { threadId: "thr_1", turn: turn("follow-up") });
    await until(e => e.type === "turn.started" && e.turnId === "follow-up");
    release();
    await sending;
    expect(fake.calls("turn/start")).toEqual([]);
    fake.on("turn/steer", () => ({ turnId: "follow-up" }));
    await session.steer!(userText("Continue"));
    expect(fake.calls("turn/steer")).toMatchObject([{ expectedTurnId: "follow-up" }]);
  });

  it("ends the commands an interrupted turn left running", async () => {
    const { fake, harness } = setup();
    fake.on("turn/interrupt", () => ({})).on("thread/backgroundTerminals/terminate", () => ({ terminated: true }));
    fake.on("thread/backgroundTerminals/list", () => ({ nextCursor: null, data: [
      { itemId: "cmd_1", processId: "proc_9", command: "npm run watch", cwd: "C:/work" },
      { itemId: "unassociated", processId: "other", command: "test", cwd: "C:/work" },
    ] }));
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    collect(session);
    await session.send(userText("build"));
    fake.notify("item/started", {
      threadId: "thr_1",
      turnId: "turn_1",
      startedAtMs: 1,
      item: { type: "commandExecution", id: "cmd_1", command: "npm run watch", cwd: "C:/work", processId: "proc_9", source: "agent", status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null },
    });
    await vi.waitFor(() => expect(fake.received.length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 10));
    await session.interrupt();
    expect(fake.calls("turn/interrupt")[0]).toMatchObject({ threadId: "thr_1", turnId: "turn_1" });
    expect(fake.calls("thread/backgroundTerminals/terminate")).toEqual([{ threadId: "thr_1", processId: "proc_9" }]);
  });

  it("passes its instructions again when it resumes the thread", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask", instructions: "Be brief." });
    collect(session);
    expect(fake.calls("thread/start")[0].developerInstructions).toBe("Be brief.");
    fake.crash();
    await session.send(userText("again"));
    expect(fake.calls("thread/resume")[0].developerInstructions).toBe("Be brief.");
  });

  it("surfaces command approvals and returns the decision", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until, events } = collect(session);
    await session.send(userText("run it"));

    const answer = fake.request("item/commandExecution/requestApproval", {
      kind: "command",
      threadId: "thr_1",
      turnId: "turn_1",
      itemId: "cmd_1",
      startedAtMs: 1,
      environmentId: null,
      reason: "Needs network",
      command: `"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command 'npm install'`,
      cwd: "C:/work",
    });
    const opened = await until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({
      request: { kind: "command", command: "npm install", reason: "Needs network", choices: [{ id: "allow" }, { id: "allow_session" }, { id: "deny" }, { id: "cancel" }] },
    });
    await until((e) => e.type === "session.status" && e.status === "awaiting-input");

    const requestId = (opened as { request: { id: string } }).request.id;
    await session.respond(requestId, { kind: "decision", decision: "allow_session" });
    expect(await answer).toEqual({ decision: "acceptForSession" });
    expect(events.some((e) => e.type === "request.resolved" && e.requestId === requestId)).toBe(true);
    expect(events.at(-1)).toEqual({ type: "session.status", status: "working" });
  });

  it.each([0, 1, 2])("returns the exact offered amendment at position %i", async index => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until } = collect(session);
    const amendments = [
      { applyNetworkPolicyAmendment: { network_policy_amendment: { host: "one.test", action: "deny" } } },
      { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["git", "status"] } },
      { applyNetworkPolicyAmendment: { network_policy_amendment: { host: "two.test", action: "allow" } } },
    ];
    const answer = fake.request("item/commandExecution/requestApproval", { threadId: "thr_1", command: "git status", itemId: "cmd", turnId: "turn",
      availableDecisions: [...amendments, "decline"], proposedExecpolicyAmendment: ["git"] });
    const { request } = await until(e => e.type === "request.opened") as Extract<SessionEvent, { type: "request.opened" }>;
    expect(request).toMatchObject({ kind: "command", choices: [
      { id: "amendment-0", label: expect.stringMatching(/Deny.*one\.test/) },
      { id: "amendment-1", label: expect.stringContaining("starting with git status") },
      { id: "amendment-2", label: expect.stringMatching(/Allow.*two\.test/) },
      { id: "deny", label: "Decline" },
    ] });
    expect(request).not.toHaveProperty("denialFeedback");
    await expect(session.respond(request.id, { kind: "decision", decision: "allow" })).rejects.toThrow(/not offered/);
    await expect(session.respond(request.id, { kind: "approval_choice", id: "amendment-3" })).rejects.toThrow(/not offered/);
    await session.respond(request.id, { kind: "approval_choice", id: `amendment-${index}` });
    expect(await answer).toEqual({ decision: amendments[index] });
    await session.close();
  });

  it("uses proposed amendments only in the absence of an explicit list", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until } = collect(session);
    const params = { threadId: "thr_1", itemId: "cmd", turnId: "turn", proposedExecpolicyAmendment: ["ls"], proposedNetworkPolicyAmendments: [{ host: "one.test", action: "deny" }] };
    const first = fake.request("item/commandExecution/requestApproval", params);
    const { request } = await until(e => e.type === "request.opened") as Extract<SessionEvent, { type: "request.opened" }>;
    expect(request).toMatchObject({ choices: ["allow", "allow_session", "amendment-2", "amendment-3", "deny", "cancel"].map(id => ({ id })) });
    await session.respond(request.id, { kind: "decision", decision: "cancel" });
    expect(await first).toEqual({ decision: "cancel" });

    void fake.request("item/commandExecution/requestApproval", { ...params, availableDecisions: [] });
    const next = await until(e => e.type === "request.opened" && e.request.id !== request.id) as Extract<SessionEvent, { type: "request.opened" }>;
    expect(next.request).toMatchObject({ choices: [] });
    await expect(session.respond(next.request.id, { kind: "decision", decision: "allow_session" })).rejects.toThrow(/not offered/);
    await session.close();
  });

  it("grants the scope selected on the permissions card", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { until } = collect(session);
    const permissions = { network: { enabled: true } };
    const answer = fake.request("item/permissions/requestApproval", { threadId: "thr_1", itemId: "access", turnId: "turn", permissions });
    const { request } = await until(e => e.type === "request.opened") as Extract<SessionEvent, { type: "request.opened" }>;
    await session.respond(request.id, { kind: "approval_choice", id: "allow_session" });
    expect(await answer).toMatchObject({ permissions, scope: "session" });
  });

  it("limits file choices to the generated file decisions and respects a narrower runtime list", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until } = collect(session);
    const answer = fake.request("item/fileChange/requestApproval", { threadId: "thr_1", itemId: "patch", turnId: "turn",
      availableDecisions: ["decline", { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["git"] } }, "accept"] });
    const { request } = await until(e => e.type === "request.opened") as Extract<SessionEvent, { type: "request.opened" }>;
    expect(request).toMatchObject({ kind: "file_change", choices: [{ id: "deny" }, { id: "allow" }] });
    expect(request).not.toHaveProperty("denialFeedback");
    await expect(session.respond(request.id, { kind: "decision", decision: "allow_session" })).rejects.toThrow(/not offered/);
    await session.respond(request.id, { kind: "decision", decision: "deny" });
    expect(await answer).toEqual({ decision: "decline" });
    await session.close();
  });

  it("rejects requests from unknown threads and preserves a descendant approval until its own reply", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { events, until } = collect(session);
    for (const method of ["item/commandExecution/requestApproval", "item/fileChange/requestApproval",
      "item/permissions/requestApproval", "item/tool/requestUserInput", "mcpServer/elicitation/request"]) {
      await expect(fake.request(method, { threadId: "unrelated", turnId: "child-turn" })).rejects.toMatchObject({
        message: expect.stringMatching(/unrelated thread/),
      });
    }
    expect(events.some(e => e.type === "request.opened")).toBe(false);
    const root = session.handle().nativeId;
    fake.notify("thread/started", { thread: { id: "child", parentThreadId: root } });
    const approval = fake.request("item/commandExecution/requestApproval", { threadId: "child", turnId: "child-turn",
      itemId: "command", command: "git status", availableDecisions: ["accept", "decline"] });
    const opened = await until(e => e.type === "request.opened") as Extract<SessionEvent, { type: "request.opened" }>;
    expect(opened.request).toMatchObject({ kind: "command", turnId: "child-turn" });
    fake.notify("serverRequest/resolved", { threadId: root, requestId: Number(opened.request.id) });
    await Promise.resolve();
    await session.respond(opened.request.id, { kind: "decision", decision: "allow" });
    await expect(approval).resolves.toEqual({ decision: "accept" });
  });

  it.each([false, true])("routes a review approval using the acknowledged turn (resolved before ack: %s)", async resolved => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { until } = collect(session);
    let approval!: Promise<unknown>;
    fake.on("review/start", ({ threadId }) => {
      fake.notify("turn/started", { threadId, turn: turn("stream-review") });
      approval = fake.request("item/commandExecution/requestApproval", { threadId, turnId: "stream-review",
        itemId: "command", command: "git status", availableDecisions: ["decline"] });
      if (resolved) fake.notify("serverRequest/resolved", { threadId, requestId: 1000 });
      return { turn: turn("acknowledged-review") };
    });
    await session.review!({ harness: "codex", target: { type: "uncommittedChanges" } });
    const event = await until(e => e.type === "request.opened") as Extract<SessionEvent, { type: "request.opened" }>;
    expect(event.request.turnId).toBe("acknowledged-review");
    const response = session.respond(event.request.id, { kind: "decision", decision: "deny" });
    if (resolved) {
      await until(e => e.type === "request.resolved" && e.requestId === event.request.id);
      await expect(response).rejects.toThrow(/pending/i);
    } else {
      await response;
      await expect(approval).resolves.toEqual({ decision: "decline" });
    }
  });

  it("preserves paragraph boundaries in a streamed child reasoning summary", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { events, until } = collect(session);
    const scope = { threadId: "child", turnId: "child-turn", itemId: "notes" };
    fake.notify("thread/started", { thread: { id: scope.threadId, parentThreadId: session.handle().nativeId } });
    fake.notify("item/started", { ...scope, item: { type: "reasoning", id: scope.itemId, summary: [], content: [] } });
    fake.notify("item/reasoning/summaryTextDelta", { ...scope, summaryIndex: 0, delta: "First" });
    fake.notify("item/reasoning/summaryPartAdded", { ...scope, summaryIndex: 1 });
    fake.notify("item/reasoning/summaryTextDelta", { ...scope, summaryIndex: 1, delta: "Second" });
    fake.notify("turn/completed", { threadId: scope.threadId, turn: turn(scope.turnId, "completed") });
    await until(e => e.type === "child.updated" && e.child.status === "completed");
    const view = events.reduce(applySessionEvent, emptyView(session.settings()));
    expect(view.children[0]?.items).toMatchObject([{ text: "First\n\nSecond", status: "completed" }]);
  });

  it("maps user-input questions both ways", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until } = collect(session);
    const answer = fake.request("item/tool/requestUserInput", {
      threadId: "thr_1",
      turnId: "turn_1",
      itemId: "q_1",
      isBlocking: true,
      autoResolutionMs: null,
      questions: [{ id: "db", header: "Database", question: "Which one?", isOther: true, isSecret: false, options: [{ label: "SQLite", description: "Local" }] }],
    });
    const opened = await until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({ request: { kind: "question", questions: [{ id: "db", allowOther: true, options: [{ label: "SQLite" }] }] } });
    await session.respond((opened as { request: { id: string } }).request.id, { kind: "answers", answers: { db: ["SQLite"] } });
    expect(await answer).toEqual({ answers: { db: { answers: ["SQLite"] } } });
  });

  it("preserves the secret marker on an asynchronous native question and answers its request directly", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until } = collect(session);
    await session.send(userText("start"));
    const replied = vi.fn();
    void fake.request("item/tool/requestUserInput", {
      threadId: "thr_1", turnId: "turn_1", itemId: "private-question", isBlocking: false,
      questions: [{ id: "token", question: "Which token?", header: "", isOther: true, isSecret: true, options: null }],
    }).then(replied);
    const opened = await until(e => e.type === "item.completed" && e.item.kind === "question");
    if (opened.type !== "item.completed" || opened.item.kind !== "question") throw new Error("missing question");
    expect(opened.item.questions[0]?.secret).toBe(true);
    expect(await session.answerQuestion!(opened.item, { token: ["private-value"] }, userText("private-value"))).toBe(true);
    await vi.waitFor(() => expect(replied).toHaveBeenCalledWith({ answers: { token: { answers: ["private-value"] } } }));
    expect(fake.calls("turn/steer")).toEqual([]);
    await session.close();
  });

  it.each(["answer", "late", "resolved before completion", "resolved after completion"] as const)("handles a nonblocking question (%s)", async action => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until, events } = collect(session);
    await session.send(userText("start"));
    const answer = fake.request("item/tool/requestUserInput", {
      threadId: "thr_1", turnId: "turn_1", itemId: "q", isBlocking: false,
      questions: [{ id: "db", header: "Database", question: "Which one?", isOther: true, isSecret: false, options: null }],
    });
    const opened = await until(e => e.type === "item.completed" && e.item.kind === "question");
    if (opened.type !== "item.completed" || opened.item.kind !== "question") throw new Error("missing question");
    const item = opened.item;
    expect(events.some(e => e.type === "request.opened" || (e.type === "session.status" && e.status === "awaiting-input"))).toBe(false);
    const submit = () => session.answerQuestion!(item, { db: ["SQLite"] }, userText("Which one?\nSQLite"));
    if (action === "answer") {
      expect(await submit()).toBe(true);
      expect(await answer).toEqual({ answers: { db: { answers: ["SQLite"] } } });
    } else {
      const received = vi.fn();
      void answer.then(received);
      const clear = () => fake.notify("serverRequest/resolved", { threadId: "thr_1", requestId: Number(item.requestId) });
      if (action === "resolved before completion") {
        clear();
        await Promise.resolve();
        expect(await submit()).toBe(false);
      }
      fake.notify("turn/completed", { threadId: "thr_1", turn: turn("turn_1", "completed") });
      await until(e => e.type === "turn.completed");
      if (action === "resolved after completion") {
        clear();
        await Promise.resolve();
      }
      expect(await submit()).toBe(false);
      if (action === "late") expect(await answer).toEqual({ answers: {} });
      else expect(received).not.toHaveBeenCalled();
      expect(events.some(e => e.type === "item.updated" && e.item.kind === "question" && e.item.delivery === "closed")).toBe(false);
      expect(fake.calls("turn/steer")).toHaveLength(0);
    }
    await session.close();
  });

  it("maps async message questions even after completion and targets only their own turn", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until } = collect(session);
    await session.send(userText("start"));
    const message = { type: "agentMessage", id: "msg", text: "Choose a database", delivery: "async", questions: [{ title: "Which one?", options: ["SQLite"] }] };
    const notify = (id: string) => fake.notify("item/completed", { threadId: "thr_1", turnId: "turn_1", item: { ...message, id } });
    notify("msg");
    const event = await until(e => e.type === "item.completed" && e.item.kind === "question");
    if (event.type !== "item.completed" || event.item.kind !== "question") throw new Error("missing question");
    expect(event.item.questions).toMatchObject([{ id: "0", question: "Which one?", options: [{ label: "SQLite" }] }]);
    fake.on("turn/steer", () => { throw new Error("Connection busy"); });
    await expect(session.answerQuestion!(event.item, { "0": ["SQLite"] }, userText("SQLite"))).rejects.toThrow("Connection busy");
    fake.on("turn/steer", () => ({}));
    expect(await session.answerQuestion!(event.item, { "0": ["SQLite"] }, userText("Which one?\nSQLite"))).toBe(true);
    expect(fake.calls("turn/steer").map(call => call.expectedTurnId)).toEqual(["turn_1", "turn_1"]);
    fake.notify("turn/completed", { threadId: "thr_1", turn: turn("turn_1", "completed") });
    await until(e => e.type === "turn.completed");
    notify("late");
    const late = await until(e => e.type === "item.completed" && e.item.kind === "question" && e.item.id !== event.item.id);
    if (late.type !== "item.completed" || late.item.kind !== "question") throw new Error("missing late question");
    await session.send(userText("unrelated"));
    expect(await session.answerQuestion!(late.item, { "0": ["SQLite"] }, userText("SQLite"))).toBe(false);
    expect(fake.calls("turn/steer")).toHaveLength(2);
    await session.close();
  });

  it.each([true, false])("classifies a question steer after a concurrent completion by its native error (%s stale)", async stale => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { until } = collect(session);
    await session.send(userText("Start"));
    fake.notify("item/completed", { threadId: "thr_1", turnId: "turn_1", item: {
      type: "agentMessage", id: "msg", text: "Choose a database", delivery: "async", questions: [{ title: "Which one?", options: ["SQLite"] }],
    } });
    const event = await until(e => e.type === "item.completed" && e.item.kind === "question");
    if (event.type !== "item.completed" || event.item.kind !== "question") throw new Error("Missing question");
    fake.on("turn/steer", () => {
      fake.notify("turn/completed", { threadId: "thr_1", turn: turn("turn_1", "completed") });
      throw Object.assign(new Error(stale ? "expected active turn id turn_1 but found turn_2" : "no active turn to steer during an internal failure"),
        { code: -32600 });
    });
    const sending = session.answerQuestion!(event.item, { "0": ["SQLite"] }, userText("SQLite"));
    if (stale) await expect(sending).resolves.toBe(false);
    else await expect(sending).rejects.toThrow("internal failure");
    expect(fake.calls("turn/steer")).toMatchObject([{ expectedTurnId: "turn_1", clientUserMessageId: expect.any(String) }]);
    expect(fake.calls("turn/start")).toHaveLength(1);
  });

  it("drops a request the server resolved on its own", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "auto" });
    const { until } = collect(session);
    void fake.request("item/fileChange/requestApproval", { threadId: "thr_1", turnId: "turn_1", itemId: "fc", startedAtMs: 1 });
    const opened = await until((e) => e.type === "request.opened");
    const id = (opened as { request: { id: string } }).request.id;
    fake.notify("serverRequest/resolved", { threadId: "thr_1", requestId: Number(id) });
    await until((e) => e.type === "request.resolved" && e.requestId === id);
    await expect(session.respond(id, { kind: "decision", decision: "allow" })).rejects.toThrow(/No pending request/);
  });

  it("confirms permissions before applying plan and effort on the next turn", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    collect(session);
    await session.updateSettings({ mode: "full-access", planMode: true, effort: "high" });
    await session.send(userText("plan it"));
    const first = fake.calls("turn/start")[0];
    expect(fake.calls("thread/settings/update")[0]).toMatchObject({ approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
    expect(first).toMatchObject({
      effort: "high",
      collaborationMode: { mode: "plan", settings: { model: "gpt-test", reasoning_effort: "high" } },
    });
    expect(first.model).toBeUndefined();

    fake.notify("turn/completed", { threadId: "thr_1", turn: turn("turn_1", "completed") });
    await vi.waitFor(() => expect(session.settings().planMode).toBe(true));
    await session.send(userText("again"));
    const second = fake.calls("turn/start")[1];
    expect(second.approvalPolicy).toBeUndefined();
    expect(second.collaborationMode).toBeUndefined();
  });

  it("recovers from an app-server crash by resuming the thread", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until } = collect(session);
    await session.send(userText("work"));
    fake.notify("turn/started", { threadId: "thr_1", turn: turn("turn_1") });
    await until((e) => e.type === "turn.started");

    fake.crash();
    const failed = await until((e) => e.type === "turn.completed");
    expect(failed).toMatchObject({ outcome: "failed" });
    await until((e) => e.type === "session.status" && e.status === "error");

    await session.send(userText("continue"));
    expect(fake.connections).toBe(2);
    expect(fake.calls("thread/resume")[0]).toMatchObject({ threadId: "thr_1", excludeTurns: true });
    expect(fake.calls("turn/start").at(-1).input[0].text).toBe("continue");
  });

  it("releases the forked thread and returns its native id and reported cwd", async () => {
    const { fake, harness } = setup();
    fake.on("thread/fork", () => ({ ...threadStartResponse("thr_fork"), cwd: "C:/fork" }));
    fake.on("thread/unsubscribe", () => ({ status: "unsubscribed" }));
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    collect(session);
    const forked = await session.fork!();
    expect(fake.calls("thread/fork")[0]).toMatchObject({ threadId: "thr_1" });
    expect(forked).toEqual({ harness: "codex", nativeId: "thr_fork", cwd: "C:/fork" });
    expect(fake.calls("thread/unsubscribe")).toEqual([{ threadId: "thr_fork" }]);
    expect(fake.calls("thread/resume")).toHaveLength(0);
  });

  it("rewinds with thread/revert and tells clients to refetch", async () => {
    const { fake, harness } = setup();
    fake.on("thread/revert", () => ({ thread: { id: "thr_1" }, turnsBackwardsCursor: null, itemsBackwardsCursor: null }));
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until } = collect(session);
    await session.rewind!("turn_3");
    expect(fake.calls("thread/revert")[0]).toEqual({ threadId: "thr_1", beforeTurnId: "turn_3" });
    await until((e) => e.type === "history.reset");
  });

  it.each(["rewind", "fork", "edit"])("keeps source descendants for a fork or edit and stops discarded descendants on rewind (%s)", async action => {
    const { fake, harness } = setup();
    fake.on("thread/revert", () => ({})).on("turn/interrupt", () => {
      if (action !== "rewind") throw new Error("Native stop failed");
      return {};
    });
    fake.on("thread/fork", () => ({ thread: { ...thread("fork"), historyMode: "paginated" }, cwd: "C:/work" }))
      .on("thread/read", ({ threadId }) => ({ thread: { ...thread(threadId), historyMode: "paginated" } }))
      .on("thread/turns/list", ({ threadId }) => ({
        data: (threadId === "fork" ? ["keep"] : ["keep", "drop"]).map(id => turn(id, "completed", { itemsView: "notLoaded" })),
        nextCursor: null,
      }))
      .on("thread/unsubscribe", () => ({}));
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { events, until } = collect(session);
    const root = session.handle().nativeId;
    const spawn = (parent: string, id: string) => {
      fake.notify("thread/started", { thread: { id, parentThreadId: parent } });
      fake.notify("turn/started", { threadId: id, turn: turn(id + "-turn") });
    };
    for (const id of ["keep", "drop"]) {
      fake.notify("turn/started", { threadId: root, turn: turn(id) });
      spawn(root, id + "-child");
      fake.notify("turn/completed", { threadId: root, turn: turn(id, "completed") });
    }
    spawn("drop-child", "nested");
    await until(e => e.type === "child.updated" && e.child.stopId === "nested-turn");
    if (action === "rewind") await session.rewind!("drop");
    else {
      const fork = await session.fork!(action === "fork" ? { position: "after", turnId: "keep" } : { position: "before", turnId: "drop" });
      expect(fork.nativeId).toBe("fork");
    }
    expect(fake.calls("turn/interrupt")).toEqual(action === "rewind" ? [
      { threadId: "drop-child", turnId: "drop-child-turn" }, { threadId: "nested", turnId: "nested-turn" },
    ] : []);
    for (const id of ["drop-child", "nested", "keep-child"]) {
      fake.notify("thread/started", { thread: { id, parentThreadId: root } });
      fake.notify("item/completed", { threadId: id, turnId: id + "-turn", item: { type: "agentMessage", id: "late", text: "late" } });
    }
    await until(e => e.type === "child.item" && e.childId === "keep-child");
    const children = events.filter(e => e.type === "child.item").map(e => e.childId).sort();
    expect(children).toEqual(action === "rewind" ? ["keep-child"] : ["drop-child", "keep-child", "nested"]);
  });

  it("finds the active turn of a discarded child by paging before any turn notification", async () => {
    const { fake, harness } = setup();
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    const active = turn("native-active", "inProgress", { itemsView: "notLoaded" });
    let firstRead = true;
    fake.on("thread/read", async ({ threadId, includeTurns }) => {
      if (firstRead) {
        firstRead = false;
        await delayed; // Keep the live child's first history read in flight.
      }
      return { thread: { ...thread(threadId), historyMode: "paginated",
        status: { type: "active", activeFlags: [] }, turns: includeTurns ? [active] : [] } };
    });
    fake.on("thread/turns/list", ({ cursor }) => ({ data: cursor ? [active] : [turn("old", "completed", { itemsView: "notLoaded" })],
      nextCursor: cursor ? null : "active" }));
    fake.on("thread/items/list", () => ({ data: [], nextCursor: null }));
    fake.on("thread/revert", () => ({})).on("turn/interrupt", () => ({}));
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(async () => { release(); await session.close(); });
    const { until } = collect(session);
    const root = session.handle().nativeId;
    fake.notify("turn/started", { threadId: root, turn: turn("discard") });
    fake.notify("thread/started", { thread: { id: "child", parentThreadId: root } });
    fake.notify("turn/completed", { threadId: root, turn: turn("discard", "completed") });
    const child = await until(e => e.type === "child.updated");
    expect(child).toMatchObject({ child: { id: "child", status: "in_progress" } });
    if (child.type === "child.updated") expect(child.child.stopId).toBeUndefined();
    await until(e => e.type === "turn.completed");
    await session.rewind!("discard");
    expect(fake.calls("turn/interrupt")).toEqual([{ threadId: "child", turnId: "native-active" }]);
    expect(fake.calls("thread/read").every(call => call.includeTurns === false)).toBe(true);
    expect(fake.calls("thread/turns/list").map(p => p.cursor)).toEqual([null, "active"]);
    expect(fake.calls("thread/items/list")).toEqual([]);
  });

  it("keeps a stopped child visible and accepts its late output when rewind fails", async () => {
    const { fake, harness } = setup();
    fake.on("turn/interrupt", () => ({}));
    fake.on("thread/revert", () => { throw new Error("Revert failed"); });
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { events, until } = collect(session);
    const root = session.handle().nativeId;
    const child = { threadId: "child", turnId: "child-turn" };
    fake.notify("turn/started", { threadId: root, turn: turn("parent") });
    fake.notify("thread/started", { thread: { id: child.threadId, parentThreadId: root } });
    fake.notify("turn/started", { ...child, turn: turn(child.turnId) });
    fake.notify("turn/completed", { threadId: root, turn: turn("parent", "completed") });
    await until(e => e.type === "turn.completed");
    await expect(session.rewind!("parent")).rejects.toThrow("Revert failed");
    expect(fake.calls("turn/interrupt")).toEqual([child]);
    fake.notify("item/completed", { ...child, item: { type: "agentMessage", id: "late", text: "Already generated" } });
    await until(e => e.type === "child.item" && e.childId === child.threadId);
    const view = events.reduce(applySessionEvent, emptyView(session.settings()));
    expect(view.children).toMatchObject([{ id: child.threadId, status: "interrupted", items: [{ text: "Already generated" }] }]);
    expect(events.some(e => e.type === "history.reset")).toBe(false);
  });

  it.each([
    ["Fork from here", { position: "after", turnId: "two" }, { lastTurnId: "two" }],
    ["Edit", { position: "before", turnId: "three" }, { beforeTurnId: "three" }],
  ] as const)("uses the native fork boundary for %s", async (_action, point, boundary) => {
    const { fake, harness } = setup();
    const source = ["one", "two", "three", "four"];
    const native = new Map([["thr_1", source]]);
    const log = vi.spyOn(ctx, "log");
    onTestFinished(() => log.mockRestore());
    fake.on("thread/read", ({ threadId }) => ({ thread: { ...thread(threadId), historyMode: "paginated" } }));
    fake.on("thread/fork", ({ excludeTurns, lastTurnId, beforeTurnId }) => {
      const end = lastTurnId ? source.indexOf(lastTurnId) + 1 : source.indexOf(beforeTurnId);
      const kept = source.slice(0, end);
      const id = "forked";
      native.set(id, kept);
      if (!excludeTurns) fake.notify("deprecationNotice", { summary: "Full-history hydration is deprecated" });
      return { thread: { ...thread(id), historyMode: "paginated", turns: excludeTurns ? [] : kept.map(id => turn(id, "completed")) }, cwd: "C:/work" };
    });
    fake.on("thread/unsubscribe", () => ({}));
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const { events } = collect(session);
    const fork = await session.fork!(point);
    expect(native.get(fork.nativeId)).toEqual(["one", "two"]);
    expect(fake.calls("thread/fork")[0]).toMatchObject({ threadId: "thr_1", cwd: "C:/work", excludeTurns: true, ...boundary });
    expect(fake.calls("thread/read").filter(p => p.includeTurns)).toEqual([]);
    expect(log.mock.calls.join("\n")).not.toContain("deprecated");
    expect(events.some(e => e.type === "item.completed" && e.item.kind === "notice")).toBe(false);

    expect(native.get("thr_1")).toEqual(source);
    fake.on("thread/fork", () => ({ thread: thread("thr_1"), cwd: "C:/work" }));
    await expect(session.fork!(point)).rejects.toThrow(/new fork/);
    fake.on("thread/fork", () => ({ thread: { ...thread("unrelated"), forkedFromId: "another-source" }, cwd: "C:/work" }));
    await expect(session.fork!(point)).rejects.toThrow(/new fork/);
    expect(fake.calls("thread/delete")).toEqual([]);
    expect(fake.calls("thread/unsubscribe")).toEqual([{ threadId: "forked" }]);
  });
});

describe("CodexHarness catalog", () => {
  it("lists visible models with efforts, plus skills and built-in commands", async () => {
    const { fake, harness } = setup();
    fake.on("model/list", () => ({
      nextCursor: null,
      data: [
          { model: "gpt-a", displayName: "GPT A", description: "Fast", hidden: false, isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "xhigh", description: "Most" }], defaultReasoningEffort: "xhigh", inputModalities: ["text", "image"],
            serviceTiers: [{ id: "priority", name: "Fast", description: "2x speed, increased usage" }], defaultServiceTier: null },
        { model: "gpt-hidden", displayName: "Hidden", description: "", hidden: true, isDefault: false, supportedReasoningEfforts: [], defaultReasoningEffort: "low", inputModalities: ["text"] },
      ],
    }));
    const path = "C:/work/.agents/skills/deploy/SKILL.md";
    fake.on("skills/list", () => ({ data: [{ cwd: "C:/work", errors: [], skills: [
      { name: "deploy", path, description: "Long", shortDescription: "Ship it", enabled: true },
      { name: "off", path, description: "", enabled: false },
    ] }] }));
    const catalog = await harness.catalog("C:/work");
    expect(catalog.models).toEqual([
      { id: "gpt-a", label: "GPT A", description: "Fast", acceptsImages: true, isDefault: true, older: false, efforts: [{ id: "xhigh", label: "Extra high", description: "Most" }], defaultEffort: "xhigh",
        effortInfo: { override: null, effective: "xhigh", inherited: { value: "xhigh", source: "model" }, recommended: "xhigh" },
        serviceTiers: [{ id: "priority", name: "Fast", description: "2x speed, increased usage" }], defaultServiceTier: null },
    ]);
    expect(catalog.commands.map((c) => c.name)).toEqual(["compact", "goal", "deploy"]);
    expect(catalog.commands.find(command => command.name === "deploy")).toMatchObject({ kind: "skill", path });
    expect(catalog.modes.map((m) => m.id)).toEqual(["read-only", "ask", "auto", "full-access"]);
    await harness.dispose();
  });
});

describe("mapping", () => {
  it.each(["/bin/bash", "/bin/zsh"])("preserves the inner command and language of %s -lc", shell => {
    const row = mapItem({ type: "commandExecution", command: shell + " -lc 'git status'", cwd: "/work",
      commandActions: [] } as unknown as Parameters<typeof mapItem>[0], "turn", "completed");
    expect(row).toMatchObject({ command: { text: "git status", language: "shellscript" }, displayParameters: { cwd: "/work" } });
  });

  it("unwraps shell invocations", () => {
    const recorded = String.raw`/bin/bash -lc "node -e \"console.log('interrupt fixture tool started'); setTimeout(() => {}, 30000)\""`;
    expect(commandDisplay(recorded).text).toBe(`node -e "console.log('interrupt fixture tool started'); setTimeout(() => {}, 30000)"`);
    expect(commandDisplay(`"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command 'git status'`).text).toBe("git status");
    expect(commandDisplay(`powershell.exe -Command "Get-ChildItem"`).text).toBe("Get-ChildItem");
    expect(commandDisplay(`bash -c 'ls -la'`).text).toBe("ls -la");
    expect(commandDisplay("rg foo").text).toBe("rg foo");
  });

  it("labels rate-limit windows", () => {
    const w = mapRateLimits({
      limitId: null,
      limitName: null,
      normalModelSlug: null,
      primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1_700_000_000 },
      secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: null },
      credits: null,
      individualLimit: null,
      spendControlReached: null,
      planType: null,
      rateLimitReachedType: null,
    });
    expect(w).toEqual([
      { label: "5-hour", usedPercent: 12, resetsAt: 1_700_000_000_000 },
      { label: "Weekly", usedPercent: 40, resetsAt: null },
    ]);
  });
});
