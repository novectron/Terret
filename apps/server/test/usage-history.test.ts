import * as sessionOpsCreation from "../src/session-create.ts";
import * as sessionOpsInput from "../src/session-input.ts";
import * as sessionOpsConfig from "../src/session-config.ts";
import * as sessionOpsTranscript from "../src/session-transcript.ts";
import * as sessionOpsRegistry from "../src/harness-registry.ts";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { assistant, result } from "../../../packages/harness-claude/test/fake-query.ts";
import { turn } from "../../../packages/harness-codex/test/fake-codex.ts";
import { draft, folder, setup, text } from "./fabric-fixture.ts";

it("keeps Claude result usage and the difference between reported costs across a server restart", async () => {
  const cwd = folder(), db = join(cwd, "store.sqlite");
  const f = setup(cwd, db);
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "claude", draft, { input: text("first") });
  const q = f.sdk.last();
  const usage = { input_tokens: 8, cache_read_input_tokens: 50, cache_creation_input_tokens: 12, output_tokens: 4 };
  q.emit(result({ total_cost_usd: 0.125, usage }));
  await vi.waitFor(() => expect(f.repos.usage.turns(id)).toHaveLength(1));
  const { turnId } = await sessionOpsInput.send(f.sessions, id, text("second"));
  q.emit(assistant("reply", [{ type: "text", text: "Second reply" }]), result({ total_cost_usd: 0.375, usage }));
  await vi.waitFor(() => expect(f.repos.usage.turns(id)).toHaveLength(2));
  await f.close();
  const next = setup(cwd, db);
  expect(next.repos.usage.turns(id)).toMatchObject([
    { turnId, costUsd: 0.25, inputTokens: 8, cachedInputTokens: 50, cacheWriteTokens: 12, outputTokens: 4, totalTokens: 74 },
    { costUsd: 0.125 },
  ]);
  expect(next.repos.usage.history({ harness: "claude" }).sessions).toMatchObject([{ key: id, turns: 2, costUsd: 0.375, totalTokens: 148 }]);
  expect(next.sdk.queries).toHaveLength(0);
  const nativeId = next.repos.sessions.getSession(id)!.nativeId!;
  next.sdk.transcripts.set(nativeId, f.sdk.transcripts.get(nativeId)!);
  const resumed = await sessionOpsInput.send(next.sessions, id, text("third"));
  next.sdk.last().emit(result({ total_cost_usd: 0.5, usage }));
  await vi.waitFor(() => expect(next.repos.usage.turns(id)[0]).toMatchObject({ turnId: resumed.turnId, costUsd: 0.125 }));
});

it("does not attribute earlier CLI spend to the first result after an unobserved Claude turn", async () => {
  const cwd = folder(), db = join(cwd, "store.sqlite"), f = setup(cwd, db);
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "claude", draft, { input: text("first") });
  f.sdk.last().emit(result({ total_cost_usd: 0.25 }));
  await vi.waitFor(() => expect(f.repos.usage.turns(id)).toHaveLength(1));
  const nativeId = f.repos.sessions.getSession(id)!.nativeId!;
  await f.close();
  const next = setup(cwd, db);
  next.sdk.transcripts.set(nativeId, [...f.sdk.transcripts.get(nativeId)!,
    { type: "user", parent_tool_use_id: null, uuid: "external", message: { content: "Sent in CLI" } }]);
  await sessionOpsInput.send(next.sessions, id, text("back in Terret"));
  next.sdk.last().emit(result({ total_cost_usd: 2 }));
  await vi.waitFor(() => expect(next.repos.usage.turns(id)).toHaveLength(2));
  expect(next.repos.usage.turns(id)[0]?.costUsd).toBeUndefined();
  await sessionOpsInput.send(next.sessions, id, text("next"));
  next.sdk.last().emit(result({ total_cost_usd: 2.125 }));
  await vi.waitFor(() => expect(next.repos.usage.turns(id)[0]?.costUsd).toBe(0.125));
});

it.each([0.625, 0.125])("handles Claude's first cost of %s after /clear", async afterClear => {
  const f = setup();
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "claude", draft, { input: text("first") });
  const q = f.sdk.last();
  q.emit(result({ total_cost_usd: 0.5 }), { type: "conversation_reset", new_conversation_id: "cleared", trigger: "clear" });
  await vi.waitFor(() => expect(f.repos.sessions.getSession(id)?.nativeId).toBe("cleared"));
  const second = await sessionOpsInput.send(f.sessions, id, text("second"));
  q.emit(result({ total_cost_usd: afterClear }));
  await vi.waitFor(() => expect(f.repos.usage.turns(id)[0]?.turnId).toBe(second.turnId));
  expect(f.repos.usage.turns(id)[0]?.costUsd).toBe(afterClear < 0.5 ? undefined : 0.125);
  const third = await sessionOpsInput.send(f.sessions, id, text("third"));
  q.emit(result({ total_cost_usd: afterClear + 0.25 }));
  await vi.waitFor(() => expect(f.repos.usage.turns(id)[0]).toMatchObject({ turnId: third.turnId, costUsd: 0.25 }));
});

it("counts a successful turn without counters and fills in a late reading only once", async () => {
  const cwd = folder(), f = setup(cwd, join(cwd, "store.sqlite"));
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "codex", draft, { input: text("first") });
  f.rpc.notify("turn/completed", { threadId: "thr_1", turn: turn("turn_1", "completed") });
  const history = () => f.repos.usage.history({}).sessions;
  await vi.waitFor(() => expect(history()).toMatchObject([{ key: id, turns: 1, totalTokens: null, costUsd: null }]));
  f.repos.usage.record(id, { turnId: "turn_1", costUsd: 0 });
  f.repos.usage.recordCompletion(id, "turn_1");
  expect(history()).toMatchObject([{ turns: 1, totalTokens: null, costUsd: 0 }]);
});

it("counts multiple Codex model calls once per turn and retains the counters after restart", async () => {
  const cwd = folder(), db = join(cwd, "store.sqlite"), f = setup(cwd, db);
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "codex", draft, { input: text("first") });
  const counts = (n: number) => ({ inputTokens: 20 * n, cachedInputTokens: 8 * n, cacheWriteInputTokens: n,
    outputTokens: 4 * n, reasoningOutputTokens: n, totalTokens: 24 * n });
  const notify = (turnId: string, last: number, total: number, threadId = "thr_1") =>
    f.rpc.notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: {
      last: counts(last), total: counts(total), modelContextWindow: 100_000,
    } });
  notify("turn_1", 1, 11);
  notify("turn_1", 2, 13);
  notify("turn_1", 2, 13);
  notify("turn_1", 20, 300, "child");
  f.rpc.notify("turn/completed", { threadId: "thr_1", turn: turn("turn_1", "completed") });
  await vi.waitFor(() => expect(f.repos.usage.turns(id)).toMatchObject([{ totalTokens: 72 }]));
  await sessionOpsInput.send(f.sessions, id, text("second"));
  notify("turn_2", 1, 14);
  f.rpc.notify("turn/completed", { threadId: "thr_1", turn: turn("turn_2", "completed") });
  await vi.waitFor(() => expect(f.repos.usage.turns(id)).toHaveLength(2));
  await f.close();
  const next = setup(cwd, db);
  expect(next.repos.usage.turns(id)).toMatchObject([{ turnId: "turn_2", totalTokens: 24 },
    { turnId: "turn_1", totalTokens: 72, inputTokens: 60, cachedInputTokens: 24, outputTokens: 12, reasoningTokens: 3 }]);
  expect(next.repos.usage.history({ harness: "codex" }).sessions).toMatchObject([{ key: id, turns: 2, totalTokens: 96, costUsd: null }]);
  next.rpc.on("mcpServerStatus/list", () => ({ data: [], nextCursor: null }));
  await sessionOpsConfig.mcpStatus(next.sessions, id);
  const report = (turnId: string) => next.rpc.notify("thread/tokenUsage/updated", { threadId: "thr_1", turnId,
    tokenUsage: { last: counts(1), total: counts(15), modelContextWindow: 100_000 } });
  report("turn_1");
  report("unobserved");
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(next.sessions, "test", id).view.usage?.totalTokens).toBe(360));
  expect(next.repos.usage.turns(id)).toMatchObject([{ turnId: "turn_2" }, { turnId: "turn_1", totalTokens: 72 }]);
  // Even a repeated start with fresh counters cannot replace the complete saved row.
  next.rpc.notify("turn/started", { threadId: "thr_1", turn: turn("turn_1") });
  report("turn_1");
  next.rpc.notify("turn/completed", { threadId: "thr_1", turn: turn("turn_1", "completed") });
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(next.sessions, "test", id).view.status).toBe("idle"));
  expect(next.repos.usage.turns(id)[1]).toMatchObject({ turnId: "turn_1", totalTokens: 72, inputTokens: 60 });
});

it("reads Codex account limits afresh without opening a thread", async () => {
  const f = setup();
  let usedPercent = 12;
  const reset = Math.floor(Date.now() / 1000) + 7200;
  f.rpc.on("account/rateLimits/read", () => ({ rateLimits: {
    primary: { usedPercent, windowDurationMins: 300, resetsAt: reset },
  } }));
  const before = Date.now();
  const first = await sessionOpsRegistry.readUsageLimits(f.sessions, "codex");
  expect(first).toMatchObject({ windows: [{ label: "5-hour", usedPercent, resetsAt: reset * 1000 }] });
  expect(first!.readAt).toBeGreaterThanOrEqual(before);
  usedPercent = 34;
  expect(await sessionOpsRegistry.readUsageLimits(f.sessions, "codex")).toMatchObject({ windows: [{ usedPercent }] });
  expect(f.rpc.calls("account/rateLimits/read")).toHaveLength(2);
  expect(f.rpc.calls("thread/start")).toHaveLength(0);

  await sessionOpsCreation.create(f.sessions, f.project.id, "codex", draft, { input: text("first") });
  f.rpc.notify("account/rateLimits/updated", { rateLimits: { primary: { usedPercent: 75, windowDurationMins: 300, resetsAt: reset } } });
  await vi.waitFor(() => expect(f.repos.usage.limits("codex")?.windows).toMatchObject([{ label: "5-hour", usedPercent: 75 }]));
});

it("returns the latest Claude event with its original time, including a denial without a percentage", async () => {
  const cwd = folder(), db = join(cwd, "store.sqlite"), f = setup(cwd, db);
  expect(await sessionOpsRegistry.readUsageLimits(f.sessions, "claude")).toBeNull();
  await sessionOpsCreation.create(f.sessions, f.project.id, "claude", draft);
  const query = f.sdk.last();
  const experimental = vi.fn();
  Object.assign(query, { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: experimental });
  query.emit({ type: "rate_limit_event", rate_limit_info: { rateLimitType: "five_hour", utilization: 0.25, status: "allowed" } });
  await vi.waitFor(async () => expect(await sessionOpsRegistry.readUsageLimits(f.sessions, "claude")).toMatchObject({
    windows: [{ label: "5-hour", usedPercent: 25 }], status: "allowed",
  }));
  const resetsAt = Math.ceil(Date.now() / 1000) + 3600;
  const five = (await sessionOpsRegistry.readUsageLimits(f.sessions, "claude"))!.windows[0]!;
  await sessionOpsCreation.create(f.sessions, f.project.id, "claude", draft);
  const other = f.sdk.last();
  other.emit({ type: "rate_limit_event", rate_limit_info: { rateLimitType: "seven_day", utilization: 0.4, status: "allowed" } });
  await vi.waitFor(async () => expect((await sessionOpsRegistry.readUsageLimits(f.sessions, "claude"))?.windows)
    .toMatchObject([five, { usedPercent: 40 }]));
  const weekly = (await sessionOpsRegistry.readUsageLimits(f.sessions, "claude"))!.windows[1]!;
  query.emit({ type: "rate_limit_event", rate_limit_info: { rateLimitType: "five_hour", utilization: 0.5, status: "allowed" } });
  query.emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt } });
  await vi.waitFor(async () => expect(await sessionOpsRegistry.readUsageLimits(f.sessions, "claude")).toMatchObject({
    status: "rejected", windows: [{ label: five.label, usedPercent: 50, reportedAt: expect.any(Number) }, weekly], resetsAt: resetsAt * 1000,
  }));
  const latest = await sessionOpsRegistry.readUsageLimits(f.sessions, "claude");
  expect(latest?.readAt).toEqual(expect.any(Number));
  expect(experimental).not.toHaveBeenCalled();
  await f.close();
  const next = setup(cwd, db);
  expect(await sessionOpsRegistry.readUsageLimits(next.sessions, "claude")).toEqual(latest);
  expect(next.sdk.queries).toHaveLength(0);
});
