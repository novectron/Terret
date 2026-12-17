import { interrupt } from "../src/session-input.ts";
import { setRateLimits } from "../src/session-rate-limit.ts";
import { removeTeamMember } from "../src/session-team.ts";
import * as sessionOpsRestart from "../src/restart-recovery.ts";
import * as sessionOpsCreation from "../src/session-create.ts";
import * as sessionOpsInput from "../src/session-input.ts";
import * as sessionOpsTranscript from "../src/session-transcript.ts";
import * as sessionOpsConfig from "../src/session-config.ts";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { result } from "../../../packages/harness-claude/test/fake-query.ts";
import { turn, userMessage } from "../../../packages/harness-codex/test/fake-codex.ts";
import { draft, folder, setup, text } from "./fabric-fixture.ts";

type Fixture = ReturnType<typeof setup>;
const harnesses = ["claude", "codex"] as const;
type Provider = typeof harnesses[number];

function starts(f: Fixture, harness: Provider) {
  if (harness === "codex") return f.rpc.calls("turn/start").map(p => p.input[0].text);
  return (f.sdk.queries.at(-1)?.inputs ?? []).filter(m => !m.priority).map(m => {
    const content = m.message.content;
    return Array.isArray(content) ? content.flatMap(p => p.type === "text" ? [p.text] : []).at(-1) : content;
  });
}

function complete(f: Fixture, harness: Provider, number: number) {
  if (harness === "claude") f.sdk.last().emit(result());
  else f.rpc.notify("turn/completed", { threadId: "thr_1", turn: turn(`turn_${number}`, "completed") });
}

function restoreNativeHistory(before: Fixture, after: Fixture, harness: Provider) {
  if (harness === "claude") {
    // Each restart reads its immediate predecessor, even if that instance also resumed.
    if (vi.isMockFunction(before.claude.history.read)) before.claude.history.read.mockRestore();
    vi.spyOn(after.claude.history, "read").mockImplementation(before.claude.history.read);
  }
  else vi.spyOn(after.codex.history, "read").mockImplementation(async () => ({ items: [],
    turnIds: new Set(before.rpc.calls("turn/start").map((_, i) => `turn_${i + 1}`)),
  }));
}

async function recoverSignedIn(f: Fixture, harness: Provider, before: Fixture) {
  const probe = await f[harness].probe();
  vi.mocked(f[harness].probe).mockResolvedValue({ ...probe, auth: { ...probe.auth, state: "signed-in" } });
  restoreNativeHistory(before, f, harness);
  await sessionOpsRestart.recoverTeamQueue(f.sessions, true);
}

it.each(harnesses)("dispatches solo %s inputs in order and promotes a selected message into the current turn", async harness => {
  const f = setup();
  f.rpc.on("turn/steer", p => ({ turnId: p.expectedTurnId }));
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, harness, { ...draft, planMode: true }, { input: text("start") });
  await Promise.all(["first", "second", "send now"].map(value => sessionOpsInput.send(f.sessions, id, text(value))));
  const rows = f.repos.queue.queuedItems(id);
  expect(rows.map(row => row.input)).toEqual(["first", "second", "send now"].map(text));
  expect(f.queue.listMessages(id)).toEqual(rows.map(({ id, input }) => ({ id, input, held: false })));
  const chosen = rows[2]!.id;
  expect(await f.queue.sendNow(id, chosen)).toEqual({ status: "accepted" });
  if (harness === "claude") {
    expect(f.sdk.last().inputs[1]).toMatchObject({ priority: "next", message: { content: text("send now") } });
    expect(f.sdk.last().options.permissionMode).toBe("plan");
  } else {
    expect(f.rpc.calls("turn/steer")).toMatchObject([{ expectedTurnId: "turn_1", input: [{ type: "text", text: "send now" }] }]);
  }
  expect(sessionOpsTranscript.subscribe(f.sessions, "test", id).view.settings.planMode).toBe(true);
  expect(f.queue.removeMessage(id, chosen)).toEqual({ status: "alreadySent" });
  expect(await f.queue.sendNow(id, chosen)).toEqual({ status: "alreadySent" });
  expect(starts(f, harness)).toEqual(["start"]);
  complete(f, harness, 1);
  await vi.waitFor(() => expect(starts(f, harness)).toEqual(["start", "first"]));
  complete(f, harness, 2);
  await vi.waitFor(() => expect(starts(f, harness)).toEqual(["start", "first", "second"]));
  expect(f.queue.listMessages(id)).toEqual([]);
});

it.each(harnesses)("carries a composer dispatch ID through the %s prompt echo", async harness => {
  const f = setup();
  const dispatchId = crypto.randomUUID();
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, harness, draft, { input: text("hello"), dispatchId });
  const view = () => sessionOpsTranscript.subscribe(f.sessions, "test", id).view;
  if (harness === "claude") {
    await vi.waitFor(() => expect(f.sdk.last().inputs[0]?.uuid).toBe(dispatchId));
  } else {
    await vi.waitFor(() => expect(f.rpc.calls("turn/start")[0]?.clientUserMessageId).toBe(dispatchId));
    f.rpc.echo("turn_1", f.rpc.calls("turn/start")[0]!);
  }
  await vi.waitFor(() => expect(view().items).toContainEqual(expect.objectContaining({ kind: "user_message", dispatchId, input: text("hello") })));
  expect(f.repos.items.listItems(id)).toContainEqual(expect.objectContaining({ kind: "user_message", dispatchId }));
});

it.each(harnesses)("preserves plain solo interrupts and interrupt-and-send for %s", async harness => {
  const f = setup();
  f.rpc.on("turn/interrupt", () => ({}));
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, harness, draft, { input: text("start") });
  await sessionOpsInput.send(f.sessions, id, text("discard on stop"));
  await interrupt(f.sessions, id);
  expect(f.queue.listMessages(id)).toEqual([]);
  complete(f, harness, 1);
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.sessions, "test", id).view.status).toBe("idle"));
  expect(starts(f, harness)).toEqual(["start"]);
  await sessionOpsInput.send(f.sessions, id, text("again"));
  await sessionOpsInput.send(f.sessions, id, text("discard on replace"));
  await sessionOpsInput.send(f.sessions, id, text("replacement"), "interrupt-and-send");
  expect(f.queue.listMessages(id).map(r => r.input)).toEqual([text("replacement")]);
  complete(f, harness, 2);
  await vi.waitFor(() => expect(starts(f, harness)).toEqual(["start", "again", "replacement"]));
  expect(harness === "claude" ? f.sdk.last().calls.filter(c => c.method === "interrupt") : f.rpc.calls("turn/interrupt")).toHaveLength(2);
  await expect(sessionOpsConfig.updateSettings(f.sessions, id, { planMode: true })).rejects.toThrow(/busy/i);
  complete(f, harness, 3);
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.sessions, "test", id).view.status).toBe("idle"));
  expect(await sessionOpsConfig.updateSettings(f.sessions, id, { planMode: true })).toMatchObject({ planMode: true });
});

it.each([
  { harness: "claude" as const, member: false }, { harness: "codex" as const, member: true },
])("holds recovered $harness rows (member $member) until an action releases them", async ({ harness, member }) => {
  const cwd = folder(), db = join(cwd, "queue.sqlite");
  const first = setup(cwd, db, () => !member);
  const id = member ? await first.member(harness, text("start")) :
    (await sessionOpsCreation.create(first.sessions, first.project.id, harness, draft, { input: text("start") })).id;
  for (const value of ["one", "cancel", "only this", "edit", "two"]) await sessionOpsInput.send(first.sessions, id, text(value));
  const rows = first.queue.listMessages(id);
  // A promotion that never reached the CLI before the crash also needs a fresh decision.
  first.repos.queue.promoteQueuedMessage(id, rows[4]!.id);
  await first.close();

  const f = setup(cwd, db, () => !member);
  restoreNativeHistory(first, f, harness);
  if (member) {
    f.queue.waitForRecovery();
    f.queue.record(id, { origin: "fabric", clientMessageId: "outbox-replay", input: text("team wake") });
    f.queue.wake(id);
    await new Promise(resolve => setImmediate(resolve));
    expect(f.rpc.connections).toBe(0);
  }
  await sessionOpsRestart.recoverTeamQueue(f.sessions);
  const heldRows = rows.map(row => ({ ...row, held: true }));
  expect(f.queue.listMessages(id)).toEqual(heldRows);
  expect(f.queue.removeMessage(id, rows[1]!.id).status).toBe("removed");
  expect(f.queue.removeMessage(id, rows[3]!.id)).toEqual({ status: "removed", input: text("edit") });
  expect(f.rpc.connections).toBe(0);
  expect(f.sdk.queries).toEqual([]);
  const sending = f.queue.sendNow(id, rows[2]!.id);
  expect(f.queue.listMessages(id)).toEqual([rows[2], heldRows[0], heldRows[4]]);
  expect(await sending).toEqual({ status: "accepted" });
  expect(starts(f, harness)).toEqual(["only this"]);
  complete(f, harness, 1);
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.sessions, "test", id).view.status).toBe("idle"));
  expect(f.queue.listMessages(id)).toEqual([heldRows[0], heldRows[4]]);
  await sessionOpsInput.send(f.sessions, id, text("newly typed"));
  expect(starts(f, harness)).toEqual(["only this", "one"]);
  expect(f.queue.listMessages(id)).toMatchObject([{ input: text("two"), held: false }, { input: text("newly typed"), held: false }]);
  complete(f, harness, 2);
  await vi.waitFor(() => expect(starts(f, harness)).toEqual(["only this", "one", "two"]));
  complete(f, harness, 3);
  await vi.waitFor(() => expect(starts(f, harness)).toEqual(["only this", "one", "two", "newly typed"]));
});

it("automatically resumes deferred input without releasing ordinary recovered rows in the same lane", async () => {
  const cwd = folder(), db = join(cwd, "queue.sqlite");
  const first = setup(cwd, db);
  const { id } = await sessionOpsCreation.create(first.sessions, first.project.id, "codex", draft, { input: text("start") });
  await sessionOpsInput.send(first.sessions, id, text("held"));
  first.queue.record(id, { limitDeferred: true, origin: "private", input: text("deferred") });
  first.queue.record(id, { limitDeferred: true, origin: "private", input: text("also deferred") });
  await first.close();
  const f = setup(cwd, db);
  restoreNativeHistory(first, f, "codex");
  await sessionOpsRestart.recoverTeamQueue(f.sessions);
  await vi.waitFor(() => expect(starts(f, "codex")).toEqual(["deferred"]));
  expect(f.queue.listMessages(id)).toMatchObject([{ input: text("held"), held: true }, { input: text("also deferred"), held: false }]);
  complete(f, "codex", 1);
  await vi.waitFor(() => expect(starts(f, "codex")).toEqual(["deferred", "also deferred"]));
  complete(f, "codex", 2);
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.sessions, "test", id).view.status).toBe("idle"));
  expect(f.queue.listMessages(id).map(r => r.input)).toEqual([text("held")]);
});

it.each([
  { harness: "claude" as const, member: false }, { harness: "codex" as const, member: false }, { harness: "codex" as const, member: true },
])("continues an interrupted $harness solo turn before its queue and spends the marker even if the continuation is interrupted (integrations-off member: $member)", async ({ harness, member }) => {
  const cwd = folder(), db = join(cwd, "queue.sqlite");
  const restart = async (before: Fixture) => {
    const f = setup(cwd, db, () => !member);
    await recoverSignedIn(f, harness, before);
    return f;
  };
  const prompt = "Continue where you left off. The app restarted.";
  const first = setup(cwd, db, () => !member);
  const id = member ? await first.member(harness, text("start")) : (await sessionOpsCreation.create(first.sessions, first.project.id, harness, draft, { input: text("start") })).id;
  await sessionOpsInput.send(first.sessions, id, text("one"));
  await sessionOpsInput.send(first.sessions, id, text("two"));
  first.repos.queue.promoteQueuedMessage(id, first.queue.listMessages(id)[1]!.id);
  await first.close();

  const second = await restart(first);
  await vi.waitFor(() => expect(starts(second, harness)).toEqual([prompt]));
  expect(second.queue.listMessages(id)).toMatchObject([{ input: text("one"), held: false }, { input: text("two"), held: false }]);
  complete(second, harness, 1);
  await vi.waitFor(() => expect(starts(second, harness)).toEqual([prompt, "one"]));
  complete(second, harness, 2);
  await vi.waitFor(() => expect(starts(second, harness)).toEqual([prompt, "one", "two"]));
  await second.close();

  // "two" is a new interrupted turn. Crash again while its continuation is still working.
  const third = await restart(second);
  await vi.waitFor(() => expect(starts(third, harness)).toEqual([prompt]));
  if (harness === "codex") third.rpc.notify("turn/started", { threadId: "thr_1", turn: turn("turn_1") });
  await sessionOpsInput.send(third.sessions, id, text("after the crash"));
  await third.close();
  const fourth = await restart(third);
  await vi.waitFor(() => expect(starts(fourth, harness)).toEqual(["after the crash"]));
});

it("keeps a pending restart prompt ahead of new input and never retries it after a lost native receipt", async () => {
  const cwd = folder(), db = join(cwd, "queue.sqlite"), first = setup(cwd, db);
  const { id } = await sessionOpsCreation.create(first.sessions, first.project.id, "codex", draft, { input: text("start") });
  setRateLimits(first.sessions, [id], null);
  await first.close();
  const second = setup(cwd, db);
  await recoverSignedIn(second, "codex", first);
  await sessionOpsInput.send(second.sessions, id, text("new input"));
  expect(second.queue.nextQueueItem(id, true, null, false)?.input).toEqual(text("Continue where you left off. The app restarted."));

  // Restore exactly the last committed state of a crash between turn/start and its reply.
  const prompt = second.queue.nextQueueItem(id, true, null, false)!;
  second.repos.queue.updateQueueItem(prompt.id, { state: "dispatched", turnId: null });
  second.repos.sessions.updateSession(id, { rateLimitResetAt: 0 });
  await second.close();
  const third = setup(cwd, db);
  await recoverSignedIn(third, "codex", second);
  await vi.waitFor(() => expect(starts(third, "codex")).toEqual(["new input"]));
  expect(third.repos.queue.getQueueItem(prompt.id)?.state).toBe("failed");
});

it.each([false, true])("keeps a team's queued delivery on restart with solo continuation set to %s", async enabled => {
  const cwd = folder(), db = join(cwd, "queue.sqlite");
  const first = setup(cwd, db), id = await first.member("codex", text("team turn"));
  const start = first.rpc.calls("turn/start")[0];
  first.rpc.notify("turn/started", { threadId: "thr_1", turn: turn("turn_1", "inProgress", { items: [userMessage(start)] }) });
  await vi.waitFor(() => expect(first.repos.queue.queueItemForMessage(id, start.clientUserMessageId)?.state).toBe("bound"));
  await first.deliver(id, "from the team");
  // A chat can reopen with teams enabled after a solo restart marker was saved.
  first.repos.queue.markSoloTurn(id, "earlier-solo-turn");
  const queued = first.repos.queue.queuedItems(id).find(row => row.state === "queued")!;
  first.repos.queue.updateQueueItem(queued.id, { state: "dispatched" });
  await first.close();
  const second = setup(cwd, db);
  await sessionOpsRestart.recoverTeamQueue(second.sessions, enabled);
  await vi.waitFor(() => expect(starts(second, "codex")).toEqual(["from the team"]));
});

it("queues instruction-free compaction behind a busy solo turn", async () => {
  const f = setup();
  f.rpc.on("thread/compact/start", () => ({}));
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "codex", draft, { input: text("busy") });
  const start = f.rpc.calls("turn/start")[0];
  f.rpc.notify("turn/started", { threadId: "thr_1", turn: turn("turn_1", "inProgress", { items: [userMessage(start)] }) });
  await vi.waitFor(() => expect(f.sessions.view(f.sessions.entry(id)).activeTurnId).toBe("turn_1"));
  await sessionOpsInput.compact(f.sessions, id);
  expect(f.rpc.calls("thread/compact/start")).toHaveLength(0);
  expect(f.queue.listMessages(id)).toMatchObject([{ compact: {} }]);
  complete(f, "codex", 1);
  await vi.waitFor(() => expect(f.rpc.calls("thread/compact/start")).toHaveLength(1));
});

it("keeps the solo recovery hold when a menu command starts a turn", async () => {
  const cwd = folder(), db = join(cwd, "queue.sqlite");
  const first = setup(cwd, db);
  const { id } = await sessionOpsCreation.create(first.sessions, first.project.id, "claude", draft, { input: text("start") });
  await sessionOpsInput.send(first.sessions, id, text("held"));
  await first.close();
  const f = setup(cwd, db);
  await sessionOpsRestart.recoverTeamQueue(f.sessions);
  await sessionOpsInput.compact(f.sessions, id);
  await sessionOpsInput.compact(f.sessions, id, "focus on the tests");
  expect(starts(f, "claude")).toEqual(["/compact"]);
  complete(f, "claude", 1);
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.sessions, "test", id).view.status).toBe("idle"));
  const [held, compact] = f.queue.listMessages(id);
  expect(held?.input).toEqual(text("held"));
  expect(compact).toMatchObject({ input: [], compact: { instructions: "focus on the tests" } });
  await f.queue.sendNow(id, compact!.id);
  expect(starts(f, "claude")).toEqual(["/compact", "/compact focus on the tests"]);
});

it("rechecks a queued row after an asynchronous checkpoint before handing it to the adapter", async () => {
  const f = setup();
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "claude", draft);
  let release!: () => void;
  const snapshot = vi.spyOn(f.sessions.checkpoints, "snapshot").mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve(null);
  }));
  const sending = sessionOpsInput.send(f.sessions, id, text("edit before dispatch"));
  await vi.waitFor(() => expect(snapshot).toHaveBeenCalled());
  // A row being started is no longer listed as waiting, but it can still be withdrawn until the CLI has it.
  expect(f.queue.listMessages(id)).toEqual([]);
  const [row] = f.repos.queue.queuedMessages(id, false);
  expect(f.queue.removeMessage(id, row!.id)).toEqual({ status: "removed", input: text("edit before dispatch") });
  release();
  expect(await sending).toEqual({ turnId: null });
  expect(f.sdk.last().inputs).toEqual([]);
});

it("returns alreadySent while a dispatch is waiting for its native receipt", async () => {
  const f = setup();
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "codex", draft, { input: text("start") });
  await sessionOpsInput.send(f.sessions, id, text("in flight"));
  const [row] = f.queue.listMessages(id);
  let reply!: () => void;
  const receipt = new Promise(resolve => { reply = () => resolve({ turn: turn("turn_2") }); });
  f.rpc.on("turn/start", () => receipt);
  complete(f, "codex", 1);
  try {
    await vi.waitFor(() => expect(f.repos.queue.getQueueItem(row!.id)?.state).toBe("dispatched"));
    expect(f.queue.removeMessage(id, row!.id)).toEqual({ status: "alreadySent" });
    expect(f.queue.listMessages(id)).toEqual([]);
  } finally { reply(); }
  await vi.waitFor(() => expect(f.repos.queue.getQueueItem(row!.id)?.state).toBe("done"));
});

it("sends the chosen Codex row next if its native steer target has just ended", async () => {
  const f = setup();
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "codex", draft, { input: text("start") });
  await sessionOpsInput.send(f.sessions, id, text("later"));
  await sessionOpsInput.send(f.sessions, id, text("chosen"));
  const chosen = f.queue.listMessages(id)[1]!;
  f.rpc.on("turn/steer", () => { throw Object.assign(new Error("no active turn to steer"), { code: -32600 }); });
  expect(await f.queue.sendNow(id, chosen.id)).toEqual({ status: "accepted" });
  expect(f.queue.listMessages(id)[0]).toEqual(chosen);
  complete(f, "codex", 1);
  await vi.waitFor(() => expect(starts(f, "codex")).toEqual(["start", "chosen"]));
  expect(f.repos.queue.getQueueItem(chosen.id)).toMatchObject({ mode: "queue", state: "done", turnId: "turn_2" });
});

it("reports a missing queued attachment and continues with the next Claude message", async () => {
  const f = setup();
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "claude", draft, { input: text("start") });
  await sessionOpsInput.send(f.sessions, id, [{ type: "image", path: join(f.project.path, "missing.png") }]);
  await sessionOpsInput.send(f.sessions, id, text("next"));
  complete(f, "claude", 1);
  await vi.waitFor(() => expect(starts(f, "claude")).toEqual(["start", "next"]));
  expect(sessionOpsTranscript.subscribe(f.sessions, "test", id).view.items).toContainEqual(expect.objectContaining({
    kind: "error", message: expect.stringContaining("missing.png"),
  }));
});

it("keeps ordinary queued inputs when an integrations-off member leaves its team", async () => {
  const f = setup(folder(), ":memory:", () => false);
  const id = await f.member("claude", text("start"));
  await sessionOpsInput.send(f.sessions, id, text("still mine"));
  await removeTeamMember(f.sessions, id);
  expect(f.queue.listMessages(id).map(r => r.input)).toEqual([text("still mine")]);
  complete(f, "claude", 1);
  await vi.waitFor(() => expect(starts(f, "claude")).toEqual(["start", "still mine"]));
});

it("only offers team members' private messages for editing and cancellation", async () => {
  const f = setup(), id = await f.member("claude", text("start"));
  await f.deliver(id, "team delivery");
  await sessionOpsInput.send(f.sessions, id, text("edit"));
  await sessionOpsInput.send(f.sessions, id, text("cancel"));
  const [edit, cancel] = f.queue.listMessages(id);
  expect([edit?.input, cancel?.input]).toEqual(["edit", "cancel"].map(text));
  expect([edit?.held, cancel?.held]).toEqual([false, false]);
  await expect(f.queue.sendNow(id, edit!.id)).rejects.toThrow(/solo/);
  expect(f.queue.removeMessage(id, edit!.id)).toEqual({ status: "removed", input: text("edit") });
  expect(f.queue.removeMessage(id, cancel!.id).status).toBe("removed");
  const [fabric] = f.repos.queue.queuedItems(id);
  expect(f.queue.removeMessage(id, fabric!.id)).toEqual({ status: "notQueued" });
  f.finish(f.sdk.last().inputs[0]!.uuid!);
  await vi.waitFor(() => expect(f.sdk.last().inputs[1]?.message.content).toEqual(text("team delivery")));
});
