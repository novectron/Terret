import { interrupt } from "../src/session-input.ts";
import { openSnapshot } from "../src/session-routes.ts";
import * as sessionOpsGoals from "../src/session-goals.ts";
import * as sessionOpsCreation from "../src/session-create.ts";
import * as sessionOpsProjects from "../src/projects.ts";
import * as sessionOpsTranscript from "../src/session-transcript.ts";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ThreadGoal } from "@terret/protocol";
import { createBackup, mainFile, restoreBackup } from "@terret/store/backups";
import { thread, threadStartResponse, turn, userMessage } from "../../../packages/harness-codex/test/fake-codex.ts";
import { folder, setup, text } from "./fabric-fixture.ts";

it("retries thread start, verifies an uncertain goal write, and reconciles a first send after restart", async () => {
  const cwd = folder(), db = join(cwd, "drafts.sqlite");
  const first = setup(cwd, db);
  const id = crypto.randomUUID();
  const content = { text: "first prompt", attachments: [], mentions: {} };
  const request = { target: { projectId: first.project.id, harness: "codex" as const }, goal: { id, objective: "Finish" },
    input: text(content.text), content };
  first.rpc.on("thread/start", () => { throw new Error("start failed"); });
  await expect(sessionOpsGoals.startWithGoal(first.sessions, request)).rejects.toThrow("start failed");
  expect(first.sessions.listSessions()).toHaveLength(1);
  expect(first.rpc.calls("turn/start")).toHaveLength(0);
  await first.close();

  const second = setup(cwd, db);
  const goal: ThreadGoal = { threadId: "thr_1", objective: "Finish", status: "paused", tokenBudget: null,
    tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 };
  let written = false;
  second.rpc.on("thread/goal/get", () => ({ goal: written ? goal : null }));
  second.rpc.on("thread/goal/set", () => { written = true; throw Object.assign(new Error("write reply lost"), { code: -32000 }); });
  await expect(sessionOpsGoals.startWithGoal(second.sessions, request)).rejects.toThrow("write reply lost");
  expect(second.rpc.calls("turn/start")).toHaveLength(0);
  second.rpc.on("turn/start", () => { throw new Error("send reply lost"); });
  await expect(sessionOpsGoals.startWithGoal(second.sessions, request)).rejects.toThrow("send reply lost");
  expect(second.rpc.calls("thread/goal/set")).toHaveLength(1);
  expect(second.rpc.calls("turn/start")).toMatchObject([{ clientUserMessageId: id }]);
  await second.close();

  const third = setup(cwd, db);
  third.rpc.on("thread/goal/get", () => ({ goal }));
  third.rpc.on("thread/goal/set", () => {
    goal.status = "active";
    throw Object.assign(new Error("activation reply lost"), { code: -32000 });
  });
  third.rpc.on("thread/read", () => ({ thread: { ...thread("thr_1", cwd), historyMode: "legacy",
    turns: [turn("sent", "completed", { items: [userMessage({ clientUserMessageId: id, input: [] })] })] } }));
  const edited = { ...request, input: text("edited"), content: { ...content, text: "edited" } };
  const [a, b] = await Promise.all([sessionOpsGoals.startWithGoal(third.sessions, edited), sessionOpsGoals.startWithGoal(third.sessions, edited)]);
  expect(a).toEqual(b);
  expect(a.content.text).toBe("first prompt");
  expect(third.rpc.calls("thread/resume")).toHaveLength(1);
  expect(third.rpc.calls("thread/goal/set")).toEqual([{ threadId: "thr_1", status: "active", origin: "user" }]);
  expect(third.rpc.calls("turn/start")).toHaveLength(0);
  await third.close();

  const fourth = setup(cwd, db);
  expect((await sessionOpsGoals.startWithGoal(fourth.sessions, edited)).session.id).toBe(a.session.id);
  expect(fourth.rpc.calls("thread/resume")).toHaveLength(0);
});

it("sets a goal before sending from an existing empty Codex session", async () => {
  const f = setup();
  acceptGoal(f);
  const session = await sessionOpsCreation.create(f.sessions, f.project.id, "codex", {});
  const request = { target: { sessionId: session.id }, goal: { id: crypto.randomUUID(), objective: "Finish", tokenBudget: 8888 },
    input: text("go"), content: { text: "go", attachments: [], mentions: {} } };
  const receipt = await sessionOpsGoals.startWithGoal(f.sessions, request);
  expect(receipt.session.id).toBe(session.id);
  expect(f.rpc.received.filter(r => ["thread/start", "thread/goal/set", "turn/start"].includes(r.method!)).map(r => r.method))
    .toEqual(["thread/start", "thread/goal/set", "turn/start", "thread/goal/set"]);
  expect(f.rpc.calls("thread/goal/set")).toMatchObject([
    { objective: "Finish", tokenBudget: 8888, status: "paused" }, { status: "active" },
  ]);
  expect(f.rpc.calls("thread/goal/set")[1]).not.toHaveProperty("tokenBudget");
});

it("writes the goal on the replacement when Codex discards an empty thread", async () => {
  const cwd = folder(), db = join(cwd, "drafts.sqlite");
  const f = setup(cwd, db);
  const request = { target: { projectId: f.project.id, harness: "codex" as const }, goal: { id: crypto.randomUUID(), objective: "Ship" },
    input: text("go"), content: { text: "go", attachments: [], mentions: {} } };
  acceptGoal(f);
  f.rpc.on("turn/start", () => { throw new Error("turn failed"); });
  await expect(sessionOpsGoals.startWithGoal(f.sessions, request)).rejects.toThrow("turn failed");
  await f.close();
  const reopened = setup(cwd, db);
  reopened.rpc.on("thread/resume", () => { throw Object.assign(new Error("no rollout found for thread id thr_1"), { code: -32600 }); });
  reopened.rpc.on("thread/start", () => threadStartResponse("replacement", cwd));
  acceptGoal(reopened);
  await sessionOpsGoals.startWithGoal(reopened.sessions, request);
  expect(reopened.rpc.calls("thread/goal/set")).toMatchObject([
    { threadId: "replacement", status: "paused" }, { threadId: "replacement", status: "active" },
  ]);
  expect(reopened.rpc.calls("turn/start")).toMatchObject([{ threadId: "replacement", clientUserMessageId: request.goal.id }]);
});

function acceptGoal(f: ReturnType<typeof setup>, existing: ThreadGoal | null = null) {
  let goal = existing;
  f.rpc.on("thread/goal/get", () => ({ goal }));
  f.rpc.on("thread/goal/set", ({ threadId, objective, status, tokenBudget }) => {
    goal = { threadId: String(threadId), objective: String(objective ?? goal?.objective), status: status as ThreadGoal["status"],
      tokenBudget: tokenBudget === undefined ? goal?.tokenBudget ?? null : tokenBudget as number | null,
      tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 };
    return { goal };
  });
}

it("uses the current prompt when retrying a failed thread start in the same project", async () => {
  const f = setup();
  const target = { projectId: f.project.id, harness: "codex" as const };
  const goal = { id: crypto.randomUUID(), objective: "Finish" };
  const request = (value: string) => ({ target, goal, input: text(value), content: { text: value, attachments: [], mentions: {} } });
  f.rpc.on("thread/start", () => { throw new Error("start failed"); });
  await expect(sessionOpsGoals.startWithGoal(f.sessions, request("original"))).rejects.toThrow("start failed");
  f.rpc.on("thread/start", () => threadStartResponse("started", f.project.path));
  acceptGoal(f);
  f.rpc.on("thread/read", () => ({ thread: { ...thread("started", f.project.path), historyMode: "paginated" } }));
  f.rpc.on("thread/turns/list", () => { throw Object.assign(new Error("history unavailable"), { code: -32600 }); });
  await expect(sessionOpsGoals.startWithGoal(f.sessions, request("replacement"))).rejects.toThrow("history unavailable");
  expect(f.rpc.calls("turn/start")).toHaveLength(0);
  f.rpc.on("thread/turns/list", () => {
    throw Object.assign(new Error("thread started is not materialized yet; thread/turns/list is unavailable before first user message"), { code: -32600 });
  });
  const result = await sessionOpsGoals.startWithGoal(f.sessions, request("replacement"));
  expect(f.rpc.calls("turn/start")).toMatchObject([{ clientUserMessageId: goal.id, input: [{ text: "replacement" }] }]);
  expect(result.content.text).toBe("replacement");
  expect(result.session.title).toBe("replacement");
});

it("reconciles native history when the restored receipt predates the send marker", async () => {
  const cwd = folder(), db = join(cwd, mainFile);
  const first = setup(cwd, db);
  acceptGoal(first);
  const session = await sessionOpsCreation.create(first.sessions, first.project.id, "codex", {});
  const request = { target: { sessionId: session.id }, goal: { id: crypto.randomUUID(), objective: "Finish" },
    input: text("original"), content: { text: "original", attachments: [], mentions: {} } };
  first.rpc.on("thread/goal/set", () => { throw Object.assign(new Error("write failed"), { code: -32000 }); });
  await expect(sessionOpsGoals.startWithGoal(first.sessions, request)).rejects.toThrow("write failed");
  await first.close();
  const backup = await createBackup(cwd);
  const sent = setup(cwd, db);
  acceptGoal(sent);
  await sessionOpsGoals.startWithGoal(sent.sessions, request);
  expect(sent.rpc.calls("turn/start")).toMatchObject([{ clientUserMessageId: request.goal.id }]);
  await sent.close();
  await restoreBackup(cwd, backup);
  const restored = setup(cwd, db);
  acceptGoal(restored, { threadId: "thr_1", objective: "Finish", status: "active", tokenBudget: null,
    tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 });
  restored.rpc.on("thread/read", () => ({ thread: { ...thread("thr_1", cwd), historyMode: "legacy",
    turns: [turn("delivered", "completed", { items: [userMessage({ clientUserMessageId: request.goal.id, input: [] })] })] } }));
  const result = await sessionOpsGoals.startWithGoal(restored.sessions, { ...request, input: text("later"), content: { ...request.content, text: "later" } });
  expect(restored.rpc.calls("turn/start")).toEqual([]);
  expect(restored.rpc.calls("thread/goal/set")).toEqual([]);
  expect(result.content.text).toBe("original");
});

it("sends the edited first prompt to the newly selected project after thread startup failed", async () => {
  const f = setup(), other = sessionOpsProjects.addProject(f.sessions, folder());
  const goal = { id: crypto.randomUUID(), objective: "Finish" };
  const request = (projectId: string, value: string) => ({ target: { projectId, harness: "codex" as const },
    goal, input: text(value), content: { text: value, attachments: [], mentions: {} } });
  f.rpc.on("thread/start", () => { throw new Error("start failed"); });
  await expect(sessionOpsGoals.startWithGoal(f.sessions, request(f.project.id, "original"))).rejects.toThrow("start failed");
  f.rpc.on("thread/start", ({ cwd }) => threadStartResponse("started", String(cwd)));
  acceptGoal(f);
  const result = await sessionOpsGoals.startWithGoal(f.sessions, request(other.id, "edited"));
  expect(result.session.cwd).toBe(other.path);
  expect(f.rpc.calls("turn/start")).toMatchObject([{ input: [{ text: "edited" }] }]);
});

it("records acceptance and keeps the goal paused when Stop arrives before the first send replies", async () => {
  const f = setup();
  acceptGoal(f);
  const { id: sessionId } = await sessionOpsCreation.create(f.sessions, f.project.id, "codex", {});
  const goal = { id: crypto.randomUUID(), objective: "Ship" };
  const request = { target: { sessionId }, goal, input: text("go"), content: { text: "go", attachments: [], mentions: {} } };
  let reply!: (value: unknown) => void;
  f.rpc.on("turn/start", () => new Promise(resolve => { reply = resolve; }));
  const send = sessionOpsGoals.startWithGoal(f.sessions, request);
  await vi.waitFor(() => expect(reply).toBeTypeOf("function"));
  await interrupt(f.sessions, sessionId);
  reply({ turn: turn("accepted") });
  await send;
  expect(f.repos.drafts.goalSetup(goal.id)).toMatchObject({ sent: true, activation: "stopped" });
  expect(f.rpc.calls("thread/goal/set")).toMatchObject([{ status: "paused" }]);
  await sessionOpsGoals.startWithGoal(f.sessions, request);
  expect(f.rpc.calls("turn/start")).toHaveLength(1);
});

it("reconciles a Stop whose pause failed after the activation replied", async () => {
  const f = setup();
  const goal = { id: crypto.randomUUID(), objective: "Ship" };
  let current: ThreadGoal | null = null;
  let activated!: () => void;
  let failPause = true;
  f.rpc.on("thread/goal/get", () => ({ goal: current }));
  f.rpc.on("turn/interrupt", () => ({}));
  f.rpc.on("thread/goal/set", ({ status }) => {
    const next: ThreadGoal = { threadId: "thr_1", objective: "Ship", status, tokenBudget: null,
      tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 };
    if (status === "active") return new Promise(resolve => {
      activated = () => { current = next; resolve({ goal: current }); };
    });
    if (current?.status === "active" && failPause) throw new Error("pause reply failed");
    current = next;
    return { goal: current };
  });
  const { id: sessionId } = await sessionOpsCreation.create(f.sessions, f.project.id, "codex", {});
  const request = { target: { sessionId }, goal, input: text("go"), content: { text: "go", attachments: [], mentions: {} } };
  const send = expect(sessionOpsGoals.startWithGoal(f.sessions, request)).rejects.toThrow("pause reply failed");
  await vi.waitFor(() => expect(activated).toBeTypeOf("function"));
  expect(f.repos.drafts.goalSetup(goal.id)).toMatchObject({ sent: true, activation: "activating" });
  await interrupt(f.sessions, sessionId);
  activated();
  await send;
  expect(f.repos.drafts.goalSetup(goal.id)).toMatchObject({ sent: true, activation: "stop-pending" });
  failPause = false;
  await vi.waitFor(() => expect(current).toMatchObject({ status: "paused" }), { timeout: 3000 });
  expect(f.rpc.calls("thread/goal/set").map(patch => patch.status)).toEqual(["paused", "active", "paused", "paused"]);
  expect(f.repos.drafts.goalSetup(goal.id)).toMatchObject({ sent: true, activation: "stopped" });
  expect(f.rpc.calls("turn/start")).toHaveLength(1);
});

it("pauses after a lost activation reply when goal reads are failing", async () => {
  const f = setup();
  const goal = { id: crypto.randomUUID(), objective: "Ship" };
  const paused: ThreadGoal = { threadId: "thr_1", objective: "Ship", status: "paused", tokenBudget: null,
    tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 };
  let current: ThreadGoal | null = null;
  let loseActivation: () => void;
  let readFails = false;
  f.rpc.on("thread/goal/get", () => {
    if (readFails) throw new Error("read failed after lost activation reply");
    return { goal: current };
  });
  f.rpc.on("turn/interrupt", () => ({}));
  f.rpc.on("thread/goal/set", ({ status }) => {
    if (status === "active") return new Promise((_resolve, reject) => {
      loseActivation = () => {
        current = { ...paused, status: "active" };
        readFails = true;
        reject(new Error("activation reply lost"));
      };
    });
    current = paused;
    return { goal: current };
  });
  const { id: sessionId } = await sessionOpsCreation.create(f.sessions, f.project.id, "codex", {});
  const request = { target: { sessionId }, goal, input: text("go"), content: { text: "go", attachments: [], mentions: {} } };
  const send = sessionOpsGoals.startWithGoal(f.sessions, request);
  await vi.waitFor(() => expect(loseActivation).toBeTypeOf("function"));
  await interrupt(f.sessions, sessionId);
  const reads = f.rpc.calls("thread/goal/get").length;
  loseActivation!();
  await send;
  expect(f.repos.drafts.goalSetup(goal.id)?.activation).toBe("stopped");
  expect(current).toMatchObject({ status: "paused" });
  expect(f.rpc.calls("thread/goal/set").map(patch => patch.status)).toEqual(["paused", "active", "paused"]);
  expect(f.rpc.calls("thread/goal/get")).toHaveLength(reads);
});

it.each(["available", "unsupported"])("retries a pending goal pause after restart when reads are %s", async reads => {
  const cwd = folder(), db = join(cwd, "goals.sqlite"), f = setup(cwd, db);
  const { id: sessionId } = await sessionOpsCreation.create(f.sessions, f.project.id, "codex", {});
  const id = crypto.randomUUID(), content = { text: "go", attachments: [], mentions: {} };
  f.repos.drafts.recordGoalSetup(id, sessionId, "Ship", text("go"), content, [], 100);
  f.repos.drafts.goalWritten(id, "thr_1");
  f.repos.drafts.finishGoalSend(id);
  f.repos.drafts.beginGoalActivation(id);
  f.repos.drafts.stopGoalSetup(sessionId);
  await f.close();
  const reopened = setup(cwd, db);
  acceptGoal(reopened, { threadId: "thr_1", objective: "Ship", status: "active", tokenBudget: 200,
    tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 });
  if (reads === "unsupported") reopened.rpc.on("thread/goal/get", () => {
    throw Object.assign(new Error("method not found"), { code: -32601 });
  });
  sessionOpsGoals.recoverGoalStops(reopened.sessions);
  await vi.waitFor(() => expect(reopened.repos.drafts.goalSetup(id)?.activation).toBe("stopped"), { timeout: 3000 });
  expect(reopened.rpc.calls("thread/goal/set")).toEqual([{ threadId: "thr_1", status: "paused", origin: "user" }]);
  expect(reopened.rpc.calls("turn/start")).toEqual([]);
});

it("waits for the native pause acknowledgment even if a stale read reports paused", async () => {
  const f = setup();
  const active: ThreadGoal = { threadId: "thr_1", objective: "Ship", status: "active", tokenBudget: null,
    tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 };
  const paused: ThreadGoal = { ...active, status: "paused" };
  f.rpc.on("thread/goal/get", () => ({ goal: active }));
  const { id: sessionId } = await sessionOpsCreation.create(f.sessions, f.project.id, "codex", {});
  const id = crypto.randomUUID(), content = { text: "go", attachments: [], mentions: {} };
  f.repos.drafts.recordGoalSetup(id, sessionId, "Ship", text("go"), content, []);
  f.repos.drafts.goalWritten(id, active.threadId);
  f.repos.drafts.finishGoalSend(id);
  f.repos.drafts.beginGoalActivation(id);
  f.repos.drafts.stopGoalSetup(sessionId);

  let opening = false;
  let replyToRead: ((value: { goal: ThreadGoal }) => void) | undefined;
  let replyToPause: typeof replyToRead;
  const opened = vi.fn(() => ({ goal: active }));
  f.rpc.on("thread/goal/get", () => opening ? opened() : new Promise(resolve => { replyToRead = resolve; }));
  f.rpc.on("thread/goal/set", () => new Promise(resolve => { replyToPause = resolve; }));
  sessionOpsGoals.recoverGoalStops(f.sessions);
  try {
    await vi.waitFor(() => expect(replyToRead ?? replyToPause).toBeDefined(), { timeout: 3000 });
    opening = true;
    await openSnapshot(f.sessions, "viewer", sessionId);
    await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
    replyToRead?.({ goal: paused });
    await vi.waitFor(() => expect(f.rpc.calls("thread/goal/set")).toEqual([
      { threadId: active.threadId, status: "paused", origin: "user" },
    ]));
    expect(f.repos.drafts.goalActivation(id)).toBe("stop-pending");
    replyToPause!({ goal: paused });
    await vi.waitFor(() => expect(f.repos.drafts.goalActivation(id)).toBe("stopped"));
  } finally {
    replyToRead?.({ goal: paused });
    replyToPause?.({ goal: paused });
  }
});

it("retries goal activation after a transient read failure and preserves a budget changed after staging", async () => {
  const f = setup();
  const goal = { id: crypto.randomUUID(), objective: "Ship", tokenBudget: 100 };
  const content = { text: "go", attachments: [], mentions: {} };
  const request = { target: { projectId: f.project.id, harness: "codex" as const }, goal, input: text("go"), content };
  let current: ThreadGoal | null = null, readFails = false;
  f.rpc.on("thread/goal/get", () => {
    if (readFails) throw Object.assign(new Error("temporary read failure"), { code: -32000 });
    return { goal: current };
  });
  f.rpc.on("thread/goal/set", ({ status, tokenBudget }) => {
    current = { threadId: "thr_1", objective: "Ship", status, tokenBudget: tokenBudget ?? current?.tokenBudget ?? null,
      tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 };
    return { goal: current };
  });
  f.rpc.on("turn/start", () => {
    current = { ...current!, tokenBudget: 200 };
    readFails = true;
    return { turn: turn("accepted") };
  });
  await expect(sessionOpsGoals.startWithGoal(f.sessions, request)).rejects.toThrow("could not read");
  readFails = false;
  const retry = await sessionOpsGoals.startWithGoal(f.sessions, { ...request, goal: { ...goal, tokenBudget: 300 } });
  expect(retry.content).toEqual(content);
  expect(current).toMatchObject({ status: "active", tokenBudget: 200 });
  expect(f.rpc.calls("turn/start")).toHaveLength(1);
  expect(f.sessions.listSessions()).toHaveLength(1);
});

it("can edit an objective after its native write failed in an existing empty session", async () => {
  const f = setup();
  acceptGoal(f);
  const session = await sessionOpsCreation.create(f.sessions, f.project.id, "codex", {});
  const request = (objective: string) => ({ target: { sessionId: session.id }, goal: { id: crypto.randomUUID(), objective },
    input: text(objective), content: { text: objective, attachments: [], mentions: {} } });
  f.rpc.on("thread/goal/set", () => { throw Object.assign(new Error("write failed"), { code: -32000 }); });
  await expect(sessionOpsGoals.startWithGoal(f.sessions, request("first"))).rejects.toThrow("write failed");
  acceptGoal(f);
  const result = await sessionOpsGoals.startWithGoal(f.sessions, request("edited"));
  expect(result.session.id).toBe(session.id);
  expect(f.rpc.calls("turn/start")).toMatchObject([{ input: [{ text: "edited" }] }]);
});
