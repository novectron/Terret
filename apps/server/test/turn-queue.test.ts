import { interrupt as interruptSession } from "../src/session-input.ts";
import { removeTeamMember, hold, resume } from "../src/session-team.ts";
import { probeHarness } from "../src/harness-registry.ts";
import * as requests from "../src/session-requests.ts";
import * as rewind from "../src/session-rewind.ts";
import * as sessionOpsTranscript from "../src/session-transcript.ts";
import * as sessionOpsRemoval from "../src/session-removal.ts";
import * as sessionOpsConfig from "../src/session-config.ts";
import * as sessionOpsHistoryActions from "../src/session-history-actions.ts";
import { isTeamMember } from "../src/session-membership.ts";
import * as sessionOpsCreation from "../src/session-create.ts";
import * as sessionOpsInput from "../src/session-input.ts";
import * as sessionOpsRestart from "../src/restart-recovery.ts";
import { join } from "node:path";
import { BusyError } from "@terret/harness-api";
import { Item } from "@terret/protocol";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { assistant, result } from "../../../packages/harness-claude/test/fake-query.ts";
import { turn, userMessage } from "../../../packages/harness-codex/test/fake-codex.ts";
import { CORE_PREAMBLE, CORE_TEXT } from "../src/fabric/core-text.ts";
import { draft, folder, joinMember, provider, setup, text } from "./fabric-fixture.ts";

it("edits the first prompt without stopping its source child", async () => {
  const { sessions, project, sdk } = setup();
  const parent = await sessionOpsCreation.create(sessions, project.id, "claude", draft, { input: text("first"), workspace: "local" });
  const source = () => sessionOpsTranscript.subscribe(sessions, "test", parent.id).view;
  const q = sdk.last();
  const stop = vi.spyOn(q, "stopTask").mockRejectedValue(new Error("Native stop failed"));
  const turnId = source().activeTurnId!;
  q.emit(assistant("spawn", [{ type: "tool_use", id: "child", name: "Agent", input: { description: "Keep working" } }]),
    { type: "system", subtype: "task_started", task_type: "local_agent", task_id: "task", tool_use_id: "child", description: "Keep working" },
    result());
  await vi.waitFor(() => {
    expect(source().activeTurnId).toBeNull();
    expect(source().children).toMatchObject([{ rootTurnId: turnId, stopId: "task", status: "in_progress" }]);
  });
  const fork = await sessionOpsHistoryActions.fork(sessions, parent.id, { position: "before", turnId });
  expect(stop).not.toHaveBeenCalled();
  expect(sessionOpsTranscript.subscribe(sessions, "test", fork.id).view.children).toEqual([]);
  q.emit({ type: "system", subtype: "task_progress", task_id: "task", summary: "Still working" });
  await vi.waitFor(() => expect(source().children[0]).toMatchObject({ progress: "Still working" }));
});

describe("per-launch Terret configuration", () => {
  it.each(["claude", "codex"] as const)("injects nothing on %s create, resume or fork with integrations off", async harness => {
    const tools = provider();
    const { sessions, member, project, sdk, rpc, claude, codex, repos } = setup(folder(), ":memory:", () => false, tools);
    const adapter = harness === "claude" ? claude : codex;
    const create = vi.spyOn(adapter, "createSession");
    const resume = vi.spyOn(adapter, "resumeSession");
    rpc.on("thread/fork", () => ({ thread: { id: "child" }, cwd: project.path })).on("thread/unsubscribe", () => ({}));
    rpc.on("mcpServerStatus/list", () => ({ data: [], nextCursor: null }));
    const id = await member(harness);
    const nativeId = sessionOpsTranscript.subscribe(sessions, "test", id).summary.nativeId;
    repos.sessionSettings.setMcpChoice(id, "calendar", false);
    await sessionOpsRemoval.archive(sessions, id, true);
    await sessionOpsRemoval.archive(sessions, id, false);
    await sessionOpsConfig.mcpStatus(sessions, id);
    const child = await sessionOpsHistoryActions.fork(sessions, id);
    expect(isTeamMember(sessions, child.id)).toBe(false);
    expect(resume).toHaveBeenCalledTimes(2);
    for (const config of [create.mock.calls[0]![0], ...resume.mock.calls.map(call => call[1])]) {
      for (const key of ["team", "toolServers", "env", "extraArgs", "instructions", "mcpChoices"]) expect(config).not.toHaveProperty(key);
    }
    for (const q of sdk.queries) {
      expect(q.options).not.toHaveProperty("mcpServers");
      if (q.options.sessionId === nativeId || q.options.resume === nativeId) {
        expect(q.options.disallowedTools).toEqual(["EnterPlanMode", "ExitPlanMode"]);
      } else expect(q.options).not.toHaveProperty("disallowedTools");
      expect(q.options.systemPrompt).not.toHaveProperty("append");
    }
    for (const call of [...rpc.calls("thread/start"), ...rpc.calls("thread/resume")]) {
      expect(call.developerInstructions ?? null).toBeNull();
    }
    // Each Codex launch reads effort defaults, with no additional MCP exclusion lookup.
    expect(rpc.calls("config/read")).toHaveLength(harness === "codex" ? create.mock.calls.length + resume.mock.calls.length : 0);
    expect(tools.forSession).not.toHaveBeenCalled();
  });

  it.each(["claude", "codex"] as const)("reissues %s tools per launch, gives the fork its own guide and applies a switch change at restart", async harness => {
    let enabled = true;
    const tools = provider();
    const { sessions, project, sdk, rpc, claude, codex, repos } = setup(folder(), ":memory:", () => enabled, tools);
    const adapter = harness === "claude" ? claude : codex;
    const create = vi.spyOn(adapter, "createSession");
    const resume = vi.spyOn(adapter, "resumeSession");
    rpc.on("thread/fork", () => ({ thread: { id: "child" }, cwd: project.path })).on("thread/unsubscribe", () => ({}));
    rpc.on("mcpServerStatus/list", () => ({ data: [], nextCursor: null }));
    const { id } = await sessionOpsCreation.create(sessions, project.id, harness, draft);
    const first = tools.forSession.mock.results[0]!.value;
    expect(create.mock.calls[0]![0].toolServers).toBe(first);
    const child = await sessionOpsHistoryActions.fork(sessions, id);
    const forkTools = tools.forSession.mock.results[1]!.value;
    expect(forkTools).not.toEqual(first);
    expect(resume.mock.calls[0]![1].toolServers).toBe(forkTools);
    expect(resume.mock.calls[0]![1]).not.toHaveProperty("team");
    await sessionOpsRemoval.archive(sessions, id, true);
    await sessionOpsRemoval.archive(sessions, id, false);
    await sessionOpsConfig.mcpStatus(sessions, id);
    const second = tools.forSession.mock.results[2]!.value;
    expect(second).not.toEqual(first);
    expect(resume.mock.calls[1]![1].toolServers).toBe(second);
    const crash = () => harness === "claude" ? sdk.last().end() : rpc.crash();
    const waitForCrash = () => vi.waitFor(() => expect(sessionOpsTranscript.subscribe(sessions, "test", id).view.status).toBe("error"));
    crash();
    await waitForCrash();
    await sessionOpsConfig.mcpStatus(sessions, id);
    expect(tools.forSession.mock.calls).toEqual([[id, harness], [child.id, harness], [id, harness], [id, harness]]);
    enabled = false;
    await sessionOpsConfig.mcpStatus(sessions, id);
    expect(tools.forSession).toHaveBeenCalledTimes(4);
    if (harness === "claude") {
      expect(sdk.last().options.mcpServers).toEqual({ terret: { generation: 4 } });
      for (const q of sdk.queries) expect(q.options.systemPrompt).toMatchObject({ append: CORE_TEXT });
    } else {
      for (const call of [...rpc.calls("thread/start"), ...rpc.calls("thread/resume")]) expect(call.developerInstructions).toBe(CORE_TEXT);
    }
    crash();
    await waitForCrash();
    await sessionOpsConfig.mcpStatus(sessions, id);
    expect(tools.forSession).toHaveBeenCalledTimes(4);
    if (harness === "claude") {
      expect(sdk.last().options).not.toHaveProperty("mcpServers");
      expect(sdk.last().options.systemPrompt).not.toHaveProperty("append");
    } else {
      expect(rpc.calls("thread/resume").at(-1)).not.toHaveProperty("developerInstructions");
    }
    for (const sessionId of [id, child.id]) {
      expect(JSON.stringify([repos.sessions.getSession(sessionId), sessionOpsTranscript.subscribe(sessions, "test", sessionId)])).not.toMatch(/test-secret-|tokenEnvVar|toolServers|generation/);
    }
  });
});

describe("team membership transitions", () => {
  it("keeps private input on its ordinary path when a chat joins after integrations were disabled", async () => {
    let enabled = true;
    const tools = provider();
    const { sessions, project, sdk, repos } = setup(folder(), ":memory:", () => enabled, tools);
    const { id } = await sessionOpsCreation.create(sessions, project.id, "claude", draft);
    enabled = false;
    await joinMember(sessions, id, "team");
    const { turnId } = await sessionOpsInput.send(sessions, id, text("private"));
    expect(sdk.last().inputs[0]?.uuid).toBe(turnId);
    expect(repos.queue.queueItemForMessage(id, turnId!)).toMatchObject({ state: "done", input: text("private") });
    expect(tools.forSession).toHaveBeenCalledTimes(1);
  });

  it("wakes an off-launched member after the switch is enabled and its ordinary turn ends", async () => {
    let enabled = false;
    const tools = provider();
    const { sessions, member, deliver, finish, sdk } = setup(folder(), ":memory:", () => enabled, tools);
    const id = await member("claude", text("before"));
    const old = sdk.last();
    enabled = true;
    await deliver(id, "team wake", undefined, "steer");
    await sessionOpsInput.steer(sessions, id, text("my steer"));
    expect(old.closed).toBe(false);
    expect(old.inputs).toHaveLength(1);
    expect(tools.forSession).not.toHaveBeenCalled();
    finish(old.inputs[0]!.uuid!);
    await vi.waitFor(() => expect(sdk.last().inputs[0]?.message.content).toEqual([...text(CORE_PREAMBLE), ...text("my steer")]));
    expect(old.closed).toBe(true);
    expect(tools.forSession).toHaveBeenCalledExactlyOnceWith(id, "claude");
    finish(sdk.last().inputs[0]!.uuid!);
    await vi.waitFor(() => expect(sdk.last().inputs[1]?.message.content).toEqual(text("team wake")));
  });

  it("waits for a working chat, then resumes with fresh tools and plan mode off before its first steer", async () => {
    const tools = provider();
    const { sessions, project, sdk, repos, finish, claude } = setup(folder(), ":memory:", () => true, tools);
    const { id } = await sessionOpsCreation.create(sessions, project.id, "claude", { ...draft, planMode: true }, { input: text("old turn") });
    const resume = vi.spyOn(claude, "resumeSession");
    const old = sdk.last();
    await joinMember(sessions, id, "team");
    await sessionOpsInput.steer(sessions, id, text("redirect"));
    expect(old.inputs).toHaveLength(1);
    expect(old.closed).toBe(false);
    expect(repos.queue.queuedItems(id)).toHaveLength(1);
    finish(old.inputs[0]!.uuid!);
    await vi.waitFor(() => expect(sdk.last().inputs[0]?.message.content).toEqual(text("redirect")));
    const member = sdk.last();
    expect(old.closed).toBe(true);
    expect(member.options).toMatchObject({ resume: old.options.sessionId, mcpServers: { terret: { generation: 2 } },
      permissionMode: "default", disallowedTools: ["EnterPlanMode", "ExitPlanMode", "EnterWorktree"] });
    expect(member.inputs[0]).not.toHaveProperty("priority");
    await expect(sessionOpsConfig.updateSettings(sessions, id, { planMode: true })).rejects.toThrow(/Plan mode/);
    // Leaving lets the current turn finish, then restores the ordinary session configuration.
    const leaving = removeTeamMember(sessions, id);
    expect(member.closed).toBe(false);
    finish(member.inputs[0]!.uuid!);
    await leaving;
    expect(member.closed).toBe(true);
    expect(resume).toHaveBeenCalledTimes(2);
    expect(sdk.last().options).not.toHaveProperty("disallowedTools");
    expect(sdk.last().options.mcpServers).toEqual({ terret: { generation: 3 } });
    expect(isTeamMember(sessions, id)).toBe(false);
    await expect(sessionOpsConfig.updateSettings(sessions, id, { planMode: true })).resolves.toMatchObject({ planMode: true });
  });

  it("defers a configuration restart until the last background task finishes", async () => {
    const { sessions, project, sdk, deliver } = setup();
    const { id } = await sessionOpsCreation.create(sessions, project.id, "claude", draft);
    const old = sdk.last();
    const task = (id: string) => ({ type: "system", task_id: id, description: "Indexing" });
    old.emit(...["one", "two"].map(id => ({ ...task(id), subtype: "task_started" })));
    await vi.waitFor(() => expect(sessions.lifecycle.isIdle()).toBe(false));
    await joinMember(sessions, id, "team");
    await deliver(id, "team wake");
    const finish = (id: string) => old.emit({ ...task(id), subtype: "task_notification", status: "completed", summary: "Done" });
    finish("one");
    await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(sessions, "test", id).view.children?.[0]?.status).toBe("completed"));
    expect(old.closed).toBe(false);
    finish("two");
    await vi.waitFor(() => expect(sdk.last().inputs[0]?.message.content).toEqual(text("team wake")));
    expect(old.closed).toBe(true);
  });

  it("repairs a missing Terret server or live plan mode before delivering", async () => {
    const tools = provider();
    tools.forSession.mockReturnValueOnce([]);
    const { sessions, sdk, member, deliver, finish } = setup(folder(), ":memory:", () => true, tools);
    const id = await member();
    const missing = sdk.last();
    const { turnId } = await deliver(id, "team");
    expect(missing.closed).toBe(true);
    const first = sdk.last();
    expect(first.options.mcpServers).toHaveProperty("terret");
    first.emit({ type: "system", subtype: "status", permissionMode: "plan" });
    await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(sessions, "test", id).view.settings.planMode).toBe(true));
    await sessionOpsInput.steer(sessions, id, text("my turn"));
    expect(first.inputs).toHaveLength(1);
    finish(turnId!);
    await vi.waitFor(() => expect(sdk.last().inputs[0]?.message.content).toEqual(text("my turn")));
    expect(first.closed).toBe(true);
    expect(sdk.last().options.permissionMode).toBe("default");
  });

  it("refuses an incapable harness on both paths into a team", async () => {
    const { sessions, project, claude, member } = setup();
    const probe = await claude.probe();
    const reason = "Update Claude Code to 2.1.248 or later";
    vi.mocked(claude.probe).mockResolvedValue({ ...probe, team: { capable: false, reason } });
    const { id } = await sessionOpsCreation.create(sessions, project.id, "claude", draft);
    await expect(joinMember(sessions, id, "team")).rejects.toThrow(reason);
    await expect(member()).rejects.toThrow(reason);
    expect(isTeamMember(sessions, id)).toBe(false);
    expect(sessions.listSessions()).toHaveLength(1);
  });

  it("delivers the first Claude team prompt after an idle interrupt receipt, before init", async () => {
    const { sdk, member, repos, deliver, finish, events } = setup();
    const id = await member();
    const q = sdk.last();
    expect(q.calls.filter(c => c.method === "interrupt")).toHaveLength(1);
    expect(q.inputs).toHaveLength(0);
    const { turnId } = await deliver(id, "first");
    expect(q.inputs[0]?.message.content).toEqual(text("first"));
    finish(turnId!);
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: "turn.completed", dispatchId: turnId })));
    expect(repos.teams.getTeamMember(id)?.held).toBe(false);
    expect(q.calls.filter(c => c.method === "interrupt")).toHaveLength(1);
  });

  it("holds Claude team work when the idle probe returns no receipt and still blocks after Resume", async () => {
    const { sessions, sdk, member, repos, deliver } = setup();
    const factory = sdk.factory;
    vi.spyOn(sdk, "factory").mockImplementationOnce(params => {
      const query = factory(params);
      sdk.last().interruptReceipt = undefined;
      return query;
    });
    const id = await member();
    const q = sdk.last();
    const notices = () => sessionOpsTranscript.subscribe(sessions, "test", id).view.items.filter(i => i.kind === "notice");
    await vi.waitFor(() => {
      expect(repos.teams.getTeamMember(id)?.held).toBe(true);
      expect(notices()).toEqual([expect.objectContaining({ text: expect.stringContaining("could not confirm interrupt receipt support") })]);
    });
    expect(await deliver(id, "first")).toEqual({ turnId: null });
    expect(q.inputs).toHaveLength(0);
    resume(sessions, id);
    await expect(deliver(id, "after Resume")).rejects.toThrow("The queued delivery failed");
    expect(sdk.last()).toBe(q);
    expect(q.inputs).toHaveLength(0);
    expect(q.calls.filter(c => c.method === "interrupt")).toHaveLength(1);
  });
});

describe("host turn queue", () => {
  it("defers steers through an approval and rechecks the running turn once it is answered", async () => {
    const { sessions, sdk, member, deliver } = setup();
    const id = await member();
    await deliver(id, "team turn");
    const q = sdk.last();
    const decision = q.options.canUseTool!("Bash", { command: "pwd" }, {
      signal: new AbortController().signal, toolUseID: "approval", requestId: "approval",
    });
    const presence = () => sessionOpsTranscript.subscribe(sessions, "test", id).summary.presence;
    await vi.waitFor(() => expect(presence()).toBe("blocked"));
    hold(sessions, id);
    await sessionOpsInput.steer(sessions, id, text("my steer"));
    await deliver(id, "team steer", undefined, "steer");
    resume(sessions, id);
    expect(presence()).toBe("blocked");
    expect(q.inputs).toHaveLength(1);
    await requests.respond(sessions, id, "approval", { kind: "decision", decision: "allow" });
    expect(await decision).toMatchObject({ behavior: "allow" });
    await vi.waitFor(() => expect(q.inputs).toHaveLength(3));
    expect(presence()).toBe("working");
  });

  it("keeps Claude auto-compaction working and honors a later limit denial with only a reset time", async () => {
    const { sessions, sdk, member, deliver, repos } = setup();
    const id = await member();
    const { turnId } = await deliver(id, "work");
    const q = sdk.last();
    q.emit({ type: "system", subtype: "compact_boundary", uuid: "boundary", compact_metadata: { trigger: "auto" } });
    await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(sessions, "test", id).view.items.some(i => i.kind === "compaction")).toBe(true));
    expect(sessionOpsTranscript.subscribe(sessions, "test", id).summary.presence).toBe("working");
    const resetsAt = Math.ceil(Date.now() / 1000) + 3600;
    q.emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt } },
      assistant("error", [], { user_message_uuid: turnId, error: "rate_limit" }),
      result({ is_error: true, result: "Request failed" }));
    await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(sessions, "test", id).summary.presence).toBe("blocked"));
    expect(repos.teams.getTeamMember(id)?.rateLimitResetAt).toBe(resetsAt * 1000);
  });

  it("leaves offline work queued through archive and a missing CLI, then resumes after detection", async () => {
    const { sessions, codex, rpc, member, deliver } = setup();
    const id = await member("codex");
    const presence = () => sessionOpsTranscript.subscribe(sessions, "test", id).summary.presence;
    await sessionOpsRemoval.archive(sessions, id, true);
    expect(presence()).toBe("offline");
    const installed = await codex.probe();
    vi.mocked(codex.probe).mockResolvedValueOnce({ ...installed, installed: false, version: null });
    await probeHarness(sessions, "codex");
    await sessionOpsRemoval.archive(sessions, id, false);
    expect(presence()).toBe("offline");
    await deliver(id, "wait for Codex");
    expect(rpc.calls("thread/resume")).toHaveLength(0);
    await probeHarness(sessions, "codex");
    await vi.waitFor(() => expect(rpc.calls("turn/start")).toHaveLength(1));
  });

  it("keeps pending input parked when archiving a member ends its compaction", async () => {
    const { sessions, rpc, member } = setup();
    const id = await member("codex");
    const threadId = "thr_1";
    rpc.notify("turn/started", { threadId, turn: turn("cli") });
    rpc.notify("item/started", { threadId, turnId: "cli", item: { type: "contextCompaction", id: "compact" } });
    await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(sessions, "test", id).summary.presence).toBe("blocked"));
    await sessionOpsInput.send(sessions, id, text("after archive"));
    await sessionOpsRemoval.archive(sessions, id, true);
    await sessions.turnQueue.drainBeforeRemoval(id);
    expect(rpc.calls("thread/resume")).toHaveLength(0);
    expect(sessionOpsTranscript.subscribe(sessions, "test", id).summary.presence).toBe("offline");
    await sessionOpsRemoval.archive(sessions, id, false);
    await vi.waitFor(() => expect(rpc.calls("turn/start")).toHaveLength(1));
  });

  it("suppresses steers during Codex compaction until the last open item completes", async () => {
    const { sessions, rpc, member } = setup();
    const id = await member("codex");
    const presence = () => sessionOpsTranscript.subscribe(sessions, "test", id).summary.presence;
    const threadId = "thr_1", turnId = "running";
    rpc.on("turn/steer", () => ({ turnId }));
    rpc.notify("turn/started", { threadId, turn: turn(turnId) });
    const compact = (phase: string, id: string) => rpc.notify("item/" + phase, { threadId, turnId, item: { type: "contextCompaction", id } });
    compact("started", "first");
    compact("started", "second");
    compact("completed", "first");
    await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(sessions, "test", id).view.items[0]?.status).toBe("completed"));
    expect(presence()).toBe("blocked");
    await sessionOpsInput.steer(sessions, id, text("after compaction"));
    expect(rpc.calls("turn/steer")).toHaveLength(0);
    compact("completed", "second");
    await vi.waitFor(() => expect(rpc.calls("turn/steer")).toHaveLength(1));
    expect(presence()).toBe("working");
  });

  it("keeps a rate-limited member dormant across recovery and wakes at the reported reset", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const reset = Math.ceil(Date.now() / 1000) + 3600;
    const cwd = folder(), db = join(cwd, "store.sqlite");
    const first = setup(cwd, db);
    const id = await first.member("codex");
    first.rpc.notify("account/rateLimits/updated", { rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: reset } } });
    await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(first.sessions, "test", id).summary.presence).toBe("blocked"));
    await sessionOpsInput.send(first.sessions, id, text("queued until reset"), "interrupt-and-send");
    expect(first.rpc.calls("turn/interrupt")).toHaveLength(0);
    expect(first.rpc.calls("turn/start")).toHaveLength(0);
    await first.close();
    const second = setup(cwd, db);
    await sessionOpsRestart.recoverTeamQueue(second.sessions);
    await second.deliver(id, "also waiting");
    expect(sessionOpsTranscript.subscribe(second.sessions, "test", id).summary.presence).toBe("blocked");
    expect(second.rpc.calls("thread/resume")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(reset * 1000 - Date.now());
    await vi.waitFor(() => expect(second.rpc.calls("turn/start")).toHaveLength(1));
    expect(second.rpc.calls("thread/resume")).toHaveLength(1);
    expect(second.rpc.calls("turn/start")[0].input[0].text).toBe("queued until reset");
  });

  it.each(["claude", "codex"])("blocks on a structured %s limit failure until a fresh window is available", async harness => {
    const { sessions, sdk, rpc, member, deliver } = setup();
    const id = await member(harness);
    const { turnId } = await deliver(id, "first");
    await deliver(id, "next");
    if (harness === "claude") {
      sdk.last().emit(assistant("limited", [], { user_message_uuid: turnId, error: "rate_limit" }),
        result({ subtype: "error_during_execution", is_error: true, errors: ["Request failed"] }));
    } else {
      rpc.notify("turn/completed", { threadId: "thr_1", turn: turn(turnId!, "failed", {
        items: [userMessage(rpc.calls("turn/start")[0])], error: { codexErrorInfo: "usageLimitExceeded", message: "Request failed" },
      }) });
    }
    const summary = () => sessionOpsTranscript.subscribe(sessions, "test", id).summary;
    await vi.waitFor(() => expect(summary()).toMatchObject({ status: "idle", presence: "blocked" }));
    const starts = () => harness === "claude" ? sdk.last().inputs : rpc.calls("turn/start");
    expect(starts()).toHaveLength(1);
    if (harness === "claude") sdk.last().emit({ type: "rate_limit_event", rate_limit_info: { rateLimitType: "five_hour", utilization: 0.2 } });
    else rpc.notify("account/rateLimits/updated", { rateLimits: { primary: { usedPercent: 20, resetsAt: null, windowDurationMins: 300 } } });
    await vi.waitFor(() => expect(starts()).toHaveLength(2));
  });

  it.each(["fabric", "private"])("uses the original %s dispatch for Stop after a private steer makes it mixed", async origin => {
    const { sessions, sdk, repos, member, deliver } = setup();
    const id = await member();
    const { turnId } = origin === "fabric" ? await deliver(id, "team") : await sessionOpsInput.send(sessions, id, text("mine"));
    await sessionOpsInput.steer(sessions, id, text("extra"));
    const q = sdk.last();
    q.emit(assistant("batch", [], { user_message_uuids: [turnId, q.inputs[1]!.uuid!] }));
    await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(sessions, "test", id).view.activeTurnKind).toBe("mixed"));
    await interruptSession(sessions, id);
    expect(repos.teams.getTeamMember(id)?.held).toBe(origin === "fabric");
  });

  it("updates the chat and Stop when Codex confirms a fabric turn after its start notification", async () => {
    const { sessions, member, deliver, rpc, repos } = setup();
    const id = await member("codex");
    rpc.on("turn/interrupt", () => ({}));
    const { turnId } = await deliver(id, "team");
    rpc.notify("turn/started", { threadId: "thr_1", turn: turn(turnId!) });
    await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(sessions, "test", id).view.activeTurnKind).toBe("other"));
    rpc.echo(turnId!, rpc.calls("turn/start")[0]);
    await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(sessions, "test", id).view.activeTurnKind).toBe("fabric"));
    await interruptSession(sessions, id);
    expect(repos.teams.getTeamMember(id)?.held).toBe(true);
    expect(rpc.calls("turn/interrupt")).toMatchObject([{ turnId }]);
  });

  it.each([
    { origin: "fabric", waiting: false, held: true },
    { origin: "private", waiting: false, held: false },
    { origin: "private", waiting: true, held: true },
  ] as const)("Stop on a $origin turn with fabric waiting=$waiting sets held=$held", async ({ origin, waiting, held }) => {
    const { sessions, repos, sdk, member, deliver, finish } = setup();
    const id = await member();
    const { turnId } = origin === "fabric" ? await deliver(id, "team work") : await sessionOpsInput.send(sessions, id, text("my work"));
    const q = sdk.last();
    const interrupt = vi.spyOn(q, "interrupt");
    if (waiting) await deliver(id, "backlog");
    expect(interrupt).not.toHaveBeenCalled();
    await interruptSession(sessions, id);
    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(repos.teams.getTeamMember(id)?.held).toBe(held);
    finish(turnId!);
    await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(sessions, "test", id).view.activeTurnId).toBeNull());
    expect(q.inputs).toHaveLength(1);
    expect(sessionOpsTranscript.subscribe(sessions, "test", id).summary.team?.held).toBe(held);
    if (waiting) {
      resume(sessions, id);
      await vi.waitFor(() => expect(q.inputs[1]?.message.content).toEqual(text("backlog")));
    }
  });

  it("Hold lets the running turn finish and releases a suppressed fabric steer on Resume", async () => {
    const { sessions, sdk, member, deliver, finish } = setup();
    const id = await member();
    const { turnId } = await deliver(id, "running");
    const q = sdk.last();
    const interrupt = vi.spyOn(q, "interrupt");
    hold(sessions, id);
    await deliver(id, "later", undefined, "steer");
    expect(interrupt).not.toHaveBeenCalled();
    finish(turnId!);
    await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(sessions, "test", id).view.status).toBe("idle"));
    expect(q.inputs).toHaveLength(1);
    resume(sessions, id);
    await vi.waitFor(() => expect(q.inputs[1]?.message.content).toEqual(text("later")));
    expect(q.inputs[1]).not.toHaveProperty("priority");
    expect(interrupt).not.toHaveBeenCalled();
  });

  it("starts a member's first message through the queue and runs private messages before waiting fabric deliveries", async () => {
    const { sessions, repos, sdk, member, createClaude, deliver, finish } = setup();
    const id = await member("claude", text("first"));
    expect(createClaude.mock.calls[0]?.[0].role).toBe("teamMember");
    const q = sdk.last();
    const first = q.inputs[0]!.uuid!;
    expect(repos.queue.queueItemForMessage(id, first)).toMatchObject({ state: "dispatched", origin: "private", turnId: first });
    q.emit(assistant("first frame", [], { user_message_uuid: first }));
    await vi.waitFor(() => expect(repos.queue.queueItemForMessage(id, first)?.state).toBe("bound"));
    expect(sessionOpsTranscript.subscribe(sessions, "test", id).view.items[0]).toMatchObject({ id: first, origin: "you" });
    await deliver(id, "notice");
    await deliver(id, "from Theo", "Theo");
    expect(await sessionOpsInput.send(sessions, id, text("private"))).toEqual({ turnId: null });
    expect(q.inputs).toHaveLength(1);
    finish(first);
    await vi.waitFor(() => expect(q.inputs).toHaveLength(2));
    expect(q.inputs[1]!.message.content).toEqual(text("private"));
    expect(repos.queue.queueItemForMessage(id, first)?.state).toBe("done");
    finish(q.inputs[1]!.uuid!);
    await vi.waitFor(() => expect(q.inputs).toHaveLength(3));
    expect(q.inputs[2]).toMatchObject({ client_composed: true, message: { content: text("notice") } });
    finish(q.inputs[2]!.uuid!);
    await vi.waitFor(() => expect(q.inputs).toHaveLength(4));
    expect(sessionOpsTranscript.subscribe(sessions, "test", id).view.items.filter(i => i.kind === "user_message")).toMatchObject([
      { origin: "you" }, { origin: "you" }, { origin: "fabric" }, { origin: "agent", sender: "Theo" },
    ]);
    finish(q.inputs[3]!.uuid!);
    await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(sessions, "test", id).view.status).toBe("idle"));
    const markers = sessionOpsTranscript.subscribe(sessions, "test", id).history.turns;
    expect(markers.map(t => t.promptActions)).toEqual([true, true, false, false]);
    for (const turn of markers.slice(2)) {
      await expect(rewind.rewind(sessions, id, turn.turnId, { conversation: true, files: false })).rejects.toThrow("rewind point");
    }
    expect(await rewind.rewind(sessions, id, first, { conversation: true, files: false })).toMatchObject({ conversation: true });
  });

  it.each(["turn.completed", "idle"])("leaves BusyError queued until %s and retries with the same message id", async signal => {
    const { sessions, repos, member, createClaude, queue, finish } = setup();
    const id = await member();
    const live = await createClaude.mock.results[0]!.value;
    const send = vi.spyOn(live, "send").mockRejectedValueOnce(new BusyError());
    expect(await sessionOpsInput.send(sessions, id, text("waiting"))).toEqual({ turnId: null });
    const [waiting] = repos.queue.queuedItems(id);
    expect(waiting).toMatchObject({ state: "queued", turnId: null });
    await sessionOpsInput.send(sessions, id, text("also waiting"));
    expect(send).toHaveBeenCalledTimes(1);
    queue.onEvent(id, signal === "idle" ? { type: "session.status", status: "idle" }
      : { type: "turn.completed", turnId: "autonomous", outcome: "completed", error: null, durationMs: null });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls[1]).toEqual([
      send.mock.calls[0]![0], { origin: "private", clientMessageId: waiting!.clientMessageId, beforeDispatch: expect.any(Function) },
    ]);
    expect(repos.queue.getQueueItem(waiting!.id)?.state).toBe("dispatched");
    send.mockRejectedValueOnce(new Error("send broke"));
    // Complete the first turn so the second (already acknowledged) send can report its failure.
    const [second] = repos.queue.queuedItems(id);
    finish(waiting!.clientMessageId);
    await vi.waitFor(() => expect(repos.queue.getQueueItem(second!.id)?.state).toBe("failed"));
  });

  it("steers into a running fabric turn, keeps an ordinary send queued, and sends an idle steer as its own turn", async () => {
    const { sessions, repos, sdk, member, events, deliver, finish } = setup();
    const id = await member();
    const { turnId } = await deliver(id, "team turn");
    const q = sdk.last();
    await sessionOpsInput.send(sessions, id, text("wait"));
    await sessionOpsInput.steer(sessions, id, text("redirect"));
    const steer = q.inputs[1]!.uuid!;
    expect(q.inputs[1]).toMatchObject({ priority: "next", message: { content: text("redirect") } });
    expect(repos.queue.queueItemForMessage(id, steer)).toMatchObject({ state: "done", turnId });
    expect(repos.items.listItems(id)).toContainEqual(expect.objectContaining({ id: steer, origin: "you" }));
    q.emit(assistant("mixed", [], { user_message_uuids: [turnId, steer] }), result());
    await vi.waitFor(() => expect(q.inputs).toHaveLength(3));
    expect(events).toContainEqual(expect.objectContaining({ type: "turn.completed", kind: "mixed", dispatchId: turnId }));
    expect(q.inputs[2]!.message.content).toEqual(text("wait"));
    finish(q.inputs[2]!.uuid!);
    await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(sessions, "test", id).view.activeTurnId).toBeNull());
    await sessionOpsInput.steer(sessions, id, text("idle steer"));
    expect(q.inputs[3]).not.toHaveProperty("priority");
    expect(repos.queue.queueItemForMessage(id, q.inputs[3]!.uuid!)).toMatchObject({ state: "dispatched", mode: "queue" });
  });

  it("queues a private team steer when the live adapter cannot steer", async () => {
    const { sessions, sdk, member, deliver, finish } = setup();
    const id = await member();
    const { turnId } = await deliver(id, "team turn");
    const live = sessions.entry(id).live!;
    Object.defineProperty(live, "steer", { value: undefined });
    await sessionOpsInput.steer(sessions, id, text("after this turn"));
    expect(sdk.last().inputs).toHaveLength(1);
    finish(turnId!);
    await vi.waitFor(() => expect(sdk.last().inputs[1]?.message.content).toEqual(text("after this turn")));
    expect(sdk.last().inputs[1]).not.toHaveProperty("priority");
  });

  it("holds fabric sends and steers while private work continues and drains released work FIFO", async () => {
    const { sessions, repos, sdk, member, queue, deliver, finish } = setup();
    const id = await member();
    queue.setHeld(id, true);
    expect(repos.teams.getTeamMember(id)).toMatchObject({ held: true, displayName: "Mira" });
    await deliver(id, "held one");
    await deliver(id, "held two", undefined, "steer");
    const q = sdk.last();
    expect(q.inputs).toHaveLength(0);
    await sessionOpsInput.send(sessions, id, text("can still send"));
    queue.setHeld(id, false);
    finish(q.inputs[0]!.uuid!);
    await vi.waitFor(() => expect(q.inputs).toHaveLength(3));
    expect(q.inputs.map(m => m.message.content)).toEqual([text("can still send"), text("held one"), text("held two")]);
    expect(q.inputs[2]!.priority).toBe("next");
  });

  it("uses final binding for folded, late-bound and failed deliveries", async () => {
    const { sdk, repos, member, deliver } = setup();
    const id = await member();
    const folded = (await deliver(id, "folded")).turnId!;
    const q = sdk.last();
    q.emit(assistant("autonomous", []), assistant("fold", [], { user_message_uuid: folded }), result());
    await vi.waitFor(() => expect(repos.queue.queueItemForMessage(id, folded)?.state).toBe("folded"));
    const later = (await deliver(id, "later")).turnId!;
    q.emit(assistant("unrelated", []), result());
    await vi.waitFor(() => expect(repos.queue.queueItemForMessage(id, later)?.state).toBe("dispatched"));
    q.emit(assistant("bound", [], { user_message_uuid: later }));
    await vi.waitFor(() => expect(repos.queue.queueItemForMessage(id, later)?.state).toBe("bound"));
    expect(repos.queue.queueItemForMessage(id, later)?.turnId).not.toBe(later);
    q.emit(result({ subtype: "error_during_execution", is_error: true, errors: ["failed"] }));
    await vi.waitFor(() => expect(repos.queue.queueItemForMessage(id, later)?.state).toBe("failed"));
  });

  it("fails interrupt-and-send when Claude does not confirm its survivors", async () => {
    const { sessions, sdk, member } = setup();
    const id = await member("claude", text("running"));
    const q = sdk.last();
    q.interruptReceipt = undefined;
    await expect(sessionOpsInput.send(sessions, id, text("replacement"), "interrupt-and-send"))
      .rejects.toThrow();
    expect(q.inputs).toHaveLength(1);
  });

  it("re-interrupts only a survivor turn even when it starts before the receipt, then replays a surviving private steer", async () => {
    const { sessions, sdk, member, deliver, finish, queue } = setup();
    const id = await member();
    const { turnId } = await deliver(id, "team");
    await expect(queue.enqueue(id, { origin: "fabric", mode: "interrupt-and-send", input: text("invalid") })).rejects.toThrow(/Only private/);
    await sessionOpsInput.steer(sessions, id, text("my steer"));
    const q = sdk.last();
    const interrupt = vi.spyOn(q, "interrupt");
    const steer = q.inputs[1]!.uuid!;
    let receipt!: (value: { still_queued: string[] }) => void;
    q.interruptReceipt = new Promise(resolve => { receipt = resolve; });
    const sending = sessionOpsInput.send(sessions, id, text("replacement"), "interrupt-and-send");
    await vi.waitFor(() => expect(interrupt).toHaveBeenCalledTimes(1));
    q.emit(assistant("old", [], { user_message_uuid: turnId }), result(), assistant("survivor", [], { user_message_uuid: steer }));
    await vi.waitFor(() => {
      const active = sessionOpsTranscript.subscribe(sessions, "test", id).view.activeTurnId;
      expect(active).toEqual(expect.any(String));
      expect(active).not.toBe(turnId);
    });
    expect(interrupt).toHaveBeenCalledTimes(1);
    q.interruptReceipt = { still_queued: [] };
    receipt({ still_queued: [steer, "foreign"] });
    await sending;
    await vi.waitFor(() => expect(interrupt).toHaveBeenCalledTimes(2));
    expect(q.inputs).toHaveLength(2);
    q.emit(result());
    await vi.waitFor(() => expect(q.inputs).toHaveLength(3));
    expect(q.inputs[2]!.message.content).toEqual(text("my steer"));
    expect(q.inputs[2]!.uuid).not.toBe(steer);
    finish(q.inputs[2]!.uuid!);
    await vi.waitFor(() => expect(q.inputs).toHaveLength(4));
    expect(q.inputs[3]!.message.content).toEqual(text("replacement"));
    expect(interrupt).toHaveBeenCalledTimes(2);
  });

  it("lets autonomous work with an unrelated echo finish without a second interrupt", async () => {
    const { sessions, sdk, member, deliver } = setup();
    const id = await member();
    const { turnId } = await deliver(id, "team");
    await deliver(id, "survivor", undefined, "steer");
    const q = sdk.last();
    const interrupt = vi.spyOn(q, "interrupt");
    const survivor = q.inputs[1]!.uuid!;
    q.interruptReceipt = { still_queued: [survivor] };
    await sessionOpsInput.send(sessions, id, text("replacement"), "interrupt-and-send");
    q.emit(assistant("original", [], { user_message_uuid: turnId }), result(), assistant("cli", [], { user_message_uuids: [survivor, "cli"] }));
    await vi.waitFor(() => {
      const active = sessionOpsTranscript.subscribe(sessions, "test", id).view.activeTurnId;
      expect(active).toEqual(expect.any(String));
      expect(active).not.toBe(turnId);
    });
    expect(q.inputs).toHaveLength(2);
    q.emit(result());
    await vi.waitFor(() => expect(q.inputs).toHaveLength(3));
    expect(q.inputs[2]!.message.content).toEqual(text("replacement"));
    expect(interrupt).toHaveBeenCalledTimes(1);
  });
});

describe("team queue persistence and adapter bindings", () => {
  it("completes Claude's native compaction as other even when the command has no model echo", async () => {
    const { sessions, sdk, repos, member, events } = setup();
    const id = await member();
    await sessionOpsInput.compact(sessions, id);
    const q = sdk.last();
    const message = q.inputs[0]!.uuid!;
    expect(q.inputs[0]!.message.content).toEqual(text("/compact"));
    expect(repos.queue.queueItemForMessage(id, message)).toMatchObject({ origin: "other", state: "bound" });
    await sessionOpsInput.send(sessions, id, text("after"));
    q.emit({ type: "system", subtype: "compact_boundary", uuid: "boundary", compact_metadata: { trigger: "manual" } }, result());
    await vi.waitFor(() => expect(q.inputs).toHaveLength(2));
    expect(events).toContainEqual(expect.objectContaining({ type: "turn.completed", dispatchId: message, kind: "other" }));
    expect(repos.queue.queueItemForMessage(id, message)?.state).toBe("done");
  });

  it("settles a native interruption with no message echo even when completion precedes the start reply", async () => {
    const { sessions, rpc, repos, member } = setup();
    const id = await member("codex");
    rpc.on("turn/start", () => {
      rpc.notify("turn/completed", { threadId: "thr_1", turn: turn("early", "interrupted") });
      return { turn: turn("early") };
    });
    expect(await sessionOpsInput.send(sessions, id, text("work"))).toEqual({ turnId: "early" });
    const message = rpc.calls("turn/start")[0].clientUserMessageId;
    await vi.waitFor(() => expect(repos.queue.queueItemForMessage(id, message)).toMatchObject({ state: "done", turnId: "early" }));
  });

  it("stamps Codex items before turn/start returns, leaves foreign items unlabeled, and preserves origin in a fork and after restart", async () => {
    const cwd = folder();
    const db = join(cwd, "store.sqlite");
    const { sessions, rpc, deliver, member, repos, close } = setup(cwd, db);
    const id = await member("codex");
    const threadId = "thr_1";
    rpc.on("turn/start", params => {
      const started = turn("native", "inProgress", { items: [userMessage(params)] });
      rpc.notify("turn/started", { threadId, turn: started });
      rpc.echo("native", params);
      rpc.echo("native", { ...params, clientUserMessageId: "foreign" });
      rpc.notify("turn/completed", { threadId, turn: turn("native", "completed") });
      return { turn: started };
    });
    expect(await deliver(id, "note", "Theo")).toEqual({ turnId: "native" });
    const message = rpc.calls("turn/start")[0].clientUserMessageId;
    await vi.waitFor(() => expect(repos.queue.queueItemForMessage(id, message)).toMatchObject({ state: "done", turnId: "native" }));
    const items = repos.items.listItems(id).map(item => Item.parse(item));
    expect(items[0]).toMatchObject({ id: message, origin: "agent", sender: "Theo" });
    expect(items[1]).not.toHaveProperty("origin");
    rpc.on("thread/fork", () => ({ thread: { id: "child" }, cwd })).on("thread/unsubscribe", () => ({}));
    const child = await sessionOpsHistoryActions.fork(sessions, id);
    expect(isTeamMember(sessions, child.id)).toBe(false);
    const replay = userMessage({ clientUserMessageId: null, input: rpc.calls("turn/start")[0].input }, message);
    rpc.notify("item/completed", { threadId: "child", turnId: "native", item: { ...replay, completedAtMs: 1234 } });
    await vi.waitFor(() => expect(repos.items.listItems(child.id)[0]).toMatchObject({ completedAt: 1234, origin: "agent", sender: "Theo" }));
    const childItems = repos.items.listItems(child.id);
    await close();
    const restarted = setup(cwd, db);
    expect(sessionOpsTranscript.subscribe(restarted.sessions, "test", id).view.items).toEqual(items);
    expect(sessionOpsTranscript.subscribe(restarted.sessions, "test", child.id).view.items).toEqual(childItems);
  });

  it("replays dispatched and queued work from disk on startup using the member's resume config", async () => {
    const cwd = folder();
    const db = join(cwd, "store.sqlite");
    const first = setup(cwd, db);
    const id = await first.member("codex");
    await first.deliver(id, "unconfirmed");
    const message = first.rpc.calls("turn/start")[0].clientUserMessageId;
    expect(first.repos.queue.queueItemForMessage(id, message)?.state).toBe("dispatched");
    await sessionOpsInput.send(first.sessions, id, text("private first"));
    await first.close();
    const second = setup(cwd, db);
    second.queue.recover();
    await vi.waitFor(() => expect(second.rpc.calls("turn/start")).toHaveLength(1), { timeout: 5000 });
    expect(second.rpc.calls("thread/resume")).toHaveLength(1);
    const [params] = second.rpc.calls("turn/start");
    expect(params.input[0].text).toBe("private first");
    expect(second.repos.queue.queueItemForMessage(id, message)?.state).toBe("queued");
    second.rpc.notify("turn/completed", { threadId: "thr_1", turn: turn("turn_1", "completed", { items: [userMessage(params)] }) });
    await vi.waitFor(() => expect(second.rpc.calls("turn/start")).toHaveLength(2), { timeout: 5000 });
    expect(second.rpc.calls("turn/start")[1].clientUserMessageId).toBe(message);
  });

  it("queues native Codex compaction behind a turn and waits for its own completion before sending again", async () => {
    const { sessions, rpc, repos, member } = setup();
    const id = await member("codex");
    const threadId = "thr_1";
    rpc.on("thread/compact/start", () => ({}));
    await sessionOpsInput.send(sessions, id, text("work"));
    await sessionOpsInput.compact(sessions, id);
    const [compact] = repos.queue.queuedItems(id);
    expect(compact).toMatchObject({ origin: "other", state: "queued" });
    expect(rpc.calls("thread/compact/start")).toHaveLength(0);
    rpc.notify("turn/completed", { threadId, turn: turn("turn_1", "completed", { items: [userMessage(rpc.calls("turn/start")[0])] }) });
    await vi.waitFor(() => expect(rpc.calls("thread/compact/start")).toHaveLength(1));
    await sessionOpsInput.send(sessions, id, text("after"));
    expect(rpc.calls("turn/start")).toHaveLength(1);
    const items = [{ type: "contextCompaction", id: "cc" }];
    rpc.notify("turn/started", { threadId, turn: turn("compacting", "inProgress", { items }) });
    await vi.waitFor(() => expect(repos.queue.getQueueItem(compact!.id)).toMatchObject({ state: "bound", turnId: "compacting" }));
    rpc.notify("turn/completed", { threadId, turn: turn("compacting", "completed") });
    await vi.waitFor(() => expect(rpc.calls("turn/start")).toHaveLength(2));
    expect(repos.queue.getQueueItem(compact!.id)?.state).toBe("done");
  });

  it("releases queued work if native compaction fails before it produces an item", async () => {
    const { sessions, rpc, repos, member } = setup();
    const id = await member("codex");
    rpc.on("thread/compact/start", () => ({}));
    rpc.notify("turn/started", { threadId: "thr_1", turn: turn("cli") });
    await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(sessions, "test", id).view.activeTurnId).toBe("cli"));
    await sessionOpsInput.compact(sessions, id);
    const [compact] = repos.queue.queuedItems(id);
    rpc.notify("turn/completed", { threadId: "thr_1", turn: turn("cli", "completed") });
    await vi.waitFor(() => expect(rpc.calls("thread/compact/start")).toHaveLength(1));
    await sessionOpsInput.send(sessions, id, text("next"));
    rpc.notify("turn/completed", { threadId: "thr_1", turn: turn("aborted-compact", "failed") });
    await vi.waitFor(() => expect(repos.queue.getQueueItem(compact!.id)).toMatchObject({ state: "failed", turnId: null }));
    await vi.waitFor(() => expect(rpc.calls("turn/start")).toHaveLength(1));
  });

  it("keeps ordinary sessions and sessions launched with integrations off on their original send path", async () => {
    let enabled = false;
    const { sessions, project, sdk, member, repos, createClaude } = setup(folder(), ":memory:", () => enabled);
    const off = await member("claude", text("first"));
    enabled = true;
    const ordinary = await sessionOpsCreation.create(sessions, project.id, "claude", draft, { input: text("ordinary") });
    for (const [index, id] of [off, ordinary.id].entries()) {
      expect(createClaude.mock.calls[index]![0]).not.toHaveProperty("team");
      const q = sdk.queries[index]!;
      expect(await sessionOpsInput.send(sessions, id, text("follow-up"))).toEqual({ turnId: null });
      expect(repos.queue.queuedItems(id).map(row => row.input)).toEqual([text("follow-up")]);
      expect(repos.queue.queueItemForMessage(id, q.inputs[0]!.uuid!)?.state).toBe("done");
      expect(sessionOpsTranscript.subscribe(sessions, "test", id).view.items[0]).not.toHaveProperty("origin");
      expect(sessionOpsTranscript.subscribe(sessions, "test", id).summary).not.toHaveProperty("presence");
    }
  });
});
