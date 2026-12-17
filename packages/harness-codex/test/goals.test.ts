import { applySessionEvent, emptyView, type ThreadGoal } from "@terret/protocol";
import type { HarnessSession } from "@terret/harness-api";
import { expect, it, vi } from "vitest";
import { CodexHarness } from "../src/harness.ts";
import { FakeCodex, turn, userMessage } from "./fake-codex.ts";

const config = { cwd: "C:/work", mode: "ask" } as const;
const threadId = "thr_1";
const active: ThreadGoal = { threadId, objective: "Finish the report", status: "active", tokenBudget: 12000,
  tokensUsed: 100, timeUsedSeconds: 3, createdAt: 1, updatedAt: 2 };

function setup(initial: ThreadGoal | null = null) {
  let goal = initial;
  const fake = new FakeCodex();
  fake.on("thread/goal/get", () => ({ goal }));
  fake.on("thread/goal/set", ({ objective, status, tokenBudget }) => {
    goal = { ...(goal ?? active), ...(objective && { objective }), ...(status && { status }),
      ...(tokenBudget !== undefined && { tokenBudget }) };
    return { goal };
  });
  fake.on("thread/goal/clear", () => { goal = null; return { cleared: true }; });
  const log = vi.fn();
  const harness = new CodexHarness({ log }, { connector: fake.connector });
  return { fake, harness, log };
}

function observe(session: HarnessSession) {
  let view = emptyView(session.settings());
  void (async () => {
    for await (const e of session.events()) view = applySessionEvent(view, e);
  })();
  return () => view;
}

it.each(["success", "unsupported", "incompatible"])("releases the utility thread after a %s goal read", async result => {
  const { harness, fake } = setup(active);
  fake.on("thread/unsubscribe", () => ({ status: "unsubscribed" }));
  if (result === "unsupported") fake.on("thread/goal/get", () => { throw new Error("method not found"); });
  if (result === "incompatible") fake.on("thread/goal/get", () => ({ goal: {} }));
  expect(await harness.readNativeGoal(threadId)).toEqual(result === "success" ? active : undefined);
  expect(fake.received.slice(-2).map(({ method, params }) => [method, params])).toEqual([
    ["thread/goal/get", { threadId }], ["thread/unsubscribe", { threadId }],
  ]);
  await harness.dispose();
});

it("raises or removes an exhausted budget and preserves the status on a running goal edit", async () => {
  for (const tokenBudget of [300, null]) {
    const { harness, fake } = setup({ ...active, tokenBudget: 100, status: "budgetLimited" });
    const session = await harness.createSession(config);
    await session.updateGoal!({ tokenBudget });
    await session.send([{ type: "text", text: "Continue" }]);
    await session.updateGoal!({ tokenBudget: 600 });
    expect(fake.calls("thread/goal/set")).toEqual([
      { threadId, origin: "user", status: "active", tokenBudget },
      { threadId, origin: "user", tokenBudget: 600 },
    ]);
    await session.close();
  }
});

it("closes the utility connection when unsubscribe fails", async () => {
  const { harness, fake } = setup(active);
  fake.on("thread/unsubscribe", () => { throw new Error("failed to unload"); });
  expect(await harness.readNativeGoal(threadId)).toEqual(active);
  expect(await harness.readNativeGoal(threadId)).toEqual(active);
  expect(fake.connections).toBe(2);
  await harness.dispose();
});

it("reads the goal on open and changes only the fields the user chose", async () => {
  const { harness, fake } = setup();
  const session = await harness.createSession(config);
  const view = observe(session);
  await vi.waitFor(() => expect(view().goal).toBeNull());
  expect(fake.calls("thread/goal/get")).toEqual([{ threadId }]);
  const patches = [{ objective: "Write", status: "active" }, { status: "paused" }, { objective: "Revise" }, { status: "active" }] as const;
  for (const patch of patches) {
    await session.updateGoal!(patch);
    await vi.waitFor(() => expect(view().goal).toMatchObject(patch));
  }
  expect(view().goal).toMatchObject({ objective: "Revise", tokenBudget: 12000 });
  expect(fake.calls("thread/goal/set")).toEqual(patches.map(p => ({ ...p, threadId, origin: "user" })));
  await session.close();
  const reopened = await harness.resumeSession(session.handle(), config);
  const restored = observe(reopened);
  await vi.waitFor(() => expect(restored().goal?.objective).toBe("Revise"));
  expect(fake.calls("thread/goal/get")).toHaveLength(2);
  await reopened.updateGoal!(null);
  await vi.waitFor(() => expect(restored().goal).toBeNull());
  expect(fake.calls("thread/goal/clear")).toEqual([{ threadId, origin: "user" }]);
  await reopened.close();
});

it("follows notifications for this thread even when an older read answers later", async () => {
  const { harness, fake } = setup(active);
  const session = await harness.createSession(config);
  const view = observe(session);
  let finish!: (response: unknown) => void;
  fake.on("thread/goal/get", () => new Promise(resolve => { finish = resolve; }));
  const refresh = session.refreshGoal!();
  await vi.waitFor(() => expect(finish).toBeDefined());
  fake.notify("thread/goal/updated", { threadId, turnId: null, goal: { ...active, status: "blocked" } });
  fake.notify("thread/goal/cleared", { threadId: "child" });
  await vi.waitFor(() => expect(view().goal?.status).toBe("blocked"));
  finish({ goal: active });
  await refresh;
  expect(view().goal?.status).toBe("blocked");
  fake.notify("thread/goal/cleared", { threadId });
  await vi.waitFor(() => expect(view().goal).toBeNull());
  await session.close();
});

it("marks a native follow-up turn until paused, and leaves locally started turns unmarked", async () => {
  const { harness, fake } = setup(active);
  const session = await harness.createSession(config);
  const view = observe(session);
  for (const id of ["turn_1", "turn_2"]) {
    await session.send([{ type: "text", text: "Continue" }]);
    fake.notify("turn/started", { threadId, turn: turn(id) });
    await vi.waitFor(() => expect(view().activeTurnId).toBe(id));
    expect(view().nativeFollowUp).toBeUndefined();
    fake.notify("turn/completed", { threadId, turn: turn(id, "completed") });
    await vi.waitFor(() => expect(view().activeTurnId).toBeNull());
  }
  fake.notify("turn/started", { threadId, turn: turn("auto") });
  await vi.waitFor(() => expect(view()).toMatchObject({ nativeFollowUp: true, goal: { status: "active" } }));
  await session.updateGoal!({ status: "paused" });
  await vi.waitFor(() => expect(view().goal?.status).toBe("paused"));
  fake.notify("turn/completed", { threadId, turn: turn("auto", "completed") });
  await vi.waitFor(() => expect(view().nativeFollowUp).toBeUndefined());
  expect(fake.calls("turn/start")).toHaveLength(2);
  await session.close();
});

it("reconciles a pause that finishes after another window refreshes the goal", async () => {
  const { harness, fake } = setup(active);
  const session = await harness.createSession(config);
  const view = observe(session);
  let finish!: (response: unknown) => void;
  fake.on("thread/goal/set", () => new Promise(resolve => { finish = resolve; }));
  const pause = session.updateGoal!({ status: "paused" });
  await vi.waitFor(() => expect(finish).toBeDefined());
  await session.refreshGoal!();
  const goal = { ...active, status: "paused" };
  fake.on("thread/goal/get", () => ({ goal }));
  finish({ goal });
  await pause;
  await vi.waitFor(() => expect(view().goal?.status).toBe("paused"));
  await session.close();
});

it.each(["get", "set", "clear", "incompatible get", "incompatible set", "incompatible update"])(
  "keeps sending when goals are disabled or invalid (%s)", async failure => {
    const { harness, fake, log } = setup(active);
    const method = failure.split(" ").at(-1)!;
    fake.on("thread/goal/" + method, () => {
      if (failure.startsWith("incompatible")) return { goal: { ...active, status: "new-status" } };
      throw Object.assign(new Error("Thread goals are disabled"), { code: -32600 });
    });
    const session = await harness.createSession(config);
    const view = observe(session);
    if (method === "set") await expect(session.updateGoal!({ status: "paused" })).rejects.toThrow(/disabled|unsupported goal/);
    if (method === "clear") await expect(session.updateGoal!(null)).rejects.toThrow("Thread goals are disabled");
    if (method === "update") fake.notify("thread/goal/updated", { threadId, turnId: null, goal: {} });
    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
    await session.refreshGoal!();
    fake.notify("thread/goal/updated", { threadId, turnId: null, goal: active });
    await session.send([{ type: "text", text: "Keep working" }]);
    expect(view().goal).toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
    expect(fake.calls("turn/start")).toHaveLength(1);
    await session.close();
  });

it("does not load goals for a team member", async () => {
  const { harness, fake } = setup();
  const session = await harness.createSession({ ...config, role: "teamMember" });
  await session.refreshGoal!();
  await expect(session.updateGoal!({ status: "active" })).rejects.toThrow("goals are unavailable");
  expect(fake.calls("thread/goal/get")).toEqual([]);
  expect(fake.calls("thread/goal/set")).toEqual([]);
  await session.close();
});

it("writes an explicit goal change when the initial read failed", async () => {
  const { harness, fake } = setup(active);
  fake.on("thread/goal/get", () => { throw new Error("Temporary read failure"); });
  const session = await harness.createSession(config);
  const view = observe(session);
  try {
    await session.updateGoal!({ status: "paused" });
    expect(fake.calls("thread/goal/set")).toEqual([{ threadId, origin: "user", status: "paused" }]);
    await vi.waitFor(() => expect(view().goal?.status).toBe("paused"));
    await session.updateGoal!(null);
    expect(fake.calls("thread/goal/clear")).toEqual([{ threadId, origin: "user" }]);
    await vi.waitFor(() => expect(view().goal).toBeNull());
  } finally {
    await session.close();
  }
});

it("stops paging first-prompt recovery at the first matching native receipt", async () => {
  const { harness, fake } = setup();
  const session = await harness.createSession(config);
  fake.rollout(config.cwd, () => []);
  fake.on("thread/turns/list", ({ cursor }) => {
    if (cursor) throw new Error("The lookup should not read the next turn page");
    return { data: [turn("first", "completed", { itemsView: "notLoaded" }), turn("second", "completed", { itemsView: "notLoaded" })], nextCursor: "next" };
  });
  fake.on("thread/items/list", ({ turnId, cursor }) => {
    if (turnId !== "first" || cursor) throw new Error("The lookup should have found the receipt");
    return { data: [{ turnId, item: userMessage({ input: [], clientUserMessageId: "first-prompt" }) }], nextCursor: "more" };
  });
  try {
    await expect(session.firstPromptGoal!.findTurn("first-prompt")).resolves.toBe("first");
    expect(fake.calls("thread/items/list")).toHaveLength(1);
    expect(fake.calls("thread/turns/list")).toHaveLength(1);
    fake.on("thread/turns/list", () => ({ data: [turn("first", "completed", { itemsView: "notLoaded" })], nextCursor: null }));
    fake.on("thread/items/list", ({ turnId }) => ({ data: [{ turnId, item: userMessage({ input: [], clientUserMessageId: null }) }], nextCursor: null }));
    await expect(session.firstPromptGoal!.findTurn("unconfirmed")).rejects.toThrow("without a matching first-prompt receipt");
  } finally { await session.close(); }
});
