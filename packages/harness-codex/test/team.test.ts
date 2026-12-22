import { BusyError } from "@terret/harness-api";
import { SessionEvent, type UserInput } from "@terret/protocol";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { CodexHarness } from "../src/harness.ts";
import { FakeCodex, threadStartResponse, turn, userMessage } from "./fake-codex.ts";

const text = (value: string): UserInput => [{ type: "text", text: value }];
const fabric = { origin: "fabric" } as const;
const threadId = "thr_1";

async function setup(member = true) {
  const fake = new FakeCodex().on("turn/steer", ({ expectedTurnId }) => ({ turnId: expectedTurnId }));
  const harness = new CodexHarness({ log: () => {} }, { connector: fake.connector });
  const session = await harness.createSession({ cwd: "C:/work", mode: "ask", ...(member && { role: "teamMember" }) });
  onTestFinished(() => session.close());
  const events = session.events()[Symbol.asyncIterator]();
  async function next<T extends SessionEvent["type"]>(type: T) {
    for (;;) {
      const { value, done } = await events.next();
      if (done) throw new Error(`Session closed before ${type}`);
      if (value.type === type) return value as Extract<SessionEvent, { type: T }>;
    }
  }
  return { fake, session, next };
}

describe("Codex team deliveries", () => {
  it.each(["notConfigured", "updateRequired"])("checks the Windows sandbox before a team launch when %s", async status => {
    const fake = new FakeCodex().on("windowsSandbox/readiness", () => ({ status }));
    const harness = new CodexHarness({ log: () => {} }, { connector: fake.connector });
    const config = { cwd: "C:/work", mode: "ask", role: "teamMember" } as const;
    await expect(harness.createSession(config)).rejects.toThrow("Set up in Codex");
    expect(fake.calls("thread/start")).toEqual([]);
    const resume = () => harness.resumeSession({ harness: "codex", nativeId: threadId, cwd: config.cwd }, config);
    await expect(resume()).rejects.toThrow("Set up in Codex");
    expect(fake.calls("thread/resume")).toEqual([]);
    expect(fake.calls("turn/start")).toEqual([]);
    fake.on("windowsSandbox/readiness", () => ({ status: "ready" }));
    const resumed = await resume();
    onTestFinished(() => resumed.close());
    await resumed.send(text("team"), fabric);
    expect(fake.calls("turn/start")).toHaveLength(1);
  });

  it("overrides a resumed thread's native plan mode on the first team turn", async () => {
    const fake = new FakeCodex().on("thread/resume", () => ({ ...threadStartResponse(threadId), collaborationMode: { mode: "plan" } }));
    const harness = new CodexHarness({ log: () => {} }, { connector: fake.connector });
    const cwd = "C:/work";
    const session = await harness.resumeSession({ harness: "codex", nativeId: threadId, cwd }, { cwd, mode: "ask", planMode: true, role: "teamMember" });
    onTestFinished(() => session.close());
    expect(session.settings().planMode).toBe(false);
    await session.send(text("team"), fabric);
    expect(fake.calls("turn/start")[0].collaborationMode.mode).toBe("default");
  });

  it("preserves fabric text parts in one request and binds by the echoed client id", async () => {
    const { fake, session, next } = await setup();
    fake.on("turn/start", (params) => {
      const started = turn("native-turn", "inProgress", { items: [userMessage(params)] });
      fake.notify("turn/started", { threadId, turn: started });
      return { turn: started };
    });
    const notes: UserInput = [{ type: "text", text: "@path /plan\n\n" }, { type: "text", text: "" }, { type: "text", text: "> more\n\n" }];
    expect(await session.send(notes, fabric)).toEqual({ turnId: "native-turn" });
    const [params] = fake.calls("turn/start");
    expect(fake.calls("turn/start")).toHaveLength(1);
    expect(params.input).toEqual(notes.map((part) => ({ ...part, text_elements: [] })));
    const id = params.clientUserMessageId;
    expect(id).toEqual(expect.any(String));
    const fields = { dispatchId: id, kind: "fabric", echoed: [id], folded: [] };
    expect(SessionEvent.parse(await next("turn.started"))).toMatchObject({ turnId: "native-turn", ...fields });

    fake.echo("native-turn", params);
    expect((await next("item.started")).item).toMatchObject({ id, kind: "user_message", input: notes });
    expect((await next("item.completed")).item).toMatchObject({ id, turnId: "native-turn" });
    await expect(session.send(text("still running"))).rejects.toBeInstanceOf(BusyError);
    fake.notify("turn/completed", { threadId, turn: turn("native-turn", "completed", { items: [userMessage(params)] }) });
    expect(SessionEvent.parse(await next("turn.completed"))).toMatchObject({ ...fields, outcome: "completed" });
    expect(fake.calls("turn/start")).toHaveLength(1);
  });

  it("rejects fabric file parts on send and steer, and keeps private file mentions", async () => {
    const { fake, session, next } = await setup();
    const file: UserInput = [{ type: "file", path: "folder/a b.ts" }];
    await expect(session.send(file, fabric)).rejects.toThrow(/file/i);
    await session.send(file);
    const [params] = fake.calls("turn/start");
    expect(params.input).toEqual([{ type: "mention", name: "a b.ts", path: "folder/a b.ts" }]);
    await expect(session.steer!(file, fabric)).rejects.toThrow(/file/i);
    expect(fake.calls("turn/steer")).toHaveLength(0);
    fake.notify("turn/completed", { threadId, turn: turn("turn_1", "completed", { items: [userMessage(params)] }) });
    expect(await next("turn.completed")).toMatchObject({ dispatchId: params.clientUserMessageId, kind: "private" });
    await session.send(text("next"));
  });

  it.each([{ steeredFabric: true, kind: "fabric" }, { steeredFabric: false, kind: "mixed" }])(
    "labels a fabric dispatch with a fabric=$steeredFabric steer as $kind",
    async ({ steeredFabric, kind }) => {
      const { fake, session, next } = await setup();
      await session.send(text("dispatch"), fabric);
      const [start] = fake.calls("turn/start");
      fake.notify("turn/started", { threadId, turn: turn("turn_1") });
      const started = await next("turn.started");
      expect(started).toEqual({ type: "turn.started", turnId: "turn_1", kind: "other", echoed: [], folded: [] });
      fake.echo("turn_1", start);
      await next("item.completed");
      const id = await session.steer!([...text("one"), ...text("two")], steeredFabric ? fabric : {});
      const [steer] = fake.calls("turn/steer");
      expect(id).toEqual(expect.any(String));
      expect(id).not.toBe(start.clientUserMessageId);
      expect(steer).toMatchObject({ expectedTurnId: "turn_1", clientUserMessageId: id, input: [{ text: "one" }, { text: "two" }] });
      fake.echo("turn_1", steer);
      expect((await next("item.completed")).item).toMatchObject({ id, turnId: "turn_1", kind: "user_message" });
      fake.notify("turn/completed", { threadId, turn: turn("turn_1", "completed") });
      expect(await next("turn.completed")).toMatchObject({ dispatchId: start.clientUserMessageId, kind, echoed: [start.clientUserMessageId, id], folded: [] });
      await session.send(text("next"));
    },
  );
});

describe("Codex team workspace grants", () => {
  it("keeps the preset while Codex reports a granted review checkout as writable", async () => {
    const work = "C:/work", review = "C:/data/review-1";
    let roots = [work, review];
    const { sandbox, ...thread } = threadStartResponse(threadId, work);
    const notify = () => fake.notify("thread/settings/updated", { threadId, threadSettings: { ...thread, effort: thread.reasoningEffort,
      collaborationMode: { mode: "default" }, sandboxPolicy: { ...sandbox, writableRoots: [review] } } });
    // Codex keeps a turn's runtime workspace roots, also after Terret resets the preset.
    const fake = new FakeCodex().on("turn/steer", ({ expectedTurnId }) => ({ turnId: expectedTurnId }))
      .on("thread/settings/update", () => { notify(); return {}; })
      .on("turn/start", () => { notify(); return { turn: turn(`turn_${fake.calls("turn/start").length}`) }; });
    const harness = new CodexHarness({ log: () => {} }, { connector: fake.connector });
    const session = await harness.createSession({ cwd: work, mode: "ask", role: "teamMember",
      taskWorkspace: { current: () => roots, applied: () => {} } });
    onTestFinished(() => session.close());
    await session.send(text("review the task"), fabric);
    const [start] = fake.calls("turn/start");
    fake.notify("turn/started", { threadId, turn: turn("turn_1") });
    fake.echo("turn_1", start);
    await session.steer!(text("a teammate replied"), fabric);
    const [steer] = fake.calls("turn/steer");
    fake.echo("turn_1", steer);
    fake.notify("turn/completed", { threadId, turn: turn("turn_1", "completed", { items: [userMessage(start), userMessage(steer)] }) });
    roots = [work];
    await vi.waitFor(() => session.send(text("next team message"), fabric));
    expect(fake.calls("turn/start").map(call => call.runtimeWorkspaceRoots)).toEqual([[work, review], [work]]);
    expect(fake.calls("thread/settings/update")).toEqual([]);
  });
});

describe("Codex team dispatch ownership", () => {
  it("keeps a dispatch busy until its client id appears on the member's own thread", async () => {
    const { fake, session, next } = await setup();
    const first = session.send(text("delivery"), fabric);
    await expect(session.send(text("concurrent"))).rejects.toBeInstanceOf(BusyError);
    await first;
    const [params] = fake.calls("turn/start");
    const id = params.clientUserMessageId;
    fake.echo("child-turn", { ...params, threadId: "child" });
    const items = [userMessage({ ...params, clientUserMessageId: null }, id), userMessage({ ...params, clientUserMessageId: "external" })];
    fake.notify("turn/started", { threadId, turn: turn("turn_1", "inProgress", { items }) });
    fake.notify("turn/completed", { threadId, turn: turn("turn_1", "completed") });
    const ended = await next("turn.completed");
    expect(ended).toMatchObject({ kind: "other", echoed: ["external"], folded: [] });
    expect(ended).not.toHaveProperty("dispatchId");
    await expect(session.send(text("still waiting"))).rejects.toBeInstanceOf(BusyError);

    fake.notify("turn/started", { threadId, turn: turn("later", "inProgress", { items: [userMessage(params)] }) });
    expect(await next("turn.started")).toMatchObject({ turnId: "later", dispatchId: id, kind: "fabric" });
    await expect(session.send(text("in progress"))).rejects.toBeInstanceOf(BusyError);
    fake.notify("turn/completed", { threadId, turn: turn("later", "completed") });
    expect(await next("turn.completed")).toMatchObject({ dispatchId: id, echoed: [id] });
    expect(fake.calls("turn/start")).toHaveLength(1);
    await session.send(text("now ready"));
  });

  it("releases an unechoed steer at completion and still reports a late echo", async () => {
    const { fake, session, next } = await setup();
    fake.notify("turn/started", { threadId, turn: turn("autonomous") });
    expect(await next("turn.started")).toMatchObject({ kind: "other" });
    await expect(session.send(text("wait"))).rejects.toBeInstanceOf(BusyError);
    const id = await session.steer!(text("during"), fabric);
    fake.notify("turn/completed", { threadId, turn: turn("autonomous", "completed") });
    await next("turn.completed");
    await session.send(text("now ready"));
    fake.echo("later", fake.calls("turn/steer")[0]);
    fake.notify("turn/completed", { threadId, turn: turn("later", "completed") });
    const later = await next("turn.completed");
    expect(later).toMatchObject({ kind: "other", echoed: [id], folded: [] });
    expect(later).not.toHaveProperty("dispatchId");
    expect(fake.calls("turn/start")).toHaveLength(1);
  });

  it("rejects idle, pending and late steers as busy without starting a replacement turn", async () => {
    const { fake, session, next } = await setup();
    await expect(session.steer!(text("idle"))).rejects.toBeInstanceOf(BusyError);
    const first = session.send(text("work"));
    await expect(session.steer!(text("pending"))).rejects.toBeInstanceOf(BusyError);
    await first;
    fake.echo("turn_1", fake.calls("turn/start")[0]);
    await next("item.completed");
    fake.on("turn/steer", () => { throw Object.assign(new Error("no active turn to steer"), { code: -32600 }); });
    await expect(session.steer!(text("before completion notification"))).rejects.toBeInstanceOf(BusyError);
    fake.on("turn/steer", () => {
      fake.notify("turn/completed", { threadId, turn: turn("turn_1", "completed") });
      throw Object.assign(new Error("no active turn to steer"), { code: -32600 });
    });
    await expect(session.steer!(text("late"))).rejects.toBeInstanceOf(BusyError);
    expect(fake.calls("turn/start")).toHaveLength(1);
    expect(fake.calls("turn/steer")).toHaveLength(2);
    await session.send(text("host retry"));
  });

  it("releases rejected starts and steers and clears outstanding ids after a crash", async () => {
    const { fake, session, next } = await setup();
    fake.on("turn/start", () => { throw new Error("start failed"); });
    await expect(session.send(text("dispatch"))).rejects.toThrow("start failed");
    fake.on("turn/start", (params) => ({ turn: turn("running", "inProgress", { items: [userMessage(params)] }) }));
    await session.send(text("retry"), fabric);
    fake.on("turn/steer", () => { throw new Error("steer failed"); });
    await expect(session.steer!(text("broken"))).rejects.toThrow("steer failed");
    fake.notify("turn/completed", { threadId, turn: turn("running", "completed") });
    expect(await next("turn.completed")).toMatchObject({ kind: "fabric" });
    await session.send(text("next"), fabric);
    fake.on("turn/steer", () => ({ turnId: "running" }));
    await session.steer!(text("unechoed"));
    fake.crash();
    expect(await next("turn.completed")).toMatchObject({ outcome: "failed", kind: "fabric", echoed: [fake.calls("turn/start").at(-1).clientUserMessageId] });
    await session.send(text("after reconnect"));
    expect(fake.calls("thread/resume")).toHaveLength(1);
  });

  it("reports an empty interrupt receipt and releases unechoed input targeting that turn", async () => {
    const { fake, session, next } = await setup();
    fake.on("turn/interrupt", ({ turnId }) => {
      fake.notify("turn/completed", { threadId, turn: turn(turnId, "interrupted") });
      return {};
    });
    await session.send(text("dispatch"), fabric);
    await session.steer!(text("unechoed"));
    expect(await session.interrupt()).toEqual({ stillQueued: [] });
    expect(await next("turn.completed")).toMatchObject({ kind: "other", echoed: [], folded: [], outcome: "interrupted" });
    await session.send(text("next"));
  });

  it("waits for a pending turn's interrupt even when completion beats the receipt", async () => {
    const { fake, session, next } = await setup();
    let acknowledge!: () => void;
    fake.on("turn/interrupt", ({ turnId }) => {
      fake.notify("turn/completed", { threadId, turn: turn(turnId, "interrupted") });
      return new Promise<void>((resolve) => { acknowledge = resolve; });
    });
    const sending = session.send(text("first"));
    const stopping = session.interrupt();
    await sending;
    expect(await next("turn.completed")).toMatchObject({ turnId: "turn_1", outcome: "interrupted" });
    await expect(session.send(text("wait for stop"))).rejects.toBeInstanceOf(BusyError);
    acknowledge();
    expect(await stopping).toEqual({ stillQueued: [] });
    await session.send(text("next"));
  });

  it("releases only the interrupted start when completion precedes the start reply", async () => {
    const { fake, session, next } = await setup();
    let acknowledge!: () => void;
    fake.on("turn/start", () => {
      fake.notify("turn/completed", { threadId, turn: turn("first", "interrupted") });
      return new Promise((resolve) => { acknowledge = () => resolve({ turn: turn("first") }); });
    });
    const sending = session.send(text("first"));
    await vi.waitFor(() => expect(acknowledge).toBeTypeOf("function"));
    await expect(session.send(text("wait for target id"))).rejects.toBeInstanceOf(BusyError);
    acknowledge();
    await sending;
    expect(await next("turn.completed")).toMatchObject({ outcome: "interrupted", kind: "other" });
    fake.on("turn/start", () => ({ turn: turn("second") }));
    expect(await session.send(text("retry"))).toEqual({ turnId: "second" });
  });

  it("binds a fast turn from the start reply when the completion snapshot is empty", async () => {
    const { fake, session, next } = await setup();
    fake.on("turn/start", (params) => {
      fake.notify("turn/started", { threadId, turn: turn("fast") });
      fake.notify("turn/completed", { threadId, turn: turn("fast", "completed") });
      fake.notify("turn/started", { threadId, turn: turn("autonomous") });
      return { turn: turn("fast", "inProgress", { items: [userMessage(params)] }) };
    });
    await session.send(text("dispatch"), fabric);
    const id = fake.calls("turn/start")[0].clientUserMessageId;
    expect(await next("turn.started")).toMatchObject({ turnId: "fast", kind: "other" });
    expect(await next("turn.completed")).toMatchObject({ turnId: "fast", dispatchId: id, echoed: [id], kind: "fabric" });
    expect(await next("turn.started")).toMatchObject({ turnId: "autonomous", kind: "other" });
    await expect(session.send(text("still running"))).rejects.toBeInstanceOf(BusyError);
    fake.notify("turn/completed", { threadId, turn: turn("autonomous", "completed") });
    await next("turn.completed");
    await session.send(text("next"));
  });

  it("publishes a completion for an older turn without binding it to the pending start", async () => {
    const { fake, session, next } = await setup();
    let reply!: () => void;
    fake.on("turn/start", params => new Promise(resolve => {
      reply = () => resolve({ turn: turn("current", "inProgress", { items: [userMessage(params)] }) });
      fake.notify("turn/started", { threadId, turn: turn("current") });
    }));
    const current = session.send(text("current"), fabric);
    await next("turn.started");
    fake.notify("turn/completed", { threadId, turn: turn("older", "completed") });
    expect(await next("turn.completed")).toMatchObject({ turnId: "older", activeRoot: false });
    fake.notify("turn/completed", { threadId, turn: turn("current", "completed") });
    reply();
    await expect(current).resolves.toEqual({ turnId: "current" });
    expect(await next("turn.completed")).toMatchObject({ turnId: "current", activeRoot: true,
      dispatchId: fake.calls("turn/start")[0].clientUserMessageId });
  });

  it("keeps a newer start pending when the previous turn's reply arrives late", async () => {
    const { fake, session, next } = await setup();
    let acknowledgeFirst!: () => void;
    fake.on("turn/start", (params) => {
      fake.notify("turn/completed", { threadId, turn: turn("first", "completed", { items: [userMessage(params)] }) });
      return new Promise((resolve) => { acknowledgeFirst = () => resolve({ turn: turn("first") }); });
    });
    const first = session.send(text("first"));
    await next("turn.completed");
    let acknowledgeSecond!: () => void;
    fake.on("turn/start", () => new Promise((resolve) => { acknowledgeSecond = () => resolve({ turn: turn("second") }); }));
    const second = session.send(text("second"));
    acknowledgeFirst();
    await first;
    await expect(session.steer!(text("pending second"))).rejects.toBeInstanceOf(BusyError);
    acknowledgeSecond();
    await second;
    await session.steer!(text("running second"));
    expect(fake.calls("turn/steer").map((p) => p.expectedTurnId)).toEqual(["second"]);
  });

  it("preserves native item ids and the original turn events outside teams", async () => {
    const { fake, session, next } = await setup(false);
    await session.send([{ type: "file", path: "a.ts" }], fabric);
    const [start] = fake.calls("turn/start");
    fake.notify("turn/started", { threadId, turn: turn("turn_1", "inProgress", { items: [userMessage(start)] }) });
    expect(await next("turn.started")).toEqual({ type: "turn.started", turnId: "turn_1" });
    expect(await session.steer!(text("extra"), fabric)).toBeUndefined();
    const [steer] = fake.calls("turn/steer");
    expect(steer.clientUserMessageId).toEqual(expect.any(String));
    expect(steer.clientUserMessageId).not.toBe(start.clientUserMessageId);
    fake.echo("turn_1", steer);
    expect((await next("item.completed")).item.id).toBe(userMessage(steer).id);
    await expect(session.send(text("queued"))).rejects.toBeInstanceOf(BusyError);
    fake.notify("turn/completed", { threadId, turn: turn("turn_1", "completed") });
    expect(await next("turn.completed")).toEqual({ type: "turn.completed", turnId: "turn_1", outcome: "completed", activeRoot: true, error: null, durationMs: 1234 });
    expect(fake.calls("turn/start")).toHaveLength(1);
  });
});

describe("Codex compaction race", () => {
  it("treats a turn refused during Codex's own compaction as Busy for team members only", async () => {
    for (const member of [true, false]) {
      const { fake, session } = await setup(member);
      fake.on("turn/start", () => { throw Object.assign(new Error("cannot start a turn while compaction is running"), { code: -32603 }); });
      const sent = session.send(text("hello"), member ? fabric : undefined);
      if (member) await expect(sent).rejects.toBeInstanceOf(BusyError);
      else await expect(sent).rejects.not.toBeInstanceOf(BusyError);
    }
  });
});

it("applies resolved model and effort after a team member resets both pins", async () => {
  const { fake, session, next } = await setup();
  fake.on("config/read", () => ({ config: { model: "A", model_reasoning_effort: "low" } }));
  await session.updateSettings({ model: "B", effort: "high" });
  const first = await session.send(text("first"));
  expect(fake.calls("turn/start")[0]).toMatchObject({ model: "B", effort: "high" });
  const item = userMessage(fake.calls("turn/start")[0]);
  fake.notify("turn/started", { threadId, turn: turn(first.turnId!, "inProgress", { items: [item] }) });
  fake.notify("turn/completed", { threadId, turn: turn(first.turnId!, "completed", { items: [item] }) });
  await next("turn.completed");
  await session.updateSettings({ model: null, effort: null });
  await session.send(text("second"));
  expect(fake.calls("turn/start")[1]).toMatchObject({ model: "A", effort: "low" });
});

it.each([false, true])("keeps reset pending across failed model discovery and retries before dispatch (configured model: %s)", async configuredModel => {
  const { fake, session, next } = await setup();
  await session.updateSettings({ model: "pinned", effort: "high" });
  const first = await session.send(text("first"));
  const items = [userMessage(fake.calls("turn/start")[0])];
  fake.notify("turn/started", { threadId, turn: turn(first.turnId!, "inProgress", { items }) });
  fake.notify("turn/completed", { threadId, turn: turn(first.turnId!, "completed", { items }) });
  await next("turn.completed");
  if (configuredModel) fake.on("config/read", () => ({ config: { model: "new-default" } }));
  fake.on("model/list", () => { throw new Error("Model list unavailable"); });
  await session.updateSettings({ model: null, effort: null });
  await expect(session.send(text("second"))).rejects.toThrow("Model list unavailable");
  expect(fake.calls("turn/start")).toHaveLength(1);
  fake.on("model/list", () => ({ data: [{ model: "new-default", isDefault: true, defaultReasoningEffort: "low" }], nextCursor: null }));
  await session.send(text("second"));
  expect(fake.calls("turn/start")[1]).toMatchObject({ model: "new-default", effort: "low" });
});
