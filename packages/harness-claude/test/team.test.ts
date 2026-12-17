import assert from "node:assert/strict";
import { BusyError } from "@terret/harness-api";
import { SessionEvent, type UserInput } from "@terret/protocol";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { EffortProbes } from "../src/effort.ts";
import { ClaudeSession } from "../src/session.ts";
import { assistant, type FakeQuery, fakeQueryFactory, result, streamText } from "./fake-query.ts";

const text = (value: string): UserInput => [{ type: "text", text: value }];
const fabric = { origin: "fabric" } as const;

function setup(member = true, configure?: (q: FakeQuery) => void) {
  const fake = fakeQueryFactory();
  const session = ClaudeSession.start(
    { query: params => {
      const query = fake.factory(params);
      configure?.(fake.last());
      return query;
    }, effortProbes: new EffortProbes(fake.factory), launchOptions: () => ({ pathToClaudeCodeExecutable: process.execPath }),
      sessionTitle: async () => undefined,
      rememberCreditGate: () => {},
      defaultModel: async () => "claude-test", log: () => {}, forkSession: fake.forkSession, launchToolId: async () => undefined, getSessionMessages: fake.getSessionMessages },
    { cwd: "C:/work", mode: "ask", ...(member && { role: "teamMember" }) },
  );
  onTestFinished(() => session.close());
  const events = session.events()[Symbol.asyncIterator]();
  async function next<T extends SessionEvent["type"]>(type: T) {
    for (;;) {
      const { value, done } = await events.next();
      if (done) throw new Error(`Session closed before ${type}`);
      if (value.type === type) return value as Extract<SessionEvent, { type: T }>;
    }
  }
  return { session, fake, q: fake.last(), next };
}

describe("Claude team deliveries", () => {
  it("keeps input blocked on the query when the idle probe returns no receipt", async () => {
    const { session, q, next } = setup(true, q => { q.interruptReceipt = undefined; });
    await expect(next("session.teamUnavailable")).resolves.toMatchObject({ reason: expect.stringContaining("interrupt receipt") });
    await expect(session.send(text("first attempt"), fabric)).rejects.toThrow(/interrupt receipt/);
    q.interruptReceipt = { still_queued: [] };
    await expect(session.send(text("retry"), fabric)).rejects.toThrow(/interrupt receipt/);
    q.emit(assistant("autonomous", [{ type: "text", text: "Background activity" }]));
    const { turnId } = await next("turn.started");
    await expect(session.steer(text("steer"), { expectedTurnId: turnId })).rejects.toThrow(/interrupt receipt/);
    expect(q.inputs).toEqual([]);
  });

  it("waits for a receipt before sending the first team prompt", async () => {
    let acknowledge!: (receipt: { still_queued: string[] }) => void;
    const receipt = new Promise<{ still_queued: string[] }>(resolve => { acknowledge = resolve; });
    const { session, q } = setup(true, q => { q.interruptReceipt = receipt; });
    const sending = session.send(text("first"), fabric);
    await vi.waitFor(() => expect(q.calls).toContainEqual({ method: "interrupt", args: [] }));
    expect(q.inputs).toEqual([]);
    acknowledge({ still_queued: [] });
    await sending;
    await vi.waitFor(() => expect(q.inputs).toHaveLength(1));
  });

  it("rejects a stale steer target even when another turn is running", async () => {
    const { session, q, next } = setup();
    const { turnId } = await session.send(text("first"), fabric);
    q.emit(assistant("first", [], { user_message_uuid: turnId }), result());
    await next("turn.completed");
    await session.send(text("second"), fabric);
    await expect(session.steer(text("late"), { expectedTurnId: turnId! })).rejects.toBeInstanceOf(BusyError);
    expect(q.inputs).toHaveLength(2);
  });

  it.each([false, true])("rejects a steer when validation outlasts its turn and a successor is running=%s", async successor => {
    const { session, q, next } = setup();
    const { turnId } = await session.send(text("first"), fabric);
    let finishValidation!: (check: () => void) => void;
    const beforeDispatch = vi.fn(() => new Promise<() => void>(resolve => { finishValidation = resolve; }));
    const steered = session.steer(text("late"), { expectedTurnId: turnId!, beforeDispatch });
    const rejection = expect(steered).rejects.toBeInstanceOf(BusyError);
    await vi.waitFor(() => expect(beforeDispatch).toHaveBeenCalledOnce());
    q.emit(assistant("first", [], { user_message_uuid: turnId }), result());
    await next("turn.completed");
    if (successor) await session.send(text("second"), fabric);
    const check = vi.fn();
    finishValidation(check);
    await rejection;
    expect(check).not.toHaveBeenCalled();
    expect(q.inputs).toHaveLength(successor ? 2 : 1);
  });

  it("preserves each fabric text block and restricts team tools", async () => {
    const { session, q, next } = setup();
    const notes: UserInput = [{ type: "text", text: "/plan @file\n\n" }, { type: "text", text: "" }, { type: "text", text: "> next\n\n" }];
    const { turnId } = await session.send(notes, fabric);
    await expect(session.send(text("wait"))).rejects.toBeInstanceOf(BusyError);
    await vi.waitFor(() => expect(q.inputs).toHaveLength(1));
    expect(q.inputs[0]).toMatchObject({ uuid: turnId, client_composed: true, message: { role: "user", content: notes } });
    expect(q.options.disallowedTools).toEqual(["EnterPlanMode", "ExitPlanMode", "EnterWorktree"]);
    const started = await next("turn.started");
    q.emit(assistant("a", [], { user_message_uuids: [turnId] }), result());
    const ended = await next("turn.completed");
    expect(SessionEvent.parse(ended)).toMatchObject({ dispatchId: turnId, kind: "fabric", echoed: [turnId], folded: [] });
    expect(started).toEqual({ type: "turn.started", turnId, dispatchId: turnId, dispatchPending: true, kind: "fabric", echoed: [], folded: [] });
  });

  it("keeps a team member's own text, file mentions and skill prefixes together", async () => {
    const { session, q, next } = setup();
    const { turnId: id } = await session.send([{ type: "text", text: "one" }, { type: "skill", name: "ship" }, { type: "text", text: "two" }, { type: "file", path: "a b" }]);
    expect((await next("item.completed")).item).toMatchObject({ kind: "user_message", id, turnId: id });
    expect(q.inputs[0]?.message.content).toEqual([{ type: "text", text: '/ship one\ntwo @"a b"' }]);
    expect(q.inputs[0]).not.toHaveProperty("client_composed");
    q.emit(assistant("a", [], { user_message_uuid: id }), result());
    expect(await next("turn.completed")).toMatchObject({ dispatchId: id, kind: "private", echoed: [id], folded: [] });
  });

  it("rejects fabric file parts before opening a turn or publishing a steer", async () => {
    const { session, q, next } = setup();
    const file: UserInput = [{ type: "file", path: "a.ts" }];
    await expect(session.send(file, fabric)).rejects.toThrow(/file/i);
    const { turnId } = await session.send(text("work"), fabric);
    await expect(session.steer(file, fabric)).rejects.toThrow(/file/i);
    expect((await next("turn.started")).turnId).toBe(turnId);
    expect((await next("item.completed")).item.id).toBe(turnId);
    q.emit(assistant("a", [{ type: "text", text: "ok" }], { user_message_uuid: turnId }), result());
    expect((await next("item.completed")).item.kind).toBe("assistant_message");
    await next("turn.completed");
    await session.send(text("next"));
    await vi.waitFor(() => expect(q.inputs).toHaveLength(2));
    expect(q.inputs.map((m) => m.message.content)).toEqual([text("work"), text("next")]);
  });

  it("keeps the original wire messages, events and interrupt result outside a team", async () => {
    const { session, q, next } = setup(false);
    const { turnId } = await session.send([{ type: "text", text: "one" }, { type: "text", text: "two" }, { type: "file", path: "x" }], fabric);
    expect(q.options).not.toHaveProperty("disallowedTools");
    expect(await next("turn.started")).toEqual({ type: "turn.started", turnId });
    expect(q.inputs[0]).toEqual({
      type: "user", message: { role: "user", content: text("one\ntwo @x") }, parent_tool_use_id: null, uuid: turnId, session_id: q.options.sessionId,
    });
    expect(await session.steer(text("also"), fabric)).toBeUndefined();
    expect(q.inputs[1]).not.toHaveProperty("client_composed");
    q.interruptReceipt = { still_queued: ["cron"] };
    expect(await session.interrupt()).toBeUndefined();
    q.emit(assistant("a", [], { user_message_uuids: [turnId] }), result());
    expect(await next("turn.completed")).toEqual({ type: "turn.completed", turnId, outcome: "interrupted", error: null, durationMs: 900 });
  });
});

describe("Claude team turn binding", () => {
  it.each([
    { steeredFabric: true, kind: "fabric" },
    { steeredFabric: false, kind: "mixed" },
  ])("binds a batch with a fabric=$steeredFabric steer as $kind", async ({ steeredFabric, kind }) => {
    const { session, q, next } = setup();
    const { turnId } = await session.send(text("dispatch"), fabric);
    const more: UserInput = [{ type: "text", text: "one" }, { type: "text", text: "two" }];
    const steer = await session.steer(more, { origin: steeredFabric ? "fabric" : "private" });
    await next("item.completed");
    expect((await next("item.completed")).item).toMatchObject({ kind: "user_message", id: steer, turnId });
    expect(q.inputs[1]).toMatchObject({ uuid: steer, priority: "next", message: { content: steeredFabric ? more : text("one\ntwo") } });
    expect(q.inputs[1]?.client_composed).toBe(steeredFabric ? true : undefined);
    const stamp = { user_message_uuid: steer, user_message_uuids: [turnId, steer] };
    q.emit(assistant("a", [], stamp), assistant("a2", [], stamp), result(stamp));
    expect(await next("turn.completed")).toMatchObject({ dispatchId: turnId, kind, echoed: [turnId, steer], folded: [] });
    await session.send(text("next"));
  });

  it("binds on a stamped top-level stream event and ignores subagent frames and unstamped partials", async () => {
    const { session, q, next } = setup();
    const { turnId } = await session.send(text("dispatch"), fabric);
    const [start] = streamText("a", 0, []);
    q.emit(
      { ...start, parent_tool_use_id: "agent", user_message_uuid: "child" },
      assistant("child", [], { parent_tool_use_id: "agent" }),
      start!, { ...start, user_message_uuid: turnId }, assistant("a", []), result(),
    );
    expect(await next("turn.completed")).toMatchObject({ dispatchId: turnId, kind: "fabric", echoed: [turnId], folded: [] });
  });

  it("classifies a bound batch with an unknown companion as mixed", async () => {
    const { session, q, next } = setup();
    const { turnId } = await session.send(text("dispatch"), fabric);
    q.emit(assistant("batch", [], { user_message_uuids: ["external", turnId] }), result());
    expect(await next("turn.completed")).toMatchObject({ dispatchId: turnId, kind: "mixed", echoed: ["external", turnId] });
  });

  it.each([undefined, "scheduled"])("folds a late dispatch after an opening assistant echo of %s", async (first) => {
    const { session, q, next } = setup();
    const { turnId } = await session.send(text("dispatch"), fabric);
    q.emit(assistant("cli", [], { user_message_uuid: first }), assistant("late", [], { user_message_uuid: turnId }), result());
    const ended = await next("turn.completed");
    expect(ended).toMatchObject({ kind: "other", echoed: first ? [first, turnId] : [turnId], folded: [turnId] });
    expect(ended).not.toHaveProperty("dispatchId");
    await session.send(text("next"));
  });

  it("keeps an unconsumed dispatch busy and binds it when it opens the next turn", async () => {
    const { session, q, next } = setup();
    const { turnId } = await session.send(text("dispatch"), fabric);
    q.emit(assistant("cli", []), result());
    const cliTurn = await next("turn.completed");
    expect(cliTurn).toMatchObject({ kind: "other", echoed: [], folded: [] });
    expect(cliTurn).not.toHaveProperty("dispatchId");
    expect(cliTurn.dispatchPending).toBe(true);
    await expect(session.send(text("wait"))).rejects.toBeInstanceOf(BusyError);
    q.emit(assistant("delivery", [], { user_message_uuids: [turnId] }));
    const started = await next("turn.started");
    expect(started).toMatchObject({ dispatchId: turnId, kind: "fabric", echoed: [turnId] });
    expect(started.turnId).not.toBe(cliTurn.turnId);
    await expect(session.send(text("still running"))).rejects.toBeInstanceOf(BusyError);
    q.emit(result());
    expect(await next("turn.completed")).toMatchObject({ turnId: started.turnId, dispatchId: turnId, kind: "fabric" });
    await session.send(text("next"));
    await vi.waitFor(() => expect(q.inputs).toHaveLength(2));
  });

  it("refuses sends during autonomous work without putting them in the input queue", async () => {
    const { session, q, next } = setup();
    q.emit(assistant("cli", []));
    expect(await next("turn.started")).toMatchObject({ kind: "other", echoed: [], folded: [] });
    await expect(session.send(text("wait"))).rejects.toBeInstanceOf(BusyError);
    q.emit(result());
    expect(await next("turn.completed")).toMatchObject({ kind: "other" });
    expect(q.inputs).toHaveLength(0);
  });

  it("uses the result to account for a private steer consumed after the first frame", async () => {
    const { session, q, next } = setup();
    const { turnId } = await session.send(text("dispatch"), fabric);
    q.emit(assistant("a", [{ type: "text", text: "working" }], { user_message_uuid: turnId }));
    await next("item.completed"); // dispatch
    await next("item.completed"); // first reply
    const steer = await session.steer(text("change of plan"));
    q.emit(result({ user_message_uuids: [turnId, steer] }));
    expect(await next("turn.completed")).toMatchObject({ kind: "mixed", dispatchId: turnId, echoed: [turnId, steer] });
    await session.send(text("next"));
  });

  it("accounts for a waiting dispatch whose only reply is an error result", async () => {
    const { session, q, next } = setup();
    const { turnId } = await session.send(text("dispatch"), fabric);
    q.emit(assistant("cli", []), result());
    await next("turn.completed");
    q.emit(result({ user_message_uuid: turnId, subtype: "error_during_execution", is_error: true, errors: ["failed"] }));
    const ended = await next("turn.completed");
    expect(ended).toMatchObject({ outcome: "failed", kind: "other", echoed: [turnId], folded: [turnId] });
    expect(ended).not.toHaveProperty("dispatchId");
    await session.send(text("retry"));
  });
});

describe("Claude team interrupts", () => {
  it("keeps only pushed survivors and leaves a surviving steer's own turn unbound", async () => {
    const { session, q, next } = setup();
    await session.send(text("dispatch"), fabric);
    await session.steer(text("consumed"));
    const survivor = await session.steer(text("survives"), fabric);
    assert(typeof survivor === "string");
    q.interruptReceipt = { still_queued: ["cron", survivor, "auto-resume"] };
    expect(await session.interrupt()).toEqual({ stillQueued: [survivor] });
    q.emit(result());
    expect(await next("turn.completed")).toMatchObject({ outcome: "interrupted" });
    await expect(session.send(text("wait"))).rejects.toBeInstanceOf(BusyError);
    q.emit(assistant("survivor", [], { user_message_uuid: survivor }));
    expect(await next("turn.started")).toMatchObject({ kind: "other", echoed: [survivor] });
    q.interruptReceipt = { still_queued: [] };
    await session.interrupt();
    q.emit(result());
    expect(await next("turn.completed")).toMatchObject({ kind: "other", outcome: "interrupted", folded: [] });
    await session.send(text("next"));
  });

  it("retains unechoed uuids when an older CLI omits the receipt", async () => {
    const { session, q, next } = setup();
    const { turnId } = await session.send(text("dispatch"), fabric);
    q.interruptReceipt = undefined;
    await expect(session.interrupt()).rejects.toThrow("did not confirm which messages are still queued");
    q.emit(result());
    await next("turn.completed");
    await expect(session.send(text("wait"))).rejects.toBeInstanceOf(BusyError);
    q.emit(assistant("later", [], { user_message_uuid: turnId }), result());
    expect(await next("turn.completed")).toMatchObject({ kind: "fabric", dispatchId: turnId });
    await session.send(text("next"));
  });

  it("stays busy through a late receipt and never re-adds a survivor that already echoed", async () => {
    const { session, q, next } = setup();
    const { turnId } = await session.send(text("dispatch"), fabric);
    const survivor = await session.steer(text("survives"));
    assert(typeof survivor === "string");
    let deliver!: (receipt: { still_queued: string[] }) => void;
    q.interruptReceipt = new Promise((resolve) => { deliver = resolve; });
    const interrupted = session.interrupt();
    q.emit(assistant("a", [], { user_message_uuid: turnId }), result(), assistant("b", [], { user_message_uuid: survivor }), result());
    await next("turn.completed");
    await next("turn.completed");
    await expect(session.send(text("wait for receipt"))).rejects.toBeInstanceOf(BusyError);
    deliver({ still_queued: [survivor, "cron"] });
    expect(await interrupted).toEqual({ stillQueued: [survivor] });
    await session.send(text("next"));
  });

  it("clears expectations on a crash and ignores its stale interrupt receipt", async () => {
    const { session, fake, q, next } = setup();
    await session.send(text("unanswered"), fabric);
    const steer = await session.steer(text("also unanswered"));
    assert(typeof steer === "string");
    let deliver!: (receipt: { still_queued: string[] }) => void;
    q.interruptReceipt = new Promise((resolve) => { deliver = resolve; });
    const interrupted = session.interrupt();
    q.end(new Error("CLI exited"));
    expect(await next("turn.completed")).toMatchObject({ outcome: "failed", kind: "other", echoed: [] });
    await expect(session.send(text("wait for interrupt"))).rejects.toBeInstanceOf(BusyError);
    deliver({ still_queued: [steer] });
    expect(await interrupted).toBeUndefined();
    const { turnId } = await session.send(text("retry"), fabric);
    expect(fake.queries).toHaveLength(2);
    expect(fake.last().options.resume).toBe(q.options.sessionId);
    fake.last().emit(assistant("new", [], { user_message_uuid: turnId }), result());
    expect(await next("turn.completed")).toMatchObject({ dispatchId: turnId, kind: "fabric" });
  });
});
