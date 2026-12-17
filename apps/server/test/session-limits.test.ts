import * as sessionOpsCreation from "../src/session-create.ts";
import * as sessionOpsInput from "../src/session-input.ts";
import * as sessionOpsTranscript from "../src/session-transcript.ts";
import * as sessionOpsRestart from "../src/restart-recovery.ts";
import * as sessionOpsSessionTeam from "../src/session-rate-limit.ts";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { assistant, result } from "../../../packages/harness-claude/test/fake-query.ts";
import { turn } from "../../../packages/harness-codex/test/fake-codex.ts";
import { draft, folder, setup, text } from "./fabric-fixture.ts";

function resetTime() {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  onTestFinished(() => { vi.useRealTimers(); });
  return (Math.ceil(Date.now() / 1000) + 3600) * 1000;
}

it("keeps ordinary queued Claude input across a structured denial, then continues the cut-off turn once", async () => {
  const resetAt = resetTime();
  const f = setup(folder(), ":memory:", () => false);
  const { id, autoResume } = await sessionOpsCreation.create(f.sessions, f.project.id, "claude", draft, { input: text("start") });
  expect(autoResume).toBe(true);
  expect(await sessionOpsInput.send(f.sessions, id, text("already queued"))).toEqual({ turnId: null });
  const q = f.sdk.last();
  q.emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: resetAt / 1000 } },
    assistant("error", [], { error: "rate_limit" }), result({ is_error: true, result: "Request failed" }));
  await vi.waitFor(() => expect(f.repos.sessions.getSession(id)?.rateLimitResetAt).toBe(resetAt));
  const inputs = () => q.inputs.map(i => i.message.content);
  expect(inputs()).toEqual([text("start")]);
  await vi.advanceTimersByTimeAsync(resetAt - Date.now());
  await vi.waitFor(() => expect(inputs()).toEqual([text("start"), text("already queued")]));
  f.finish(q.inputs[1]!.uuid!);
  await vi.waitFor(() => expect(inputs()[2]).toEqual(text("Continue where you left off.")));
  f.finish(q.inputs[2]!.uuid!);
  q.emit({ type: "rate_limit_event", rate_limit_info: { utilization: .2, rateLimitType: "five_hour" } });
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.sessions, "test", id).summary.status).toBe("idle"));
  expect(inputs()).toHaveLength(3);
});

it("replaces a cut-off Codex turn's continuation with a newer private message and recovers the queue after restart", async () => {
  const resetAt = resetTime(), cwd = folder(), db = join(cwd, "store.sqlite");
  const f = setup(cwd, db);
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "codex", draft, { input: text("start") });
  f.rpc.notify("account/rateLimits/updated", { rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: resetAt / 1000 } } });
  f.rpc.notify("turn/completed", { threadId: "thr_1", turn: turn("turn_1", "failed", {
    error: { codexErrorInfo: "usageLimitExceeded", message: "Request failed" },
  }) });
  await vi.waitFor(() => expect(f.repos.queue.queuedItems(id).map(row => row.input)).toEqual([text("Continue where you left off.")]));
  await sessionOpsInput.steer(f.sessions, id, text("new direction"));
  expect(f.rpc.calls("turn/steer")).toHaveLength(0);
  expect(f.repos.queue.queuedItems(id).map(row => row.input)).toEqual([text("new direction")]);
  await f.close();
  const second = setup(cwd, db);
  await sessionOpsRestart.recoverTeamQueue(second.sessions);
  expect(sessionOpsTranscript.subscribe(second.sessions, "test", id).summary).toMatchObject({ autoResume: true, rateLimitResetAt: resetAt });
  expect(second.rpc.connections).toBe(0);
  await vi.advanceTimersByTimeAsync(resetAt - Date.now());
  await vi.waitFor(() => expect(second.rpc.calls("turn/start")).toHaveLength(1));
  expect(second.rpc.calls("turn/start")[0].input[0].text).toBe("new direction");
  expect(second.repos.queue.queuedItems(id)).toEqual([]);
});

it("keeps new input and native compaction behind a manual reset and ignores a replay of the original failure", async () => {
  const resetAt = resetTime();
  const f = setup();
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "codex", draft, { input: text("start") });
  sessionOpsSessionTeam.setAutoResume(f.sessions, id, false);
  const failure = { threadId: "thr_1", turn: turn("turn_1", "failed", {
    error: { codexErrorInfo: "rateLimitExceeded", message: "Request failed" },
  }) };
  f.rpc.on("thread/compact/start", () => ({}));
  f.rpc.notify("account/rateLimits/updated", { rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: resetAt / 1000 } } });
  f.rpc.notify("turn/completed", failure);
  await vi.waitFor(() => expect(f.repos.queue.queuedItems(id)).toHaveLength(1));
  await vi.advanceTimersByTimeAsync(resetAt - Date.now());
  expect(f.repos.sessions.getSession(id)?.limitResumeAt).toBe(resetAt);
  await sessionOpsInput.send(f.sessions, id, text("new direction"));
  await sessionOpsInput.compact(f.sessions, id);
  expect(f.rpc.calls("turn/start")).toHaveLength(1);
  expect(f.rpc.calls("thread/compact/start")).toHaveLength(0);
  sessionOpsSessionTeam.resumeAfterLimit(f.sessions, id, resetAt);
  await vi.waitFor(() => expect(f.rpc.calls("turn/start")).toHaveLength(2));
  expect(f.rpc.calls("turn/start")[1].input[0].text).toBe("new direction");
  f.rpc.notify("turn/completed", { threadId: "thr_1", turn: turn("turn_2", "completed") });
  await vi.waitFor(() => expect(f.rpc.calls("thread/compact/start")).toHaveLength(1));
  sessionOpsTranscript.subscribe(f.sessions, "test", id);
  f.rpc.notify("turn/completed", failure);
  await vi.waitFor(() => expect(f.events.some(e => e.type === "turn.completed" && e.turnId === "turn_1")).toBe(true));
  expect(f.repos.sessions.getSession(id)).toMatchObject({ rateLimitResetAt: 0, limitResumeAt: null });
  expect(f.repos.queue.queuedItems(id)).toEqual([]);
});

it("waits for fresh limit information if the resumed turn is denied with the same expired deadline", async () => {
  const resetAt = resetTime();
  const f = setup();
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "claude", draft, { input: text("start") });
  const q = f.sdk.last();
  const deny = () => q.emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: resetAt / 1000 } },
    result({ is_error: true, result: "Usage limit reached" }));
  deny();
  await vi.waitFor(() => expect(f.repos.sessions.getSession(id)?.rateLimitResetAt).toBe(resetAt));
  await vi.advanceTimersByTimeAsync(resetAt - Date.now());
  await vi.waitFor(() => expect(q.inputs).toHaveLength(2));
  deny();
  await vi.waitFor(() => expect(f.repos.sessions.getSession(id)?.rateLimitResetAt).toBeNull());
  await vi.advanceTimersByTimeAsync(1_000);
  expect(q.inputs).toHaveLength(2);
});
