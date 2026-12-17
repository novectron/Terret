import { probeHarness } from "../src/harness-registry.ts";
import * as scheduledInput from "../src/session-schedules.ts";
import * as sessionOpsCreation from "../src/session-create.ts";
import * as sessionOpsRestart from "../src/restart-recovery.ts";
import * as sessionOpsInput from "../src/session-input.ts";
import * as sessionOpsProjects from "../src/projects.ts";
import { join } from "node:path";
import { BusyError } from "@terret/harness-api";
import type { ScheduleSpec } from "@terret/protocol";
import { expect, it, vi } from "vitest";
import { turn, userMessage } from "../../../packages/harness-codex/test/fake-codex.ts";
import { folder, setup } from "./fabric-fixture.ts";
import { silentLogger } from "../src/log.ts";
import { Router } from "../src/router.ts";
import { Schedules } from "../src/schedules.ts";

const minute = 60_000;
const start = 1_800_000_000_000;
const specification = (target: ScheduleSpec["target"], intervalMinutes: number | null = 1): ScheduleSpec => ({
  target, title: "Check work", timezone: "Europe/Istanbul", at: start + minute, intervalMinutes, prompt: "Run the saved check",
});

function clock(f: ReturnType<typeof setup>, time = start) {
  let now = time;
  const service = new Schedules(f.repos, f.sessions, silentLogger, () => now);
  const repository = f.repos.schedules;
  const router = new Router();
  service.register(router);
  return { service, repository, router, save: (spec: ScheduleSpec) => service.save(spec, crypto.randomUUID(), true),
    advance: (to: number) => { now = to; },
    go: (to: number) => { now = to; service.tick(); } };
}

it.each(["claude", "codex"])("dispatches an existing %s chat once and records an overlapping due time", async harness => {
  const f = setup(), { service, repository, save, go } = clock(f);
  const session = await sessionOpsCreation.create(f.sessions, f.project.id, harness, {});
  const schedule = await save(specification({ sessionId: session.id }));
  const sent = () => harness === "claude" ? f.sdk.last().inputs : f.rpc.calls("turn/start");
  go(start + minute);
  await vi.waitFor(() => expect(sent()).toHaveLength(1), { timeout: 5_000 });
  go(start + 2 * minute);
  go(start + 2 * minute);
  expect(repository.history(schedule.id).map(run => run.state)).toEqual(["skipped", "running"]);
  expect(sent()).toHaveLength(1);
  if (harness === "codex") f.rpc.notify("turn/completed", { threadId: "thr_1", turn: turn("turn_1", "completed") });
  else f.finish(f.sdk.last().inputs[0]!.uuid!);
  await vi.waitFor(() => {
    go(start + 2 * minute);
    expect(repository.history(schedule.id).map(run => run.state)).toEqual(["skipped", "completed"]);
  });
  go(start + 3 * minute);
  await vi.waitFor(() => expect(sent()).toHaveLength(2));
  await service.stop();
});

it("opens a new chat in an added folder, persists its link, and recovers without replaying", async () => {
  const cwd = folder(), db = join(cwd, "schedules.sqlite"), first = setup(cwd, db);
  const { service, repository, save, go } = clock(first);
  const schedule = await save(specification({ projectId: first.project.id, harness: "codex" }));
  go(start + minute);
  await vi.waitFor(() => expect(first.rpc.calls("turn/start")).toHaveLength(1));
  await service.stop();
  const running = repository.history(schedule.id)[0]!;
  expect(running).toMatchObject({ state: "running", sessionId: first.sessions.listSessions()[0]!.id });
  await first.close();

  const next = setup(cwd, db);
  vi.mocked(next.codex.probe).mockResolvedValue({ ...await next.codex.probe(), auth: { state: "signed-in", account: null, detail: null } });
  const restarted = clock(next, start + 3 * minute + 2000);
  restarted.service.recover();
  await sessionOpsRestart.recoverTeamQueue(next.sessions, true);
  expect(next.repos.queue.queuedItems(running.sessionId!)).toEqual([]);
  expect(restarted.repository.get(schedule.id)).toMatchObject({ timezone: "Europe/Istanbul", nextDue: start + 4 * minute });
  expect(restarted.repository.history(schedule.id).map(run => [run.due, run.state])).toEqual([
    [start + 3 * minute, "missed"], [start + 2 * minute, "missed"], [start + minute, "interrupted"],
  ]);
  expect(next.rpc.calls("turn/start")).toEqual([]);
  restarted.go(start + 4 * minute);
  await vi.waitFor(() => expect(next.rpc.calls("turn/start")).toHaveLength(1));
  await restarted.service.stop();
});

it("records a scheduled Codex turn that finished in native history before restart", async () => {
  const cwd = folder(), db = join(cwd, "schedules.sqlite"), first = setup(cwd, db);
  const { service, repository, save, go } = clock(first);
  const schedule = await save(specification({ projectId: first.project.id, harness: "codex" }));
  go(start + minute);
  await vi.waitFor(() => expect(first.rpc.calls("turn/start")).toHaveLength(1));
  const send = first.rpc.calls("turn/start")[0];
  first.rpc.notify("turn/started", { threadId: send.threadId, turn: turn("turn_1") });
  const { sessionId } = repository.history(schedule.id)[0]!;
  await vi.waitFor(() => expect(first.repos.queue.interruptedTurns()).toContainEqual({ sessionId, turnId: "turn_1" }));
  await service.stop();
  await first.close();

  const next = setup(cwd, db);
  const native = turn("turn_1", "completed", { items: [userMessage(send),
    { type: "agentMessage", id: "answer", phase: "final_answer", text: "Scheduled result" },
  ] });
  next.rpc.rollout(cwd, () => [native]);
  const restarted = clock(next, start + minute + 2000);
  next.queue.waitForRecovery();
  await sessionOpsRestart.recoverTeamQueue(next.sessions, true, () => restarted.service.recover());
  expect(restarted.repository.history(schedule.id)[0]).toMatchObject({ state: "completed", turnId: "turn_1" });
  expect(next.repos.items.listItems(sessionId!)).toEqual(expect.arrayContaining([expect.objectContaining({ text: "Scheduled result" })]));
  expect(next.rpc.calls("turn/start")).toEqual([]);
});

it.each(["running", "queued"])("retires a scheduled run with a %s native follow-up on restart", async followUp => {
  const cwd = folder(), db = join(cwd, "schedules.sqlite"), first = setup(cwd, db);
  const { service, repository, save, go } = clock(first);
  const { id } = await save(specification({ projectId: first.project.id, harness: "codex" }));
  go(start + minute);
  await vi.waitFor(() => expect(first.rpc.calls("turn/start")).toHaveLength(1));
  first.rpc.notify("turn/started", { threadId: "thr_1", turn: turn("turn_1") });
  await vi.waitFor(() => expect(first.sessions.activeSessions()[0]?.turnId).toBe("turn_1"));
  const { sessionId } = repository.history(id)[0]!;
  first.rpc.notify("turn/completed", { threadId: "thr_1", turn: turn("turn_1", "completed") });
  first.rpc.notify("turn/started", { threadId: "thr_1", turn: turn("follow-up") });
  await vi.waitFor(() => expect(first.sessions.activeSessions()[0]?.turnId).toBe("follow-up"));
  if (followUp === "queued") {
    first.rpc.notify("turn/completed", { threadId: "thr_1", turn: turn("follow-up", "interrupted") });
    await vi.waitFor(() => expect(first.repos.items.listTurnCompletions(sessionId!)?.["follow-up"]).toBeDefined());
    first.queue.record(sessionId!, { origin: "other", resumeOf: "follow-up", limitDeferred: true,
      input: [{ type: "text", text: "Continue the native follow-up" }] });
  }
  await service.stop();
  await first.close();

  const next = setup(cwd, db);
  vi.mocked(next.codex.probe).mockResolvedValue({ ...await next.codex.probe(), auth: { state: "signed-in", account: null, detail: null } });
  const restarted = clock(next, start + minute + 2000);
  restarted.service.recover();
  expect(restarted.repository.history(id)[0]).toMatchObject({ state: "interrupted", turnId: "turn_1" });
  expect(next.repos.queue.recoverySessionIds()).not.toContain(sessionId);
  await sessionOpsRestart.recoverTeamQueue(next.sessions, true);
  expect(next.repos.queue.queuedItems(sessionId!)).toEqual([]);
  expect(next.rpc.calls("turn/start")).toEqual([]);
});

it.each(["running", "queued"])("recovers a %s continuation for the user prompt after a scheduled turn", async continuation => {
  const cwd = folder(), db = join(cwd, "schedules.sqlite"), first = setup(cwd, db);
  const { service, repository, save, go } = clock(first);
  const { id } = await save(specification({ projectId: first.project.id, harness: "codex" }));
  go(start + minute);
  await vi.waitFor(() => expect(first.rpc.calls("turn/start")).toHaveLength(1));
  const sessionId = repository.history(id)[0]!.sessionId!;
  first.rpc.notify("turn/started", { threadId: "thr_1", turn: turn("turn_1") });
  await vi.waitFor(() => expect(first.sessions.activeSessions()[0]?.turnId).toBe("turn_1"));
  expect(first.repos.queue.getQueueItem(repository.history(id)[0]!.queueId!)).toMatchObject({ scheduled: true });
  await expect(sessionOpsInput.send(first.sessions, sessionId, [{ type: "text", text: "User follow-up" }], "queue"))
    .resolves.toEqual({ turnId: null });
  first.rpc.notify("turn/completed", { threadId: "thr_1", turn: turn("turn_1", "completed") });
  await vi.waitFor(() => expect(first.rpc.calls("turn/start")).toMatchObject([
    { input: [{ text: "Run the saved check" }] }, { input: [{ text: "User follow-up" }] },
  ]));
  first.rpc.notify("turn/started", { threadId: "thr_1", turn: turn("turn_2") });
  await vi.waitFor(() => expect(first.sessions.activeSessions()[0]?.turnId).toBe("turn_2"));
  const restartPrompt = "Continue where you left off. The app restarted.";
  if (continuation === "queued") {
    first.rpc.notify("turn/completed", { threadId: "thr_1", turn: turn("turn_2", "interrupted") });
    await vi.waitFor(() => expect(first.repos.items.listTurnCompletions(sessionId)?.turn_2).toBeDefined());
    first.queue.record(sessionId, { origin: "other", resumeOf: "turn_2",
      input: [{ type: "text", text: restartPrompt }] });
  }
  await service.stop();
  await first.close();

  const next = setup(cwd, db);
  vi.mocked(next.codex.probe).mockResolvedValue({ ...await next.codex.probe(), auth: { state: "signed-in", account: null, detail: null } });
  const restarted = clock(next, start + minute + 2000);
  restarted.service.recover();
  expect(next.repos.queue.recoverySessionIds()).toContain(sessionId);
  expect(restarted.repository.history(id)[0]).toMatchObject({ state: "completed", turnId: "turn_1" });
  next.rpc.rollout(cwd, () => [turn("turn_2")]);
  await sessionOpsRestart.recoverTeamQueue(next.sessions, true);
  await vi.waitFor(() => expect(next.rpc.calls("turn/start")).toMatchObject([
    { input: [{ text: restartPrompt }] },
  ]));
  const resumed = next.repos.queue.inputReceipt(sessionId, next.rpc.calls("turn/start")[0].clientUserMessageId);
  expect(resumed?.resumeOf).toBe("turn_2");
});

it.each([1, null])("sends after a healthy probe crosses the scheduler tick (interval %s)", async interval => {
  const f = setup(), { service, repository, save, go, advance } = clock(f);
  const session = await sessionOpsCreation.create(f.sessions, f.project.id, "codex", {});
  const { id } = await save(specification({ sessionId: session.id }, interval));
  const probe = await f.codex.probe();
  let release!: (value: typeof probe) => void;
  vi.mocked(f.codex.probe).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  go(start + minute + 950);
  advance(start + minute + 1050);
  release(probe);

  await vi.waitFor(() => expect(f.rpc.calls("turn/start")).toHaveLength(1));
  expect(repository.history(id)[0]).toMatchObject({ state: "running" });
  await service.stop();
});

it.each(["the next due time arrives", "a later tick records an overlap", "Quit starts"])("skips a pending probe when %s", async problem => {
  const f = setup(), { service, repository, save, go, advance } = clock(f);
  const session = await sessionOpsCreation.create(f.sessions, f.project.id, "codex", {});
  const { id } = await save(specification({ sessionId: session.id }));
  const probe = await f.codex.probe();
  let release!: (value: typeof probe) => void;
  vi.mocked(f.codex.probe).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const send = vi.spyOn(scheduledInput, "sendScheduled");
  go(start + minute);
  expect(repository.history(id)[0]).toMatchObject({ state: "running" });

  const quitting = problem === "Quit starts" ? service.stop() : undefined;
  if (problem === "the next due time arrives") advance(start + 2 * minute);
  if (problem === "a later tick records an overlap") {
    go(start + 3 * minute);
    expect(repository.history(id)[0]).toMatchObject({ state: "skipped", detail: "A previous run is still in progress." });
  }
  release(probe);
  await quitting;
  const original = () => repository.history(id).find(run => run.due === start + minute);
  await vi.waitFor(() => expect(original()).toMatchObject({ state: "skipped",
    detail: quitting ? expect.stringMatching(/shutting down/i) : expect.stringMatching(/expired/i) }));
  expect(send).not.toHaveBeenCalled();
  expect(f.rpc.calls("turn/start")).toEqual([]);
  await service.stop();
});

it("expires a pending probe at the edited schedule's next run", async () => {
  const f = setup(), { service, repository, save, advance } = clock(f);
  const session = await sessionOpsCreation.create(f.sessions, f.project.id, "codex", {});
  const hourly = specification({ sessionId: session.id }, 60);
  const { id } = await save(hourly);
  const probe = await f.codex.probe();
  let release!: (value: typeof probe) => void;
  vi.mocked(f.codex.probe).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  advance(start + minute);
  service.tick();
  expect(repository.history(id)[0]).toMatchObject({ state: "running" });

  await service.save({ ...hourly, intervalMinutes: 1 }, id);
  advance(start + 2 * minute + 1);
  release(probe);
  await vi.waitFor(() => expect(repository.history(id).find(run => run.due === start + minute))
    .toMatchObject({ state: "skipped", detail: expect.stringMatching(/expired/i) }));
  expect(f.rpc.calls("turn/start")).toEqual([]);
  await service.stop();
});

it("records a skipped occurrence when a pending probe outlasts Quit", async () => {
  const f = setup(), { service, repository, save, go } = clock(f);
  const session = await sessionOpsCreation.create(f.sessions, f.project.id, "codex", {});
  const { id } = await save(specification({ sessionId: session.id }));
  const probe = await f.codex.probe();
  let release: ((value: typeof probe) => void) | undefined;
  vi.mocked(f.codex.probe).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const send = vi.spyOn(scheduledInput, "sendScheduled");
  vi.useFakeTimers();
  try {
    go(start + minute);
    const stopping = service.stop();
    await vi.advanceTimersByTimeAsync(1000);
    await stopping;
    expect(repository.history(id)[0]).toMatchObject({ state: "skipped", detail: "Terret is shutting down." });
    release?.(probe);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).not.toHaveBeenCalled();
  } finally {
    release?.(probe);
    vi.useRealTimers();
  }
});

it("skips an unavailable CLI without leaving a prompt to deliver when it returns", async () => {
  const f = setup(), { service, repository, router, save, go } = clock(f);
  const session = await sessionOpsCreation.create(f.sessions, f.project.id, "codex", {});
  const { id } = await save(specification({ sessionId: session.id }));
  const probe = await f.codex.probe();
  vi.mocked(f.codex.probe).mockResolvedValue({ ...probe, installed: false, version: null });
  await probeHarness(f.sessions, "codex");
  go(start + minute);
  await vi.waitFor(() => expect(repository.history(id)[0]).toMatchObject({ state: "skipped", detail: expect.stringMatching(/CLI.*unavailable/i) }));
  expect(f.repos.queue.queuedItems(session.id)).toEqual([]);
  await expect(router.dispatch("schedules.delete", { id }, { clientId: "test" })).resolves.toEqual({ ok: true });
  vi.mocked(f.codex.probe).mockResolvedValue(probe);
  await service.stop();
  expect(f.rpc.calls("turn/start")).toEqual([]);
  const next = clock(f, start + minute);
  await next.save(specification({ sessionId: session.id }));
  next.go(start + minute);
  await vi.waitFor(() => expect(f.rpc.calls("turn/start")).toHaveLength(1));
  await next.service.stop();
});

it("drops a scheduled prompt when a CLI becomes busy during dispatch", async () => {
  const f = setup(), { service, repository, go, save } = clock(f);
  const create = vi.spyOn(f.codex, "createSession");
  const session = await sessionOpsCreation.create(f.sessions, f.project.id, "codex", {});
  const send = vi.spyOn(await create.mock.results[0]!.value, "send").mockRejectedValueOnce(new BusyError());
  const { id } = await save(specification({ sessionId: session.id }));
  go(start + minute);
  await vi.waitFor(() => expect(repository.history(id)[0]).toMatchObject({ state: "skipped", detail: "The chat is busy." }));
  expect(send).toHaveBeenCalledOnce();
  expect(f.repos.queue.queuedItems(session.id)).toEqual([]);
  await sessionOpsInput.send(f.sessions, session.id, [{ type: "text", text: "Manual follow-up" }]);
  expect(f.rpc.calls("turn/start")).toMatchObject([{ input: [{ text: "Manual follow-up" }] }]);
  await service.stop();
});

it("holds a scheduled Claude chat while a non-ambient roster task is running", async () => {
  const f = setup(), { repository, service, save, go } = clock(f);
  const session = await sessionOpsCreation.create(f.sessions, f.project.id, "claude", {});
  const { id } = await save(specification({ sessionId: session.id }));
  f.sdk.last().emit({ type: "system", subtype: "background_tasks_changed", uuid: crypto.randomUUID(), session_id: "s",
    tasks: [{ task_id: "b123", description: "Watch build", task_type: "local_bash", ambient: false }] });
  await vi.waitFor(() => expect(f.sessions.activeSessions().flatMap(entry => entry.tasks)).toHaveLength(1));
  go(start + minute);
  await vi.waitFor(() => expect(repository.history(id)[0]).toMatchObject({ state: "skipped", detail: "The chat is busy." }));
  expect(f.sdk.last().inputs).toEqual([]);
  expect(f.claude.probe).not.toHaveBeenCalled();
  await service.stop();
});

it("gives a stalled scheduled send a deadline before shutdown", async () => {
  const f = setup(), { service, save, go } = clock(f);
  const session = await sessionOpsCreation.create(f.sessions, f.project.id, "codex", {});
  await save(specification({ sessionId: session.id }));
  f.rpc.on("turn/start", () => new Promise(() => {}));
  go(start + minute);
  await vi.waitFor(() => expect(f.rpc.calls("turn/start")).toHaveLength(1));
  vi.useFakeTimers();
  try {
    const stopped = vi.fn();
    const stopping = service.stop().then(stopped);
    await vi.advanceTimersByTimeAsync(2000);
    expect(stopped).toHaveBeenCalledOnce();
    await stopping;
  } finally {
    vi.useRealTimers();
    await f.close();
  }
});

it("returns the same schedule when creation is retried after its one-shot has fired", async () => {
  const f = setup(), { repository, router, go, service } = clock(f);
  const ctx = { clientId: "test" };
  const spec = specification({ projectId: f.project.id, harness: "codex" }, null);
  const params = { id: crypto.randomUUID(), create: true, spec };
  await router.dispatch("schedules.save", params, ctx);
  go(start + minute);
  await vi.waitFor(() => expect(f.rpc.calls("turn/start")).toHaveLength(1));
  await service.stop();
  expect(await router.dispatch("schedules.save", params, ctx)).toMatchObject({ id: params.id, nextDue: null });
  expect(repository.list()).toHaveLength(1);
  expect(f.rpc.calls("turn/start")).toHaveLength(1);
});

it("records all elapsed interval occurrences when resuming a paused schedule", async () => {
  const f = setup(), { service, repository, save, go } = clock(f);
  const { id } = await save(specification({ projectId: f.project.id, harness: "codex" }));
  service.pause(id, true);
  go(start + 3 * minute);
  expect(service.pause(id, false).nextDue).toBe(start + 4 * minute);
  expect(repository.history(id).map(run => [run.due, run.state, run.detail])).toEqual(
    [3, 2, 1].map(index => [start + index * minute, "missed", "The schedule was paused."]));
});

it("records a capped history and one summary in one catch-up transaction", async () => {
  const f = setup(), { repository, save, go } = clock(f);
  const { id } = await save(specification({ projectId: f.project.id, harness: "codex" }));
  const transactions = vi.spyOn(f.store, "transaction");
  go(start + 1000 * minute + 2000);
  expect(transactions).toHaveBeenCalledOnce();
  const recent = repository.history(id);
  expect(recent).toHaveLength(100);
  expect(recent.every(run => run.state === "missed")).toBe(true);
  expect(repository.history(id, recent.at(-1)!.due)).toMatchObject([{ state: "missed", detail: expect.stringContaining("900") }]);
  expect(repository.get(id)?.nextDue).toBe(start + 1001 * minute);
});

it("pauses, resumes, edits and deletes one-shots without replaying a paused due time", async () => {
  const f = setup(), { service, repository, router, save, go } = clock(f);
  const spec = specification({ projectId: f.project.id, harness: "claude" }, null);
  const { id } = await save(spec);
  service.pause(id, true);
  go(start + minute);
  expect(repository.history(id)).toEqual([]);
  go(start + 2 * minute);
  expect(service.pause(id, false).nextDue).toBeNull();
  expect(repository.history(id)[0]).toMatchObject({ state: "missed", detail: "The schedule was paused." });
  const next = start + 3 * minute;
  await service.save({ ...spec, at: next, prompt: "Edited prompt" }, id);
  go(next);
  await vi.waitFor(() => expect(f.sdk.last().inputs[0]?.message.content).toEqual([{ type: "text", text: "Edited prompt" }]));
  await service.stop();
  f.finish(f.sdk.last().inputs[0]!.uuid!);
  await vi.waitFor(() => expect(f.repos.items.listTurnCompletions(f.sessions.listSessions()[0]!.id)).toBeDefined());
  const recovered = clock(f, next);
  recovered.service.recover();
  expect(repository.history(id).map(run => run.state)).toEqual(["completed", "missed"]);
  expect(await router.dispatch("schedules.delete", { id }, { clientId: "test" })).toEqual({ ok: true });
  expect(repository.get(id)).toBeUndefined();
  expect(repository.history(id)).toEqual([]);
});

it("refuses an unadded folder and rechecks a removed folder at dispatch", async () => {
  const f = setup(), { service, repository, save, go } = clock(f);
  const unadded = folder();
  f.repos.projects.insertProject({ id: "unadded", path: unadded, name: "Unadded", createdAt: 1 }, true);
  const spec = specification({ projectId: "unadded", harness: "codex" });
  await expect(save(spec)).rejects.toThrow("Trust and add");
  const project = sessionOpsProjects.addProject(f.sessions, unadded);
  const { id } = await save({ ...spec, target: { projectId: project.id, harness: "codex" } });
  f.repos.projects.deleteProject(project.id);
  go(start + minute);
  await vi.waitFor(() => expect(repository.history(id)[0]).toMatchObject({ state: "failed", detail: "Unknown project" }));
  await service.stop();
  expect(f.rpc.calls("thread/start")).toEqual([]);
});
