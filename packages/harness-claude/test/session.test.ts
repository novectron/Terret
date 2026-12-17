import { claudeSettingsFile } from "../src/settings-files.ts";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CanUseTool, PermissionResult, PermissionUpdate } from "@anthropic-ai/claude-agent-sdk";
import { BusyError, type HarnessSession, type SessionConfig } from "@terret/harness-api";
import { applySessionEvent, emptyView, CodeReview, ReviewEffort, type SessionEvent } from "@terret/protocol";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ClaudeHarness } from "../src/harness.ts";
import { resolveClaude } from "../src/resolve.ts";
import { supportsReview } from "../src/code-review.ts";
import { mapRateLimit } from "../src/mapping.ts";
import { assistant, FakeQuery, fakeQueryFactory, result, streamText, toolResult } from "./fake-query.ts";

const ctx = { log: () => {} };

it("resolves a WinGet launcher shim to the native executable the SDK can start", () => {
  const local = mkdtempSync(join(tmpdir(), "winget-"));
  onTestFinished(() => rmSync(local, { recursive: true, force: true }));
  const root = join(local, "Microsoft", "WinGet"), links = join(root, "Links");
  const pkg = join(root, "Packages", "Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe");
  for (const dir of [links, pkg]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(links, "claude.cmd"), "");
  writeFileSync(join(pkg, "claude.exe"), "");
  expect(resolveClaude(null, { PATH: "", LOCALAPPDATA: local })).toBe(join(pkg, "claude.exe"));
});

function setup(configure?: (q: FakeQuery) => void) {
  const fake = fakeQueryFactory();
  const harness = new ClaudeHarness(ctx, {
    executable: process.execPath,
    query: params => {
      const q = fake.factory(params);
      configure?.(fake.last());
      return q;
    },
    forkSession: fake.forkSession,
    getSessionInfo: fake.getSessionInfo,
    getSessionMessages: fake.getSessionMessages,
  });
  return { fake, harness };
}

it("sends the native loop command and replaces the session cron inventory from Stop hooks", async () => {
  const { fake, harness } = setup();
  const session = await harness.createSession({ cwd: "C:/work", mode: "default" });
  onTestFinished(() => session.close());
  const q = fake.last();
  await session.send([{ type: "text", text: "/loop 15m Recheck" }]);
  await vi.waitFor(() => expect(q.inputs[0]?.message.content).toEqual([{ type: "text", text: "/loop 15m Recheck" }]));
  const hook = q.options.hooks!.Stop![0]!.hooks[0]!;
  const cron = { id: "loop-1", schedule: "*/15 * * * *", recurring: true, prompt: "Recheck" };
  const frame = { hook_event_name: "Stop" as const, session_id: session.handle().nativeId, cwd: "C:/work",
    transcript_path: "", stop_hook_active: false };
  await hook({ ...frame, session_crons: [cron] }, undefined, { signal: new AbortController().signal });
  expect(session.nativeSchedules?.()).toEqual([cron]);
  await hook({ ...frame, session_crons: [] }, undefined, { signal: new AbortController().signal });
  expect(session.nativeSchedules?.()).toEqual([]);
});

it("replaces the native background roster and stops only a task still owned by the query", async () => {
  const { fake, harness } = setup();
  const session = await harness.createSession({ cwd: "C:/work", mode: "default" });
  onTestFinished(() => session.close());
  const q = fake.last();
  const getTaskOutput = vi.fn(async () => ({ output: "Recent output", total_bytes: 13, truncated: false }));
  Object.assign(q, { getTaskOutput });
  q.emit({ type: "system", subtype: "background_tasks_changed", tasks: [
    { task_id: "a", task_type: "local_bash", description: "Background command" },
    { task_id: "b", task_type: "monitor", description: "Watcher", ambient: true },
  ] });
  await vi.waitFor(() => expect(session.tasks!.list?.()).toMatchObject([
    { nativeId: "a", working: true, stop: true, logs: true }, { nativeId: "b", working: false, stop: true, logs: true },
  ]));
  expect(await session.tasks!.output?.("b")).toBe("Recent output");
  expect(getTaskOutput).toHaveBeenCalledExactlyOnceWith("b");
  await session.tasks!.stop?.("a");
  expect(q.calls.filter(call => call.method === "stopTask")).toEqual([{ method: "stopTask", args: ["a"] }]);
  q.emit({ type: "system", subtype: "background_tasks_changed", tasks: [] });
  await vi.waitFor(() => expect(session.tasks!.list?.()).toEqual([]));
  await expect(session.tasks!.stop?.("a")).rejects.toThrow("This job changed");
});

it("runs the reported recap command on a non-persisting Claude query", async () => {
  const { fake, harness } = setup(q => { q.commands = [{ name: "recap", description: "Recap", argumentHint: "", builtin: true }]; });
  const pending = harness.recap({ cwd: "C:/work", harness: "claude", nativeId: "parent" }, null);
  const query = fake.last();
  await vi.waitFor(() => expect(query.inputs[0]?.message.content).toBe("/recap"));
  expect(query.options).toMatchObject({ resume: "parent", persistSession: false, strictMcpConfig: true, tools: [], permissionMode: "plan" });
  query.emit({ type: "system", subtype: "local_command_output", content: "A short recap." }, result());
  await expect(pending).resolves.toEqual({ summary: "A short recap." });
  expect(query.closed).toBe(true);
});

it.each(["recap", "sideQuestion"] as const)("keeps Claude %s out of an unconfirmed permission mode", async action => {
  const { fake, harness } = setup(q => {
    q.reportedModeOverride = "bypassPermissions";
    q.commands = [{ name: "recap", description: "Recap", argumentHint: "", builtin: true }];
  });
  fake.transcripts.set("parent", [
    { uuid: "prompt", type: "user", parent_tool_use_id: null, message: { content: "Question" } },
    { uuid: "answer", type: "assistant", parent_tool_use_id: null, message: { content: "Answer" } },
  ]);
  const source = { cwd: "C:/work", harness: "claude", nativeId: "parent" };
  const reply = action === "recap" ? harness.recap(source, null) : harness.sideQuestion(source, null, "prompt", "Why?", { prompts: [] });
  await expect(reply).rejects.toThrow(/did not confirm the requested permission mode/);
  expect(fake.last().inputs).toEqual([]);
  expect(fake.last().closed).toBe(true);
});

it("asks a side question in a tool-free Claude fork without interpreting it as a slash command", async () => {
  const { fake, harness } = setup();
  fake.transcripts.set("parent", (["done", "steer", "reply", "next", "partial"] as const).map(uuid => ({
    uuid, type: uuid === "reply" || uuid === "partial" ? "assistant" : "user",
    parent_tool_use_id: null, message: { content: uuid },
  })));
  const source = { cwd: "C:/work", harness: "claude", nativeId: "parent" };
  const context = { prompts: [{ id: "steer", turnId: "done" }] };
  await expect(harness.sideQuestion(source, null, "missing", "Why?", context)).rejects.toThrow(/settled turn/);
  expect(fake.queries).toHaveLength(0);
  const pending = harness.sideQuestion(source, null, "done", "/why was this chosen?", context);
  await vi.waitFor(() => expect(fake.queries).toHaveLength(1));
  const side = fake.last();
  await vi.waitFor(() => expect(side.inputs[0]).toMatchObject({ client_composed: true, message: { content: "/why was this chosen?" } }));
  expect(side.options).toMatchObject({ resume: "parent", resumeSessionAt: "reply", forkSession: true, persistSession: false, tools: [] });
  side.emit(result({ result: "For the reason above." }));
  await expect(pending).resolves.toBe("For the reason above.");
  expect(side.closed).toBe(true);
});

it("anchors a side question at an autonomous assistant reply", async () => {
  const { fake, harness } = setup();
  fake.transcripts.set("parent", [
    { ...assistant("background-reply", [{ type: "text", text: "Background answer" }], { uuid: "saved-reply" }), type: "assistant" },
    { ...assistant("later", [{ type: "text", text: "A later reply" }]), type: "assistant" },
  ]);
  const source = { cwd: "C:/work", harness: "claude", nativeId: "parent" };
  const pending = harness.sideQuestion(source, null, "autonomous-turn", "Why?", { prompts: [], replyItemId: "background-reply:0" });
  await vi.waitFor(() => expect(fake.queries).toHaveLength(1));
  const q = fake.last();
  expect(q.options.resumeSessionAt).toBe("saved-reply");
  q.emit(result({ result: "Context from the saved reply." }));
  await expect(pending).resolves.toBe("Context from the saved reply.");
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
  return { events, until };
}

const text = (t: string) => [{ type: "text" as const, text: t }] as [{ type: "text"; text: string }];
const signal = () => new AbortController().signal;
const canUseTool = (q: { options: { canUseTool?: CanUseTool } }) => q.options.canUseTool!;

it("passes /init to Claude as normal message input", async () => {
  const { fake, harness } = setup();
  const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
  onTestFinished(() => session.close());
  await session.send(text("/init"));
  await vi.waitFor(() => expect(fake.last().inputs[0]?.message.content).toEqual(text("/init")));
  fake.last().emit(result());
});

describe("Claude goal", () => {
  const advertise = (q: FakeQuery) => q.commands.push({ name: "goal", description: "Set a goal", argumentHint: "", builtin: true });
  const synthetic = (line: string) => assistant("goal", [], { message: { model: "<synthetic>", content: text(line) } });
  const local = (line: string) => result({ result: line, num_turns: 0, local_command: "goal" });

  it("runs native set before any prompt, tracks evaluator feedback, and reconciles completion and clear", async () => {
    const { fake, harness } = setup(advertise);
    const session = await harness.createSession({ cwd: "C:/work", mode: "default" });
    onTestFinished(() => session.close());
    const { events, until } = collect(session);
    const q = fake.last();
    const input = (i: number, command: string) => vi.waitFor(() => expect(q.inputs[i]?.message.content).toEqual(text(command)));
    await until(e => e.type === "goal.updated" && e.goal === null);

    await session.updateGoal!({ objective: "Reply OK" });
    await input(0, "/goal Reply OK");
    q.emit(synthetic("Goal set: Reply OK"), { type: "user", parent_tool_use_id: null, isSynthetic: true,
      message: { content: text("Stop hook feedback:\n[Reply OK]: Say OK again.") } });
    const check = await until(e => e.type === "goal.updated" && !!e.goal && "checks" in e.goal && e.goal.checks === 1);
    expect(check).toMatchObject({ goal: { objective: "Reply OK", status: "active", lastReason: "Say OK again." } });
    q.emit(assistant("answer", text("OK")), result({ terminal_reason: "completed" }));
    await input(1, "/goal");
    q.emit(synthetic("No goal set. Usage: `/goal <condition>`"), local("No goal set. Usage: `/goal <condition>`"));
    await vi.waitFor(() => expect(events.filter(e => e.type === "goal.updated").at(-1)).toEqual({ type: "goal.updated", goal: null }));
    expect(events.filter(e => e.type === "turn.started")).toHaveLength(1);
    expect(events.filter(e => e.type === "turn.completed")).toHaveLength(1);

    await session.updateGoal!({ objective: "Reply again" });
    await input(2, "/goal Reply again");
    q.emit(synthetic("Goal set: Reply again"), result());
    await input(3, "/goal");
    q.emit(local("Goal active: Reply again (1 turn)\nLast check: Wait for a reply."));
    await until(e => e.type === "goal.updated" && !!e.goal && "lastReason" in e.goal && e.goal.lastReason === "Wait for a reply.");
    const clearing = session.updateGoal!(null);
    await input(4, "/goal clear");
    q.emit(synthetic("Goal cleared: Reply again"), local("Goal cleared: Reply again"));
    await clearing;
    await vi.waitFor(() => expect(events.filter(e => e.type === "goal.updated").at(-1)).toEqual({ type: "goal.updated", goal: null }));
    expect(events.filter(e => e.type === "turn.started")).toHaveLength(2);
  });

  it("checks dispatch cancellation after a pending goal read before sending a clear", async () => {
    const { fake, harness } = setup(advertise);
    const session = await harness.createSession({ cwd: "C:/work", mode: "default" });
    onTestFinished(() => session.close());
    const q = fake.last();
    const reading = session.refreshGoal!();
    await vi.waitFor(() => expect(q.inputs.map(m => m.message.content)).toEqual([text("/goal")]));
    let stopped = false;
    const beforeDispatch = vi.fn(async () => () => {
      if (stopped) throw new Error("Dispatch stopped");
    });
    const cleared = expect(session.updateGoal!(null, { beforeDispatch })).rejects.toThrow("Dispatch stopped");
    await new Promise(resolve => setImmediate(resolve));
    expect(beforeDispatch).not.toHaveBeenCalled();
    stopped = true;
    q.emit(local("No goal set"));
    await reading;
    await cleared;
    expect(beforeDispatch).toHaveBeenCalledOnce();
    expect(q.inputs.map(m => m.message.content)).toEqual([text("/goal")]);
  });

  it("retries a dropped local acknowledgment on the same session with an isolated reply stream", async () => {
    const { fake, harness } = setup(advertise);
    const session = await harness.createSession({ cwd: "C:/work", mode: "default" });
    onTestFinished(() => session.close());
    const first = fake.last();
    const nativeId = session.handle().nativeId;
    vi.useFakeTimers();
    try {
      const failed = expect(session.updateGoal!(null)).rejects.toThrow("in time");
      await vi.waitFor(() => expect(first.inputs[0]?.message.content).toEqual(text("/goal clear")));
      await vi.advanceTimersByTimeAsync(10_000);
      await failed;
    } finally { vi.useRealTimers(); }
    const retry = session.updateGoal!(null);
    const acknowledged = vi.fn();
    void retry.then(acknowledged, () => {});
    await vi.waitFor(() => expect(fake.last()).not.toBe(first));
    const next = fake.last();
    expect(next.options.resume).toBe(nativeId);
    await vi.waitFor(() => expect(next.inputs[0]?.message.content).toEqual(text("/goal")));
    next.emit(local("No goal set"));
    await vi.waitFor(() => expect(next.inputs.map(m => m.message.content)).toContainEqual(text("/goal clear")));
    first.emit(local("Goal active: Too late (1 turn)"));
    await new Promise(resolve => setImmediate(resolve));
    expect(acknowledged).not.toHaveBeenCalled();
    next.emit(local("Goal cleared: Retry"));
    await retry;
  });

  it("reads a dormant native goal with a prompt-free resume", async () => {
    const { fake, harness } = setup(advertise);
    const read = harness.readNativeGoal("prior", "C:/work");
    const q = fake.last();
    expect(q.options).toMatchObject({ resume: "prior", persistSession: false, tools: [] });
    await vi.waitFor(() => expect(q.inputs[0]?.message.content).toBe("/goal"));
    q.emit(local("Goal active: Reply OK (2 turns)\nLast check: Waiting (3 turns)"));
    expect(await read).toMatchObject({ objective: "Reply OK", checks: 2, lastReason: "Waiting (3 turns)" });
    expect(q.closed).toBe(true);
  });
});

describe("Claude effort", () => {
  const sonnet = "claude-sonnet-4-6", opus = "claude-opus-5-5";
  const project = (cwd: string) => join(cwd, ".claude", "settings.local.json");
  const folder = () => {
    const cwd = mkdtempSync(join(tmpdir(), "terret-effort-test-"));
    mkdirSync(join(cwd, ".claude"));
    return cwd;
  };

  it.each([undefined, { applied: { model: sonnet, effort: {} } }])("omits an unavailable runtime reading (%j)", async reported => {
    const { harness, fake } = setup(q => {
      if (!reported) Object.defineProperty(q, "getSettings", { value: undefined });
      else q.reportedSettings = reported;
    });
    const session = await harness.createSession({ cwd: "C:/work", mode: "default", model: sonnet });
    onTestFinished(() => session.close());
    onTestFinished(() => harness.dispose());
    await session.updateSettings({ effort: "low" });
    expect(session.settings().effortInfo).toBeUndefined();
    expect(await harness.draftEffort("C:/work", sonnet)).toEqual({ validated: true });
    expect(fake.queries.filter(q => q.options.persistSession === false).every(q => q.closed)).toBe(true);
  });

  it("rejects a model whose setModel acknowledgment misses the deadline", async () => {
    const { harness } = setup(q => { vi.spyOn(q, "setModel").mockImplementation(() => new Promise(() => {})); });
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const deadline = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => timeout(ms === 10_000 ? 10 : ms));
    try { expect(await harness.draftEffort("C:/work", opus)).toMatchObject({ validated: false, modelError: expect.any(String) }); }
    finally { deadline.mockRestore(); await harness.dispose(); }
  });

  it("reports failed validation when the SDK query cannot launch", async () => {
    const harness = new ClaudeHarness(ctx, { executable: process.execPath, query: () => { throw new Error("CLI launch failed"); } });
    try { expect(await harness.draftEffort("C:/work", opus)).toMatchObject({ validated: false, modelError: "CLI launch failed" }); }
    finally { await harness.dispose(); }
  });

  it("uses the current model's project effort when clearing a pin after a file edit", async () => {
    const cwd = folder(), file = project(cwd);
    const write = (opusEffort: string) => writeFileSync(file, JSON.stringify({ modelSettings: {
      [sonnet]: { effortLevel: "medium" }, [opus]: { effortLevel: opusEffort },
    } }));
    write("high");
    const { fake, harness } = setup(q => {
      let picked = q.options.model!;
      const settings = () => JSON.parse(readFileSync(file, "utf8"));
      const recommendation = () => picked === sonnet ? "high" : "medium";
      const inherited = () => settings().modelSettings[picked].effortLevel;
      let applied = q.options.effort ?? inherited();
      vi.spyOn(q, "getSettings").mockImplementation(async () => ({
        applied: { model: picked, effort: q.options.settingSources?.length === 0 ? recommendation()
          : q.options.persistSession === false ? inherited() : applied },
        sources: q.options.settingSources?.length === 0 ? [] : [{ source: "localSettings", settings: settings() }],
      }));
      const setModel = q.setModel, setFlags = q.applyFlagSettings;
      vi.spyOn(q, "setModel").mockImplementation(async model => {
        await setModel(model);
        picked = model ?? sonnet;
      });
      vi.spyOn(q, "applyFlagSettings").mockImplementation(async flags => {
        await setFlags(flags);
        if (flags.model) picked = flags.model;
        if ("effortLevel" in flags) applied = flags.effortLevel ?? recommendation();
      });
    });
    const session = await harness.createSession({ cwd, mode: "default", model: sonnet, effort: "low" });
    onTestFinished(async () => { await session.close(); await harness.dispose(); rmSync(cwd, { recursive: true, force: true }); });
    const { until } = collect(session);
    await until(e => e.type === "settings.updated" && e.settings.effortInfo?.effective === "low");
    expect(session.settings().effortInfo).toMatchObject({
      override: "low", effective: "low", inherited: { value: "medium", source: "project" }, recommended: "high",
    });
    expect((await session.updateSettings({ model: opus })).effortInfo).toMatchObject({
      effective: "low", inherited: { value: "high", source: "project" }, recommended: "medium",
    });
    write("xhigh");
    await vi.waitFor(() => expect(session.settings().effortInfo?.inherited?.value).toBe("xhigh"), { timeout: 4500 });
    const reset = await session.updateSettings({ effort: null });
    expect(reset).toMatchObject({ effort: null, effortInfo: { override: null, effective: "xhigh", recommended: "medium" } });
    expect(fake.queries[0]!.calls).toContainEqual({ method: "applyFlagSettings", args: [{ effortLevel: "xhigh", ultracode: false }] });
    expect(fake.queries.slice(1).every(q => q.options.effort === undefined)).toBe(true);
    write("high");
    await vi.waitFor(() => expect(session.settings().effortInfo?.effective).toBe("high"), { timeout: 4500 });
    await session.close();
    const resumed = await harness.resumeSession(session.handle(), { cwd, model: opus, mode: "default", effort: null });
    onTestFinished(() => resumed.close());
    await collect(resumed).until(e => e.type === "settings.updated" && e.settings.effortInfo?.effective === "high");
    const live = fake.queries.find(q => q.options.resume);
    expect(live?.options.effort).toBeUndefined();
  });

  it("keeps a pin after a failed inherited effort probe and retries without a cached failure", async () => {
    const cwd = folder();
    let broken = true;
    let effort = "low";
    const { harness, fake } = setup(q => {
      const inherited = q.options.persistSession === false && q.options.settingSources?.length !== 0;
      vi.spyOn(q, "getSettings").mockImplementation(async () => {
        if (inherited && broken) throw new Error("Probe unavailable");
        return { applied: { model: sonnet, effort: inherited ? "medium" : effort } };
      });
      const setFlags = q.applyFlagSettings;
      vi.spyOn(q, "applyFlagSettings").mockImplementation(async flags => {
        await setFlags(flags);
        if (q.options.persistSession !== false && flags.effortLevel) effort = flags.effortLevel;
      });
    });
    const session = await harness.createSession({ cwd, mode: "default", model: sonnet, effort: "low" });
    onTestFinished(async () => { await session.close(); await harness.dispose(); rmSync(cwd, { recursive: true, force: true }); });
    await collect(session).until(e => e.type === "settings.updated" && e.settings.effortInfo?.effective === "low");
    const live = fake.queries[0]!;
    await expect(session.updateSettings({ effort: null })).rejects.toThrow(/try again/i);
    expect(session.settings().effort).toBe("low");
    expect(live.calls.filter(c => c.method === "applyFlagSettings")).toEqual([]);
    broken = false;
    expect(await session.updateSettings({ effort: null })).toMatchObject({ effort: null, effortInfo: { effective: "medium" } });
    expect(live.calls).toContainEqual({ method: "applyFlagSettings", args: [{ effortLevel: "medium", ultracode: false }] });
  });

  it("uses the live unpinned query for inheritance", async () => {
    const cwd = folder();
    const { harness, fake } = setup(q => {
      q.reportedSettings = { applied: { model: opus, effort: q.options.persistSession === false ? "low" : "xhigh" },
        sources: [{ source: "userSettings", settings: { modelSettings: { [opus]: { effortLevel: "xhigh" } } } }] };
    });
    const session = await harness.createSession({ cwd, mode: "default", model: opus });
    onTestFinished(async () => { await session.close(); await harness.dispose(); rmSync(cwd, { recursive: true, force: true }); });
    await collect(session).until(e => e.type === "settings.updated" && !!e.settings.effortInfo);
    expect(session.settings().effortInfo).toEqual({
      override: null, effective: "xhigh", inherited: { value: "xhigh", source: "user" }, recommended: "low",
    });
    expect(fake.queries).toHaveLength(2);
    expect(fake.queries[1]!.options).toMatchObject({ settingSources: [], persistSession: false });
  });

  it("restores the configured Claude model on a live query while the Terret choice stays null", async () => {
    const { harness, fake } = setup();
    vi.spyOn(harness, "catalog").mockResolvedValue({
      models: [{ id: "haiku", resolvedModel: "claude-haiku-5-5", label: "Haiku 5.5", efforts: [], defaultEffort: null, isDefault: false }],
      configuredModel: "claude-haiku-5-5", defaultMode: "default", modes: [], commands: [],
    });
    const session = await harness.createSession({ cwd: "C:/work", mode: "default", model: "opus" });
    onTestFinished(() => session.close());
    const q = fake.last();
    expect(await session.updateSettings({ model: null })).toMatchObject({ model: null });
    expect(q.calls).toContainEqual({ method: "setModel", args: ["haiku"] });
    q.emit({ type: "system", subtype: "init", session_id: "s", model: "claude-haiku-5-5" });
    await vi.waitFor(() => expect(session.settings()).toMatchObject({ model: null, appliedModel: "claude-haiku-5-5" }));
  });

  it("keeps the previous model, re-reads it and marks only confirmed credit errors", async () => {
    let error = "429: Rate limit reached";
    const { fake, harness } = setup(q => {
      q.reportedSettings = { applied: { model: sonnet, effort: "high" } };
      vi.spyOn(q, "setModel").mockImplementation(async model => {
        if (model === opus && error) throw Object.assign(new Error(error), { errorClass: "control_request_failed" });
      });
    });
    const cwd = "C:/work";
    const session = await harness.createSession({ cwd, mode: "default", model: sonnet });
    onTestFinished(() => session.close());
    onTestFinished(() => harness.dispose());
    await expect(session.updateSettings({ model: opus })).rejects.toThrow(error);
    expect(session.settings()).toMatchObject({ model: sonnet, effortInfo: { effective: "high" } });
    expect(await harness.draftEffort(cwd, opus)).toEqual({ validated: false, modelUnavailable: true, modelError: error });
    error = "";
    expect((await harness.draftEffort(cwd, opus)).validated).toBe(true);
    error = "429: Usage credits are required for this model";
    const current = fake.queries[0]!;
    const reads = current.calls.filter(c => c.method === "getSettings").length;
    await expect(session.updateSettings({ model: opus })).rejects.toThrow(error);
    expect(current.calls.filter(c => c.method === "getSettings")).toHaveLength(reads + 1);
    expect(session.settings()).toMatchObject({ model: sonnet, effortInfo: { effective: "high" } });
    expect(await harness.draftEffort(cwd, opus)).toMatchObject({ validated: false, creditGated: true, modelError: error });
    error = "";
    expect(await harness.draftEffort(cwd, opus)).toMatchObject({ validated: true, creditGated: true });
  });

  it("reads both draft scopes, reuses warm queries and drops their cache after invalidation", async () => {
    const cwd = folder();
    vi.stubEnv("CLAUDE_CODE_EFFORT_LEVEL", "max");
    const { fake, harness } = setup(q => {
      let picked = q.options.model!;
      const setModel = q.setModel, applyFlags = q.applyFlagSettings;
      vi.spyOn(q, "setModel").mockImplementation(async model => { await setModel(model); picked = model ?? sonnet; });
      vi.spyOn(q, "applyFlagSettings").mockImplementation(async flags => {
        await applyFlags(flags);
        if (flags.model) picked = flags.model;
      });
      vi.spyOn(q, "getSettings").mockImplementation(async () => {
        const isolated = q.options.settingSources?.length === 0;
        return { applied: { model: picked, effort: isolated ? "low" : "max" },
          sources: isolated ? [] : [{ source: "projectSettings", settings: { effortLevel: "medium" } }] };
      });
    });
    onTestFinished(async () => { vi.unstubAllEnvs(); await harness.dispose(); rmSync(cwd, { recursive: true, force: true }); });
    const args = ["--setting-sources", "project,local", "--effort", "medium"];
    harness.configureCli({ executable: process.execPath, extraArgs: args });
    const [first, same] = await Promise.all([harness.draftEffort(cwd, sonnet), harness.draftEffort(cwd, sonnet)]);
    expect(same).toEqual(first);
    expect(first.effortInfo).toEqual({ override: null, effective: "max", environmentLocked: true,
      inherited: { value: "max", source: "environment" }, recommended: "low" });
    expect(fake.queries).toHaveLength(2);
    const scoped = fake.queries.find(q => q.options.settingSources === undefined)!;
    const isolated = fake.queries.find(q => q.options.settingSources?.length === 0)!;
    expect(scoped.options.executableArgs).toEqual(args);
    expect(scoped.options.env?.CLAUDE_CODE_EFFORT_LEVEL).toBe("max");
    expect(isolated.options.executableArgs).toBeUndefined();
    expect(isolated.options.env).not.toHaveProperty("CLAUDE_CODE_EFFORT_LEVEL");
    expect(await harness.draftEffort(cwd, opus)).toEqual(first);
    expect(fake.queries).toHaveLength(2);
    expect(scoped.calls).toContainEqual({ method: "setModel", args: [opus] });
    expect(isolated.calls).toContainEqual({ method: "applyFlagSettings", args: [{ model: opus }] });
    for (const q of fake.queries) {
      expect(q.options.persistSession).toBe(false);
      expect(q.options.effort).toBeUndefined();
      expect(q.inputs).toEqual([]);
    }
    harness.invalidate();
    expect(scoped.closed && isolated.closed).toBe(true);
    expect(await harness.draftEffort(cwd, opus)).toEqual(first);
    expect(fake.queries).toHaveLength(4);
  });

  it("discards draft answers from before a project edit and retries with fresh queries", async () => {
    const cwd = folder(), file = project(cwd);
    writeFileSync(file, "{}");
    let unblock!: (value: unknown) => void;
    const blocked = new Promise(resolve => { unblock = resolve; });
    let delay = true;
    const { fake, harness } = setup(q => {
      if (delay) vi.spyOn(q, "getSettings").mockReturnValue(blocked);
      else q.reportedSettings = { applied: { model: q.options.model, effort: q.options.settingSources?.length === 0 ? "low" : "medium" } };
    });
    onTestFinished(async () => { await harness.dispose(); rmSync(cwd, { recursive: true, force: true }); });
    const old = harness.draftEffort(cwd, opus);
    await vi.waitFor(() => expect(fake.queries).toHaveLength(2));
    writeFileSync(file, '{"effortLevel":"medium"}');
    unblock({ applied: { model: opus, effort: "high" } });
    expect(await old).toMatchObject({ validated: false, modelError: expect.any(String) });
    delay = false;
    const fresh = await harness.draftEffort(cwd, opus);
    expect(fresh.effortInfo?.effective).toBe("medium");
    expect(fresh.effortInfo?.inherited).toEqual({ value: "medium", source: undefined });
    expect(fake.queries).toHaveLength(4);
    await harness.dispose();
    for (const q of fake.queries) {
      expect(q.closed).toBe(true);
      expect(q.options.persistSession).toBe(false);
      expect(q.inputs).toEqual([]);
    }
  });
});

describe("ClaudeSession", () => {
  it("starts and reads back Don't ask and refuses to send after an unconfirmed change", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "dontAsk" });
    onTestFinished(() => session.close());
    expect(fake.last().options.permissionMode).toBe("dontAsk");
    await vi.waitFor(() => expect(session.settings().permissionReport?.label).toBe("dontAsk"));
    fake.last().reportedModeOverride = "bypassPermissions";
    await expect(session.updateSettings({ mode: "default" })).rejects.toThrow("did not confirm");
    await expect(session.send([{ type: "text", text: "Never sent" }])).rejects.toThrow("did not confirm");
    expect(fake.last().inputs).toEqual([]);
  });

  it("holds Plan input when Claude does not report a permission mode", async () => {
    const { fake, harness } = setup(q => { q.reportedModeOverride = null; });
    const live = await harness.createSession({ cwd: "C:/work", mode: "default", planMode: true });
    onTestFinished(() => live.close());
    await expect(live.send(text("Stay in Plan"))).rejects.toThrow("did not confirm");
    expect(fake.last().inputs).toEqual([]);
  });

  it("holds steering after Claude reports a wider mode", async () => {
    const { fake, harness } = setup();
    const live = await harness.createSession({ cwd: "C:/work", mode: "dontAsk" });
    onTestFinished(() => live.close());
    const { until } = collect(live);
    await live.send(text("First"));
    fake.last().emit({ type: "system", subtype: "status", permissionMode: "bypassPermissions" });
    await until(e => e.type === "settings.updated" && e.settings.permissionReport?.mode === "bypassPermissions");
    await expect(live.steer!(text("Hold this"))).rejects.toThrow("did not confirm");
    expect(fake.last().inputs).toHaveLength(1);
  });

  it("requires removed launch grants to disappear even if settings grant the same folder", async () => {
    const folder = "C:/previous";
    const { fake, harness } = setup();
    const live = await harness.createSession({ cwd: "C:/work", mode: "default", folders: { cwd: "C:/work", extraRoots: [] } });
    onTestFinished(() => live.close());
    const check = vi.spyOn(fake.last(), "listPermissionRules");
    const state = { originalCwd: "C:/work", rules: [], managedOnly: false };
    check.mockResolvedValueOnce({ state: { ...state, workspaceDirectories: [{ path: folder, source: "cliArg" }] } });
    await expect(live.readWorkspace!()).resolves.toHaveProperty("note", "Claude Code did not confirm the requested working folders.");
    check.mockResolvedValueOnce({ state: { ...state, workspaceDirectories: [{ path: folder, source: "projectSettings" }] } });
    await expect(live.readWorkspace!()).resolves.not.toHaveProperty("note");
  });

  it("saves the scoped style and current model's user effort with the SDK without starting a turn", async () => {
    const { fake, harness } = setup();
    const cwd = mkdtempSync(join(tmpdir(), "native-defaults-"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(cwd, "cli"));
    onTestFinished(() => {
      vi.unstubAllEnvs();
      rmSync(cwd, { recursive: true, force: true });
    });
    const context = { chatDirectory: cwd, readLayers: () => harness.configuration.layers(cwd), applyLive: async () => false };
    const target = { file: claudeSettingsFile("local", cwd), version: "missing" };
    await harness.configuration.write(cwd, { ...target, key: "outputStyle", scope: "local", value: "Learning" }, context);
    expect(fake.last().calls).toContainEqual({ method: "updateSettings", args: ["localSettings", { outputStyle: "Learning" }] });
    await harness.configuration.write(cwd, { ...target, file: claudeSettingsFile("user"), key: "modelEffort", scope: "user", model: "sonnet", value: "high" }, context);
    expect(fake.last().options).toMatchObject({ cwd, model: "sonnet", persistSession: false });
    expect(fake.last().calls).toContainEqual({ method: "updateSettings", args: ["userSettings", { effortLevel: "high" }] });
    expect(fake.last().closed).toBe(true);
    expect(fake.last().inputs).toEqual([]);
  });

  it("maps SDK memory recalls and low-priority memory notifications to quiet notices", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "default" });
    onTestFinished(() => session.close());
    const { until } = collect(session);
    fake.last().emit({ type: "system", subtype: "memory_recall", mode: "select", memories: [{ path: "topic.md", scope: "personal" }] },
      { type: "system", subtype: "notification", priority: "low", key: "memory-saved", text: "Saved a memory" });
    for (const text of ["Recalled from memory · topic.md", "Saved a memory"]) {
      await until(e => e.type === "item.completed" && e.item.kind === "notice" && e.item.level === "info" && e.item.text === text);
    }
  });

  it("reads the full SDK context breakdown against the reported raw window", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "default" });
    onTestFinished(() => session.close());
    expect(await session.readContextUsage!()).toEqual({
      used: 125, window: 1000, percentage: 13, recordedAt: expect.any(Number),
      categories: [
        { name: "Messages", tokens: 125, deferred: false },
        { name: "Deferred tools", tokens: 32, deferred: true },
        { name: "Free space", tokens: 875, deferred: false },
      ],
    });
    expect(fake.last().calls).toContainEqual({ method: "getContextUsage", args: [{ detail: "full" }] });
  });

  it("updates one hook notice and the background task without claiming or ending a foreground turn", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "default" });
    onTestFinished(() => session.close());
    const { events, until } = collect(session);
    const view = () => events.reduce(applySessionEvent, emptyView(session.settings()));
    const q = fake.last();
    expect(q.options.includeHookEvents).toBe(true);
    const hook = { type: "system", hook_id: "check", hook_name: "Lint", hook_event: "PostToolUse" };
    q.emit({ ...hook, subtype: "hook_started" },
      { type: "system", subtype: "task_progress", task_id: "task", description: "Reading files" },
      { ...hook, subtype: "hook_progress", stdout: "Checking source" });
    await until(e => e.type === "item.updated" && e.item.kind === "notice");
    expect(view()).toMatchObject({ status: "idle", activeTurnId: null,
      items: [{ kind: "notice", turnId: null, text: "PostToolUse hook Lint running." }],
      children: [{ taskId: "task", progress: "Reading files" }] });
    const { turnId } = await session.send(text("next message"));
    q.emit({ type: "system", subtype: "task_progress", task_id: "task", summary: "Read 5 files", description: "Reading" },
      { ...hook, subtype: "hook_response", outcome: "error", exit_code: 2, output: "Private output", stderr: "Fix the import" });
    await until(e => e.type === "item.completed" && e.item.kind === "notice");
    expect(view()).toMatchObject({ status: "working", activeTurnId: turnId, children: [{ progress: "Read 5 files", rootTurnId: null }] });
    expect(view().items.filter(i => i.kind === "notice")).toMatchObject([{ turnId: null, level: "warning", text: "PostToolUse hook Lint failed (exit code 2)." }]);
    expect(JSON.stringify(events)).not.toMatch(/Checking source|Fix the import|Private output/);
    expect(events.filter(e => e.type === "turn.started")).toHaveLength(1);
    expect(events.filter(e => e.type === "turn.completed")).toEqual([]);
  });

  it.each([null, "parent"])("streams tool JSON for parent %s until authoritative tool input arrives", async parent => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "default" });
    onTestFinished(() => session.close());
    const { events } = collect(session);
    const q = fake.last();
    const scope = { parent_tool_use_id: parent };
    const frame = (event: object) => ({ type: "stream_event", ...scope, event });
    q.emit(frame({ type: "message_start", message: { id: "msg" } }),
      frame({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "cmd", name: "Bash", input: {} } }),
      frame({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"command":"' } }),
      frame({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: 'git diff' } }));
    const rows = () => {
      const view = events.reduce(applySessionEvent, emptyView(session.settings()));
      return parent ? view.children?.[0]?.items : view.items;
    };
    await vi.waitFor(() => expect(rows()).toMatchObject([{ id: "cmd", partialInput: '{"command":"git diff', changes: [] }]));
    q.emit(frame({ type: "content_block_stop", index: 1 }),
      assistant("msg", [{ type: "tool_use", id: "cmd", name: "Bash", input: { command: "git status" } }], scope));
    await vi.waitFor(() => expect(rows()).toMatchObject([{ id: "cmd", status: "in_progress", title: "git status", input: { command: "git status" } }]));
    expect(rows()?.[0]).not.toHaveProperty("partialInput");
    q.emit(toolResult("cmd", "clean", scope));
    await vi.waitFor(() => expect(rows()).toMatchObject([{ id: "cmd", status: "completed", output: "clean" }]));
    if (parent) expect(events.some(e => e.type === "turn.started")).toBe(false);
  });
  it("recovers a saved Task row using the SDK child transcript without launching a query", async () => {
    const fake = fakeQueryFactory();
    const harness = new ClaudeHarness(ctx, { executable: process.execPath, query: fake.factory, getSessionInfo: fake.getSessionInfo,
      listSubagents: async () => ["agent-id"], getSubagentMessages: async () => [{
        type: "assistant", uuid: "response", session_id: "saved", parent_tool_use_id: "tool-id", parent_agent_id: null,
        message: { content: [{ type: "text", text: "Saved response" }] },
      }] });
    const children = await harness.history.readChildren({ harness: "claude", cwd: "C:/work", nativeId: "saved" }, [{
      kind: "tool", tool: "subagent", name: "Task", title: "Review", id: "tool-id", turnId: "root-turn", status: "completed",
      changes: [], output: null, exitCode: null, durationMs: null, startedAt: null, completedAt: null,
    }]);
    expect(children).toMatchObject([{ id: "tool-id", taskId: "agent-id", parentId: "saved", rootTurnId: "root-turn", items: [{ text: "Saved response" }] }]);
    expect(fake.queries).toHaveLength(0);
  });

  it("reconciles a saved background launch against the CLI's task outcome", async () => {
    const home = mkdtempSync(join(tmpdir(), "claude-task-"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", home);
    onTestFinished(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });
    const cwd = join(home, "work");
    const { claudeProjectName } = await import("../src/transcripts.ts");
    const folder = join(home, "projects", claudeProjectName(cwd));
    mkdirSync(folder, { recursive: true });
    const harness = new ClaudeHarness(ctx, { listSubagents: async () => ["worker"], getSubagentMessages: async () => [{
      type: "assistant", uuid: "a", session_id: "s", parent_tool_use_id: "launch", parent_agent_id: null, message: { content: [] },
    }] });
    const row = { id: "launch", kind: "tool", tool: "subagent", name: "Agent", backgrounded: true, title: "Review", status: "completed",
      turnId: "t", startedAt: 1, completedAt: 2, changes: [], exitCode: null, durationMs: null, output: null } as const;
    const read = () => harness.history.readChildren({ harness: "claude", cwd, nativeId: "s" }, [{ ...row, changes: [] }]);
    expect(await read()).toMatchObject([{ status: "in_progress", detached: true, completedAt: undefined }]);
    writeFileSync(join(folder, "s.jsonl"), JSON.stringify({ type: "user", origin: { kind: "task-notification", runId: "1" },
      timestamp: new Date(500).toISOString(), message: { content: "<task-notification><task-id>worker</task-id><status>failed</status></task-notification>" } }));
    expect(await read()).toMatchObject([{ status: "failed", completedAt: 500, runId: "1", detached: undefined }]);
  });

  it("separates native subagents from background shell tasks during server shutdown", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "default" });
    onTestFinished(() => session.close());
    const { events, until } = collect(session);
    await session.send(text("delegate"));
    const task = { type: "system", subtype: "task_started", description: "Check" };
    fake.last().emit({ ...task, task_id: "shell", task_type: "local_bash" },
      { ...task, task_id: "worker", task_type: "local_agent", subagent_type: "explorer" });
    await until(e => e.type === "child.updated" && e.child.agentRole === "explorer");
    await session.close("server-restart");
    const view = events.reduce(applySessionEvent, emptyView(session.settings()));
    expect(view.children.find(c => c.id === "shell")?.subagent).toBeUndefined();
    expect(view.children.find(c => c.id === "worker")).toMatchObject({ subagent: { harness: "claude" }, status: "in_progress" });
  });

  it("keeps the launch row across a new SendMessage run and ignores late progress", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "default" });
    onTestFinished(() => session.close());
    const { events, until } = collect(session);
    await session.send(text("delegate"));
    const task = { type: "system", task_id: "worker", task_type: "local_agent", description: "Review" };
    const start = { ...task, subtype: "task_started", run_id: "1", tool_use_id: "launch" };
    fake.last().emit(start, { ...task, subtype: "task_notification", run_id: "1", status: "completed" },
      { ...start, run_id: "2", tool_use_id: "send" }, { ...start, tool_use_id: "stale" },
      assistant("resume", [{ type: "text", text: "Resumed" }], { parent_tool_use_id: "launch" }),
      { ...task, subtype: "task_updated", run_id: "2", patch: { status: "killed", end_time: 3000 } },
      { ...task, subtype: "task_progress", run_id: "2", tool_use_id: "send", description: "Late" },
      assistant("marker", [{ type: "text", text: "Done" }]));
    await until(e => "item" in e && e.item.kind === "assistant_message" && e.item.text === "Done");
    const children = events.reduce(applySessionEvent, emptyView(session.settings())).children;
    expect(children).toHaveLength(1);
    expect(children[0]).toMatchObject({ id: "launch", runId: "2", status: "interrupted", completedAt: 3000,
      stopId: undefined, items: [{ text: "Resumed" }] });
  });

  it("recovers the original launch tool from Claude storage on a cold SendMessage resume", async () => {
    const fake = fakeQueryFactory();
    const getSubagentMessages = vi.fn(async () => [{ type: "assistant" as const, uuid: "old", session_id: "saved",
      parent_tool_use_id: "original", parent_agent_id: null, message: { content: [] } }]);
    const harness = new ClaudeHarness(ctx, { executable: process.execPath, query: fake.factory, getSessionInfo: fake.getSessionInfo, getSubagentMessages });
    const session = await harness.resumeSession({ harness: "claude", nativeId: "saved", cwd: "C:/work" }, { cwd: "C:/work", mode: "default" });
    onTestFinished(() => session.close());
    const { events, until } = collect(session);
    await session.send(text("continue"));
    fake.last().emit({ type: "system", subtype: "task_started", task_type: "local_agent", task_id: "agent",
      tool_use_id: "send", run_id: "2", description: "Resumed" },
      assistant("child", [{ type: "text", text: "Back" }], { parent_tool_use_id: "original" }));
    await until(e => e.type === "child.item");
    expect(getSubagentMessages).toHaveBeenCalledWith("saved", "agent", { dir: "C:/work", limit: 1 });
    expect(events.reduce(applySessionEvent, emptyView(session.settings())).children).toMatchObject([
      { id: "original", stopId: "agent", items: [{ text: "Back" }] },
    ]);
  });

  it("settles root and child previews against their own streamed block IDs", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "default" });
    onTestFinished(() => session.close());
    const { events, until } = collect(session);
    await session.send(text("delegate"));
    const child = (id: string) => ({ parent_tool_use_id: id });
    const childStream = (id: string, index: number) => streamText("msg", index, [id]).map(frame => ({ ...frame, ...child(id) }));
    fake.last().emit(
      ...streamText("msg", 0, ["root"]), ...childStream("first", 1), ...childStream("second", 2),
      assistant("msg", text("second"), child("second")), assistant("msg", text("first"), child("first")),
      assistant("msg", text("root")), result(),
    );
    await until(e => e.type === "turn.completed");
    const children = events.filter(e => e.type === "child.item" && e.event.type === "item.completed");
    expect(children).toMatchObject([
      { childId: "second", event: { item: { id: "msg:2", text: "second" } } },
      { childId: "first", event: { item: { id: "msg:1", text: "first" } } },
    ]);
    expect(events).toContainEqual(expect.objectContaining({ type: "item.completed", item: expect.objectContaining({ id: "msg:0", text: "root" }) }));
  });

  it("keeps remote launch receipts open and consumes the native Agent result metadata", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "default" });
    onTestFinished(() => session.close());
    const { events, until } = collect(session);
    await session.send(text("delegate"));
    const agent = (id: string) => ({ type: "tool_use", id, name: "Agent", input: { description: id, isolation: "worktree" } });
    fake.last().emit(assistant("tools", [agent("remote"), agent("local")]),
      toolResult("remote", "launched", { tool_use_result: { status: "remote_launched", taskId: "remote-task" } }),
      toolResult("local", "done", { tool_use_result: { status: "completed", agentId: "local-task", resolvedModel: "model",
        totalDurationMs: 500, worktreePath: "C:/child" } }));
    await until(e => e.type === "child.updated" && e.child.id === "local" && e.child.status === "completed");
    const [remote, local] = events.reduce(applySessionEvent, emptyView(session.settings())).children;
    expect(remote).toMatchObject({ status: "in_progress", backgrounded: true, stopId: undefined });
    expect(local).toMatchObject({ cwd: "C:/child", subagent: { model: "model" } });
    expect(local!.completedAt! - local!.startedAt!).toBe(500);
  });

  it("links nested agent transcripts and task progress, and stops only the selected task", async () => {
    const { fake, harness } = setup();
    const recordSubagentEdit = vi.fn();
    const session = await harness.createSession({ cwd: "C:/work", mode: "default", recordSubagentEdit });
    onTestFinished(() => session.close());
    const { events, until } = collect(session);
    const q = fake.last();
    expect(q.options).toMatchObject({ forwardSubagentText: true, perTaskStopAffordance: true });
    const { turnId } = await session.send(text("delegate"));
    const agent = (id: string) => ({ type: "tool_use", id, name: "Agent", input: { description: id } });
    const nested = { parent_tool_use_id: "inner" };
    q.emit(assistant("root", [agent("outer")]), assistant("a", [agent("inner")], { parent_tool_use_id: "outer" }),
      { type: "system", subtype: "task_started", task_id: "task-2", tool_use_id: "inner", description: "Edit a file" },
      assistant("inner-message", [], { ...nested, message: { id: "inner-message", model: "child-model", content: [{ type: "text", text: "Looking" }] } }),
      assistant("inner-message", [{ type: "text", text: "Found it" }], nested),
      assistant("edit-message", [{ type: "tool_use", name: "Edit", id: "edit", input: { file_path: "one.ts", old_string: "a", new_string: "b" } }], nested),
      toolResult("edit", "done", nested),
      { type: "system", subtype: "task_progress", task_id: "task-2", description: "editing", summary: "Checking the edit" });
    await until(e => e.type === "child.updated" && e.child.progress === "Checking the edit");
    const view = () => events.reduce(applySessionEvent, emptyView(session.settings()));
    expect(view().children).toMatchObject([{ id: "outer", parentItemId: "outer", rootTurnId: turnId },
      { id: "inner", subagent: { harness: "claude", model: "child-model" }, startedAt: expect.any(Number), parentId: "outer", taskId: "task-2", stopId: "task-2", progress: "Checking the edit",
        items: [{ text: "Looking" }, { text: "Found it" }, { id: "edit", kind: "tool", output: "done" }] }]);
    expect(recordSubagentEdit).toHaveBeenCalledExactlyOnceWith(turnId, "edit", expect.arrayContaining([expect.objectContaining({ path: "one.ts" })]));
    await session.stopChild!("inner", "task-2");
    expect(q.calls).toContainEqual({ method: "stopTask", args: ["task-2"] });
    expect(q.calls.some(c => c.method === "interrupt")).toBe(false);
    q.emit({ type: "system", subtype: "task_notification", task_id: "task-2", status: "stopped", summary: "Stopped" });
    await until(e => e.type === "child.updated" && e.child.status === "interrupted");
    expect(view().children[1]?.completedAt).toEqual(expect.any(Number));
    expect(view().activeTurnId).toBe(turnId);
    await expect(session.stopChild!("inner", "task-2")).rejects.toThrow();
  });

  it.each(["parent stop", "child stop", "stopped notification", "failed", "completed"])("settles streamed child output after %s", async ending => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "default" });
    onTestFinished(() => session.close());
    const { events, until } = collect(session);
    const q = fake.last(), scope = { parent_tool_use_id: "agent" };
    await session.send(text("delegate"));
    const task = { type: "system", task_id: "task", tool_use_id: "agent" };
    q.emit(assistant("parent", [{ type: "tool_use", id: "agent", name: "Agent", input: {} }]),
      { ...task, subtype: "task_started", description: "Investigate" },
      ...streamText("child", 0, ["partial"]).map(frame => ({ ...frame, ...scope })));
    await until(e => e.type === "child.item" && e.event.type === "item.delta");
    if (ending === "parent stop") await session.interrupt();
    if (ending === "child stop") await session.stopChild!("agent", "task");
    if (ending === "stopped notification" || ending === "completed") {
      q.emit({ ...task, subtype: "task_notification", status: ending === "completed" ? "completed" : "stopped", summary: "Done" });
    }
    const receipt = toolResult("agent", "");
    receipt.message.content[0]!.is_error = ending !== "completed";
    q.emit(receipt, result());
    await until(e => e.type === "turn.completed");
    const status = ending === "failed" || ending === "completed" ? ending : "interrupted";
    const view = events.reduce(applySessionEvent, emptyView(session.settings()));
    expect(view.children).toMatchObject([{ status, items: [{ text: "partial", status, completedAt: expect.any(Number) }] }]);
    expect(view.items.find(i => i.id === "agent")?.status).toBe(status);
  });

  it.each(["fastMode", "outputStyle", "reinitialize"] as const)("reports a launch %s failure and requires mode readback", async step => {
    const { harness } = setup(q => {
      if (step === "reinitialize") vi.spyOn(q, "reinitialize").mockImplementationOnce(() => { throw new Error("unavailable"); });
      else {
        const apply = q.applyFlagSettings;
        vi.spyOn(q, "applyFlagSettings").mockImplementation(flags => {
          if (step in flags) throw new Error("unavailable");
          return apply(flags);
        });
      }
    });
    const session = await harness.createSession({ cwd: "C:/work", mode: "default", options: { adapterOptions: { fastMode: true }, launchOutputStyles: ["Concise"] } });
    const { until } = collect(session);
    if (step === "reinitialize") await expect(session.send(text("first"))).rejects.toThrow("did not confirm");
    else await session.send(text("first"));
    const notice = step === "fastMode" ? "Could not set Fast mode" : step === "outputStyle" ? "Could not set output style" : "Could not read Claude settings";
    await until(e => e.type === "item.completed" && e.item.kind === "notice" && e.item.text === notice + ": unavailable");
    if (step === "fastMode") expect(session.settings()).toMatchObject({ fastModeState: "off", adapterOptions: { outputStyle: "Concise" } });
    if (step === "outputStyle") expect(session.settings()).toMatchObject({ fastModeState: "on", adapterOptions: { outputStyle: "Learning" } });
    await session.close();
  });

  it("inherits native permissions and applies the first installed output style before sending", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "default", options: { inheritPermissionMode: true, launchOutputStyles: ["Removed", "Concise"] } });
    const q = fake.last();
    await session.send(text("first"));
    expect(q.options).not.toHaveProperty("permissionMode");
    expect(session.settings().adapterOptions?.outputStyle).toBe("Concise");
    const flags = q.calls.filter(c => c.method === "applyFlagSettings").map(c => c.args);
    expect(flags).toEqual([[{ outputStyle: "Concise" }]]);
    expect(q.calls.some(c => c.method === "updateSettings")).toBe(false);
    await session.updateSettings({ adapterOptions: { outputStyle: "Learning" } });
    expect(q.calls.at(-1)?.args).toEqual([{ outputStyle: null }]);
    expect(session.settings().launchOutputStyles).toBeUndefined();
    await session.close();
  });

  it.each(ReviewEffort.options)("runs local code-review targets at %s effort", async effort => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "default" });
    const { until } = collect(session);
    const q = fake.last();
    q.commands.push({ name: "code-review", description: "Review the current diff", argumentHint: "", builtin: true });
    expect(await supportsReview(q)).toBe(true);
    const cases = [
      [{ type: "currentDiff" }, ""],
      [{ type: "baseBranch", branch: "refs/remotes/origin/main" }, " refs/remotes/origin/main"],
      [{ type: "path", path: "src/my file.ts" }, ' "./src/my file.ts"'],
      [{ type: "path", path: "42" }, " ./42"],
    ] as const;
    for (const [target, suffix] of cases) {
      const { turnId } = await session.review!({ harness: "claude", target, effort });
      const expected = "/code-review " + effort + suffix;
      await vi.waitFor(() => expect(q.inputs.at(-1)?.message.content).toEqual([{ type: "text", text: expected }]));
      q.emit(assistant(turnId, [{ type: "text", text: "Review finding" }]), result());
      await until(e => e.type === "item.completed" && e.item.turnId === turnId && e.item.kind === "assistant_message" && e.item.text === "Review finding");
      await until(e => e.type === "turn.completed" && e.turnId === turnId);
    }
    await session.close();
  });

  it("sends the full PR URL without rechecking command capabilities", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "default" });
    const q = fake.last();
    const capabilities = vi.spyOn(q, "supportedCommands");
    const target = { type: "pullRequest", repository: "https://github.com/org/repo", number: 42, fix: false, comment: true } as const;
    await session.review!({ harness: "claude", effort: "low", target });
    await vi.waitFor(() => expect(q.inputs.at(-1)?.message.content).toEqual([{ type: "text", text: "/code-review low --comment https://github.com/org/repo/pull/42" }]));
    expect(capabilities).not.toHaveBeenCalled();
    await session.close();
  });

  it("requires Claude's native command and rejects option-bearing targets", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "default" });
    const review = { harness: "claude", effort: "low", target: { type: "currentDiff" } } as const;
    fake.last().commands.push({ name: "review", description: "", argumentHint: "" });
    expect(await supportsReview(fake.last())).toBe(false);
    await expect(session.review!(review)).rejects.toThrow("unavailable");
    expect(fake.last().inputs).toEqual([]);
    for (const flag of ["--fix", "--comment", "--post"]) {
      for (const path of [flag, "src " + flag, 'src" ' + flag, "src\n" + flag]) {
        expect(CodeReview.safeParse({ ...review, target: { type: "path", path } }).success).toBe(false);
      }
      expect(CodeReview.safeParse({ ...review, target: { type: "baseBranch", branch: "refs/heads/main " + flag } }).success).toBe(false);
    }
    await session.close();
  });

  it.each(["utf8", "utf16le"] as const)("sends PDF bytes and complete %s text as native document blocks", async encoding => {
    const dir = mkdtempSync(join(tmpdir(), "claude-documents-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: dir, mode: "ask" });
    onTestFinished(() => session.close());
    const pdf = Buffer.from("%PDF-1.7\n%\xff\n1 0 obj\n<< /Type /Pages /Count 1 >>\nendobj\n", "latin1");
    const body = "one,π\r\ntwo,三\r\n";
    const pdfPath = join(dir, "stored.pdf"), textPath = join(dir, "stored.csv");
    writeFileSync(pdfPath, pdf);
    const textBytes = Buffer.from(encoding === "utf16le" ? "\ufeff" + body : body, encoding);
    writeFileSync(textPath, textBytes);
    await session.send([
      { type: "document", path: pdfPath, name: "brief.pdf", mediaType: "application/pdf", size: pdf.length },
      { type: "document", path: textPath, name: "notes.csv", mediaType: "text/plain", size: textBytes.length },
    ]);
    await vi.waitFor(() => expect(fake.last().inputs[0]?.message.content).toEqual([
      { type: "document", title: "brief.pdf", source: { type: "base64", media_type: "application/pdf", data: pdf.toString("base64") } },
      { type: "document", title: "notes.csv", source: { type: "text", media_type: "text/plain", data: body } },
    ]));
  });

  it("counts the bytes on disk and keeps rejected PDFs out of subsequent turns and steers", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "claude-page-limit-"));
    onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
    const { harness, fake } = setup();
    const session = await harness.createSession({ cwd, mode: "ask" });
    onTestFinished(() => session.close());
    const { until } = collect(session);
    const path = join(cwd, "brief.pdf");
    const pdf = { type: "document", name: "Brief.pdf", path, mediaType: "application/pdf", size: 1, pages: 1 } as const;
    function pages(n: number) { writeFileSync(path, `%PDF-1.6\n4 0 obj << /Type /Pages /Count ${n} >> endobj`); }
    writeFileSync(path, "%PDF-1.6");
    await expect(session.send([pdf])).rejects.toThrow(/count the pages in Brief.pdf/);
    pages(250);
    await expect(session.send([pdf])).rejects.toThrow(/100 pages/);
    pages(60);
    await session.send([pdf]);
    fake.last().emit(result());
    await until(e => e.type === "turn.completed");
    pages(41);
    await expect(session.send([pdf])).rejects.toThrow(/100 pages/);
    pages(40);
    await session.send([pdf]);
    pages(1);
    await expect(session.steer!([pdf])).rejects.toThrow(/100 pages/);
    await session.steer!(text("continue"));
    await vi.waitFor(() => expect(fake.last().inputs).toHaveLength(3));
  });

  it("restores the encoded byte budget from saved usage without reopening old documents and drops pending counts across revisions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-doc-rev-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const docPath = join(dir, "a.txt");
    writeFileSync(docPath, "hello");
    const { fake, harness } = setup();
    let revision = 1;
    let usage = { bytes: 31_999_900, pages: 0 };
    const session = await harness.resumeSession({ nativeId: "saved", harness: "claude", cwd: "C:/project" }, {
      cwd: "C:/project", mode: "ask",
      documents: { usage: () => ({ revision, usage, hasPrompt: () => false }) },
    });
    const { until } = collect(session);
    onTestFinished(() => session.close());
    await expect(session.send(text("x".repeat(100)))).rejects.toThrow(/32 MB/);
    usage = { bytes: 31_999_800, pages: 0 };
    await session.send([{ type: "document", name: "a.txt", path: docPath, mediaType: "text/plain" }]);
    await vi.waitFor(() => expect(fake.last().inputs).toHaveLength(1));
    fake.last().emit(result());
    await until(e => e.type === "turn.completed");

    await expect(session.send(text("x".repeat(100)))).rejects.toThrow(/32 MB/);
    revision = 2;
    await session.send(text("x".repeat(100)));
    await vi.waitFor(() => expect(fake.last().inputs).toHaveLength(2));
  });

  it.each(["accept", "cancel", "decline"] as const)("returns an MCP %s with content only on accept", async action => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until } = collect(session);
    const schema = { type: "object", required: ["count"], properties: { count: { type: "integer" }, enabled: { type: "boolean" } } };
    const answer = fake.last().options.onElicitation!({ serverName: "calendar", message: "Choose", requestedSchema: schema },
      { requestId: "el", signal: signal() });
    expect(await until(e => e.type === "request.opened")).toMatchObject({ request: { mode: "form", schema } });
    await expect(session.respond("el", { kind: "decision", decision: "allow" })).rejects.toThrow(/Submit the MCP form/);
    await expect(session.respond("el", { kind: "elicitation", action: "accept", content: {} })).rejects.toThrow(/count/);
    const content = { count: 3, enabled: false };
    await session.respond("el", { kind: "elicitation", action, content });
    expect(await answer).toEqual(action === "accept" ? { action, content } : { action });
    await session.close();
  });

  it("denies selected MCP servers at query launch and never replays a persistent toggle", async () => {
    const { harness, fake } = setup();
    const config = { cwd: "C:/work", mode: "ask" as const,
      toolServers: [{ kind: "sdk" as const, name: "terret", instance: {} }],
      mcpChoices: { calendar: false, terret: false, inherited: true } };
    const session = await harness.createSession(config);
    const handle = session.handle();
    await session.close();
    const resumed = await harness.resumeSession(handle, config);
    await resumed.close();
    for (const q of fake.queries) {
      expect(q.options.settings).toEqual({ deniedMcpServers: [{ serverName: "calendar" }] });
      expect(q.calls.map(c => c.method)).not.toContain("toggleMcpServer");
    }
    const member = await harness.resumeSession(handle, { ...config, role: "teamMember" });
    expect(fake.last().options.settings).toBeUndefined();
    await member.close();
  });

  it("hands off MCP sign-in and reconnects only the named Claude server", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const row = { name: "calendar", status: "needs-auth", error: undefined as string | undefined };
    expect(harness.mcpLoginCommand()).toEqual({ args: [], note: expect.stringContaining("/mcp") });
    const reconnectMcpServer = vi.fn(async () => { row.status = "connected"; row.error = undefined; });
    Object.assign(fake.last(), { mcpServerStatus: async () => [row], reconnectMcpServer });
    expect(await session.configuration!.mcpStatus!()).toMatchObject([{ canSignIn: true, reconnect: "server" }]);
    row.status = "failed";
    row.error = "Authorization expired";
    expect(await session.configuration!.mcpStatus!()).toMatchObject([{ status: "failed", detail: row.error }]);
    await session.configuration!.mcpReconnect!("calendar");
    expect(reconnectMcpServer.mock.calls).toEqual([["calendar"]]);
    expect(await session.configuration!.mcpStatus!()).toMatchObject([{ status: "connected" }]);
    await session.close();
  });

  async function unsavedResume(mayStartFresh = true, configure?: (q: FakeQuery) => void, config?: Partial<SessionConfig>) {
    const dir = mkdtempSync(join(tmpdir(), "claude-resume-"));
    const projects = join(dir, "projects");
    mkdirSync(projects);
    vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
    onTestFinished(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
    const { fake, harness } = setup(configure);
    const handle = { nativeId: "unsaved", cwd: "C:/moved", harness: "claude" };
    const session = await harness.resumeSession(handle, { cwd: handle.cwd, mode: "ask", mayStartFresh, ...config });
    onTestFinished(() => session.close());
    const q = fake.last();
    const detail = "No conversation found with session ID: unsaved";
    function fail(detailText = detail, error = "Claude Code returned an error result: " + detailText) {
      q.emit(result({ subtype: "error_during_execution", is_error: true, errors: [detailText] }));
      q.end(new Error(error));
    }
    return { session, fake, q, handle, projects, detail, fail, ...collect(session) };
  }

  it("holds replay when the replacement query does not confirm the permission mode", async () => {
    const { session, fake, fail, until } = await unsavedResume(true, q => {
      if (!q.options.resume) q.reportedModeOverride = "bypassPermissions";
    });
    const { turnId } = await session.send(text("First prompt"));
    fail();
    expect(await until(e => e.type === "turn.completed")).toMatchObject({ turnId, outcome: "failed", error: expect.stringContaining("did not confirm") });
    expect(fake.queries).toHaveLength(2);
    expect(fake.last().inputs).toEqual([]);
    await expect(session.send(text("Try again"))).rejects.toThrow("did not confirm");
  });

  it.each(["root", "steer"] as const)("releases an unsent %s receipt after failed team replay", async blocked => {
    let preamblePending = blocked === "root";
    const { session, fake, q, fail, until } = await unsavedResume(true, undefined, {
      role: "teamMember", instructionState: { ...instructionState(), core: () => preamblePending ? "Core rules" : undefined },
    });
    const beforeDispatch = vi.fn(async () => () => {});
    const blockedOnReplay = vi.fn(async () => () => {});
    blockedOnReplay.mockResolvedValueOnce(() => {}).mockResolvedValueOnce(() => { throw new Error("Dispatch stopped"); });
    const { turnId } = await session.send(text("root"), {
      clientMessageId: "root-uuid", beforeDispatch: blocked === "root" ? blockedOnReplay : beforeDispatch,
    });
    preamblePending = true;
    await session.steer!(text("steer"), {
      clientMessageId: "steer-uuid", beforeDispatch: blocked === "steer" ? blockedOnReplay : beforeDispatch,
    });
    await vi.waitFor(() => expect(q.inputs).toHaveLength(2));
    fail();
    expect(await until(e => e.type === "turn.completed")).toMatchObject({ turnId, outcome: "failed", error: "Dispatch stopped" });
    const replacement = fake.last();
    expect(replacement).not.toBe(q);
    expect(replacement.inputs).toEqual(blocked === "root" ? [] : [q.inputs[0]]);
    if (blocked === "steer") {
      await expect(session.send(text("too early"))).rejects.toBeInstanceOf(BusyError);
      replacement.emit(result({ user_message_uuid: turnId }));
      await until(e => e.type === "turn.completed" && e.turnId !== turnId);
    }
    const retry = await session.send(text("try again"));
    await vi.waitFor(() => expect(replacement.inputs.at(-1)).toMatchObject({
      uuid: retry.turnId, message: { content: [...text("Core rules"), ...text("try again")] },
    }));
  });

  it("keeps a new root behind a replaying steer after the replayed root has finished", async () => {
    const { session, fake, q, fail, until } = await unsavedResume(true, undefined, { role: "teamMember" });
    const { turnId } = await session.send(text("root"));
    let resumeDispatch!: (check: () => void) => void;
    const paused = new Promise<() => void>(resolve => { resumeDispatch = resolve; });
    const beforeDispatch = vi.fn(async () => () => {}).mockResolvedValueOnce(() => {}).mockReturnValueOnce(paused);
    const steerId = await session.steer!(text("steer"), { beforeDispatch });
    await vi.waitFor(() => expect(q.inputs).toHaveLength(2));
    fail();
    await vi.waitFor(() => expect(beforeDispatch).toHaveBeenCalledTimes(2));
    const replacement = fake.last();
    replacement.emit(result({ user_message_uuid: turnId }));
    await until(e => e.type === "turn.completed" && e.turnId === turnId);
    const newDispatch = vi.fn(async () => () => {});
    const busy = expect(session.send(text("new root"), { beforeDispatch: newDispatch })).rejects.toBeInstanceOf(BusyError);
    await new Promise(resolve => setImmediate(resolve));
    expect(replacement.inputs).toEqual([q.inputs[0]]);
    expect(newDispatch).not.toHaveBeenCalled();
    resumeDispatch(() => {});
    await busy;
    await vi.waitFor(() => expect(replacement.inputs[1]?.uuid).toBe(steerId));
  });

  it("opens the same unsaved id when the resume error arrives before any send", async () => {
    const { session, fake, handle, fail, events, until } = await unsavedResume();
    fail();
    await vi.waitFor(() => expect(fake.queries).toHaveLength(2));
    expect(fake.last().options).toMatchObject({ sessionId: handle.nativeId, cwd: handle.cwd });
    expect(fake.last().options.resume).toBeUndefined();
    expect(fake.last().inputs).toEqual([]);
    const { turnId } = await session.send(text("first prompt"));
    fake.last().emit(assistant("a", [{ type: "text", text: "hi" }]), result());
    expect(await until(e => e.type === "turn.completed")).toMatchObject({ turnId, outcome: "completed" });
    expect(events.some(e => e.type === "session.status" && e.status === "error")).toBe(false);
  });

  it.each(["SDK error", "stderr"])("replays the prompt and steer once with their original UUIDs on %s", async source => {
    const { session, fake, q, detail, fail, until, events } = await unsavedResume();
    const { turnId } = await session.send(text("my prompt"));
    await session.steer!(text("and this"));
    await vi.waitFor(() => expect(q.inputs).toHaveLength(2));
    if (source === "stderr") {
      q.options.stderr?.(detail + "\n");
      fail(detail, "Claude Code process exited with code 1");
    } else {
      q.emit(result({ subtype: "error_during_execution", is_error: true, num_turns: 0 }));
      await new Promise(resolve => setImmediate(resolve));
      expect(events.some(e => e.type === "turn.completed")).toBe(false);
      q.end(new Error("Claude Code returned an error result: " + detail));
    }
    await vi.waitFor(() => expect(fake.queries).toHaveLength(2));
    expect(fake.last().inputs).toEqual(q.inputs);
    expect(fake.last().inputs[0]?.uuid).toBe(turnId);
    fake.last().emit(assistant("a", [{ type: "text", text: "ok" }]), result());
    expect(await until(e => e.type === "turn.completed")).toMatchObject({ turnId, outcome: "completed" });
    expect(events.filter(e => e.type === "turn.started" || e.type === "turn.completed")).toHaveLength(2);
    expect(events.filter(e => e.type === "item.completed" && e.item.kind === "user_message")).toHaveLength(2);
    expect(events.some(e => e.type === "session.status" && e.status === "error")).toBe(false);
  });

  it("holds an empty startup error through SDK acknowledgments and late stderr", async () => {
    const { session, fake, q, detail, until, events } = await unsavedResume();
    const { turnId } = await session.send(text("my prompt"));
    q.emit(result({ subtype: "error_during_execution", is_error: true, num_turns: 0 }),
      { type: "system", subtype: "session_state_changed", state: "idle" },
      result({ num_turns: 0, result: "" }));
    await new Promise(resolve => setImmediate(resolve));
    expect(events.some(e => e.type === "turn.completed")).toBe(false);
    q.options.stderr?.(detail + "\n");
    await session.steer!(text("and this"));
    q.emit(...streamText("old", 0, ["stale output"]));
    q.end(new Error("Claude Code process exited with code 1"));
    await vi.waitFor(() => expect(fake.last().options.sessionId).toBe("unsaved"));
    expect(q.inputs).toHaveLength(1);
    expect(fake.last().inputs).toMatchObject([q.inputs[0], { priority: "next", message: { content: text("and this") } }]);
    fake.last().emit(assistant("new", text("ok")), result());
    expect(await until(e => e.type === "turn.completed")).toMatchObject({ turnId, outcome: "completed" });
    expect(events.some(e => e.type === "item.delta")).toBe(false);
  });

  it("completes an interrupted resume even when no model output preceded its result", async () => {
    const { session, fake, q, until } = await unsavedResume();
    const { turnId } = await session.send(text("my prompt"));
    await session.interrupt();
    q.emit(result({ subtype: "error_during_execution", is_error: true, num_turns: 0, terminal_reason: "aborted_streaming" }));
    expect(await until(e => e.type === "turn.completed")).toMatchObject({ turnId, outcome: "interrupted" });
    expect(fake.queries).toHaveLength(1);
  });

  it.each([false, true])("checks the retiring process's stderr and transcript before replay (transcript saved = %s)", async saved => {
    const { session, fake, q, projects, detail, until } = await unsavedResume();
    const { turnId } = await session.send(text("my prompt"));
    const child = q.options.spawnClaudeCodeProcess!({ command: process.execPath, cwd: projects, env: process.env, signal: signal(),
      args: ["-e", "process.exitCode = 1; process.stdin.pipe(process.stderr)"] });
    const exited = new Promise<void>((resolve, reject) => { child.once("exit", () => resolve()); child.once("error", reject); });
    try {
      q.emit(result({ subtype: "error_during_execution", is_error: true, errors: [detail] }));
      q.end(new Error("Claude Code process exited with code 1"));
      await vi.waitFor(() => expect(q.closed).toBe(true));
      expect(fake.queries).toHaveLength(1);
      if (saved) writeFileSync(join(projects, "unsaved.jsonl"), "");
    } finally {
      child.stdin.end(detail + "\n");
      await exited;
    }
    if (saved) {
      expect(await until(e => e.type === "turn.completed")).toMatchObject({ turnId, outcome: "failed", error: detail });
      expect(fake.queries).toHaveLength(1);
    } else {
      await vi.waitFor(() => expect(fake.queries).toHaveLength(2));
      expect(fake.last().inputs).toEqual(q.inputs);
      fake.last().emit(assistant("a", text("ok")), result());
      expect(await until(e => e.type === "turn.completed")).toMatchObject({ turnId, outcome: "completed" });
    }
  });

  it.each(["transcript elsewhere", "unreadable projects", "saved reply", "different id", "different failure"])(
    "preserves the resume failure for %s", async scenario => {
      const { session, fake, projects, detail, fail, until } = await unsavedResume(scenario !== "saved reply");
      if (scenario === "transcript elsewhere") {
        const old = join(projects, "old-folder");
        mkdirSync(old);
        writeFileSync(join(old, "unsaved.jsonl"), "");
      }
      if (scenario === "unreadable projects") rmSync(projects, { recursive: true });
      const message = scenario === "different id" ? detail + "-other" : scenario === "different failure" ? "Access denied" : detail;
      const { turnId } = await session.send(text("first prompt"));
      fail(message);
      expect(await until(e => e.type === "turn.completed")).toMatchObject({ turnId, outcome: "failed", error: message });
      expect(await until(e => e.type === "session.status" && e.status === "error")).toMatchObject({ message: expect.stringContaining(message) });
      expect(fake.queries).toHaveLength(1);
    });

  it("keeps checkpoints and worktrees off when starting or resuming a private chat", async () => {
    const { fake, harness } = setup();
    const config = { cwd: "C:/data/chats/one", mode: "ask" as const, chat: true };
    const first = await harness.createSession(config);
    const handle = first.handle();
    expect(fake.last().options).toMatchObject({ cwd: config.cwd, enableFileCheckpointing: false, disallowedTools: ["EnterWorktree"] });
    await first.close();
    const cwd = "C:/moved/chats/one";
    const resumed = await harness.resumeSession({ ...handle, cwd }, { ...config, cwd });
    expect(fake.last().options).toMatchObject({ resume: handle.nativeId, cwd, enableFileCheckpointing: false });
    await resumed.close();
  });

  it("reports a missing standalone CLI and refuses sessions and catalog queries without it", async () => {
    for (const name of ["PATH", "Path", "USERPROFILE", "HOME", "LOCALAPPDATA", "APPDATA"]) vi.stubEnv(name, "");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const harness = new ClaudeHarness(ctx);
    expect(await harness.probe()).toMatchObject({ installed: false, path: null, version: null, team: { capable: false } });
    await expect(harness.createSession({ cwd: "C:/tmp", mode: "ask" })).rejects.toThrow("Claude Code was not found");
    await expect(harness.catalog("C:/tmp")).rejects.toThrow("Claude Code was not found");
  });

  it("uses the configured binary and argv for version, auth, and each SDK launch", async () => {
    const { fake, harness } = setup();
    const script = "console.log(process.argv[1] === '--version' ? '2.1.332' : JSON.stringify({loggedIn:true,email:'test'}))";
    const extraArgs = ["-e", script, "--"];
    harness.configureCli({ executable: process.execPath, extraArgs });
    expect(await harness.probe()).toMatchObject({ version: "2.1.332", path: process.execPath, auth: { account: "test" } });
    const config = { cwd: "C:/tmp", mode: "ask" } as const;
    const session = await harness.createSession(config);
    expect(fake.last().options).toMatchObject({ pathToClaudeCodeExecutable: process.execPath, executableArgs: extraArgs });
    await session.close();
    harness.configureCli({ executable: process.execPath, extraArgs: ["--new"] });
    const resumed = await harness.resumeSession(session.handle(), config);
    expect(fake.last().options.executableArgs).toEqual(["--new"]);
    await resumed.close();
  });

  it.each(["create", "resume"])("passes SDK server instances by identity on %s", async entry => {
    const { fake, harness } = setup();
    const instance = { type: "sdk", handler: () => {} };
    const config = { cwd: "C:/work", mode: "ask" as const, toolServers: [
      { kind: "sdk" as const, name: "terret", instance },
      { kind: "sdk" as const, name: "second", instance: { type: "sdk" } },
      { kind: "http" as const, name: "ignored", url: "http://localhost", tokenEnvVar: "TEST_TOKEN", token: "secret" },
    ] };
    const s = entry === "create" ? await harness.createSession(config) : await harness.resumeSession({ harness: "claude", nativeId: "native", cwd: config.cwd }, config);
    expect(Object.keys(fake.last().options.mcpServers!)).toEqual(["terret", "second"]);
    expect(fake.last().options.mcpServers?.terret).toBe(instance);
    expect(s.handle()).toEqual({ harness: "claude", nativeId: expect.any(String), cwd: config.cwd });
    await s.close();
  });

  it("opens a streaming-input query with the right options", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "auto-edit", model: "claude-opus-5-5", effort: "high" });
    const { until } = collect(session);
    const opts = fake.last().options;
    expect(opts).toMatchObject({
      cwd: "C:/work",
      model: "claude-opus-5-5",
      effort: "high",
      permissionMode: "acceptEdits",
      allowDangerouslySkipPermissions: true,
      includePartialMessages: true,
      enableFileCheckpointing: true,
      systemPrompt: { type: "preset", preset: "claude_code" },
    });
    expect(opts.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    const ready = await until((e) => e.type === "session.ready");
    expect(ready).toMatchObject({ nativeId: opts.sessionId, cwd: "C:/work" });
  });

  it("streams a turn and completes the streamed item with the final text", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until, events } = collect(session);
    const { turnId } = await session.send(text("hi"));
    const q = fake.last();
    await vi.waitFor(() => expect(q.inputs).toHaveLength(1));
    expect(q.inputs[0]).toMatchObject({ type: "user", uuid: turnId, message: { role: "user", content: [{ type: "text", text: "hi" }] } });

    q.emit(...streamText("msg_1", 0, ["Hel", "lo"]), assistant("msg_1", [{ type: "text", text: "Hello" }]), result());
    const done = await until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ turnId, outcome: "completed", durationMs: 900 });

    const started = events.find((e) => e.type === "item.started") as Extract<SessionEvent, { type: "item.started" }>;
    const completed = events.filter((e) => e.type === "item.completed").map((e) => (e as { item: { id: string; kind: string; text?: string } }).item);
    expect(completed.find((i) => i.kind === "user_message")).toBeTruthy();
    const reply = completed.find((i) => i.kind === "assistant_message")!;
    expect(reply.id).toBe(started.item.id);
    expect(reply.text).toBe("Hello");
    expect(events.filter((e) => e.type === "item.delta").map((e) => (e as { delta: string }).delta)).toEqual(["Hel", "lo"]);
    expect(events.find((e) => e.type === "usage.updated")).toMatchObject({ usage: { contextWindow: 1_000_000, contextTokens: 115 } });
  });

  it("maps tool calls and their results, with real diffs for edits", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until, events } = collect(session);
    await session.send(text("go"));
    const q = fake.last();
    q.emit(
      assistant("msg_1", [{ type: "tool_use", id: "tu_1", name: "Bash", input: { command: "git status" } }]),
      toolResult("tu_1", "clean"),
      assistant("msg_2", [{ type: "tool_use", id: "tu_2", name: "Edit", input: { file_path: "C:/work/a.ts", old_string: "x", new_string: "y" } }]),
      toolResult("tu_2", "ok", {
        tool_use_result: { filePath: "C:/work/a.ts", structuredPatch: [{ oldStart: 3, oldLines: 1, newStart: 3, newLines: 1, lines: ["-x", "+y"] }] },
      }),
      result(),
    );
    await until((e) => e.type === "turn.completed");
    const tools = events.filter((e) => e.type === "item.completed").map((e) => (e as { item: any }).item).filter((i) => i.kind === "tool");
    expect(tools[0]).toMatchObject({ id: "tu_1", tool: "shell", title: "git status", output: "clean", status: "completed" });
    expect(tools[1]).toMatchObject({ id: "tu_2", tool: "edit", title: "a.ts" });
    expect(tools[1].changes[0].diff).toContain("@@ -3,1 +3,1 @@\n-x\n+y");
  });

  it("passes the person’s compaction instructions to Claude Code", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    await session.compact!({ instructions: "Keep the changed tests and the open question." });
    await vi.waitFor(() => expect(JSON.stringify(fake.last().inputs)).toContain("/compact Keep the changed tests and the open question."));
  });

  it.each(["status first", "boundary first"])("updates one compaction row with Claude's boundary counts (%s)", async order => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until, events } = collect(session);
    await session.compact!();
    const q = fake.last();
    q.emit(assistant("before", [], { context_usage: { total_tokens: 180_000, raw_max_tokens: 200_000 } }),
      { type: "system", subtype: "status", status: "compacting", uuid: "start" });
    const started = await until(e => e.type === "item.started" && e.item.kind === "compaction");
    expect(started).toMatchObject({ item: { id: "start", status: "in_progress", completedAt: null } });

    const success = { type: "system", subtype: "status", status: null, compact_result: "success", uuid: "status" };
    const boundary = { type: "system", subtype: "compact_boundary", uuid: "boundary",
      compact_metadata: { trigger: "manual", pre_tokens: 182_000, post_tokens: 24_000 } };
    q.emit(...(order === "status first" ? [success, boundary] : [boundary, success]), result());
    await until(e => e.type === "turn.completed");
    const compact = events.flatMap(e => "item" in e && e.item.kind === "compaction" ? [{ type: e.type, ...e.item }] : []);
    expect(compact.map(i => i.type)).toEqual(order === "status first" ? ["item.started", "item.completed", "item.updated"] : ["item.started", "item.completed"]);
    expect(compact.at(-1)).toMatchObject({ id: "start", status: "completed", startedAt: compact[0]!.startedAt,
      tokensBefore: 182_000, tokensAfter: 24_000, contextWindow: 200_000, trigger: "manual" });
    await session.close();
  });

  it.each(["status", "boundary"] as const)("keeps delivery tracking when a second compaction frame follows the turn (%s first)", async first => {
    const { fake, harness } = setup();
    const invalidate = vi.fn();
    const recordDelivery = vi.fn();
    const session = await harness.createSession({ cwd: "C:/work", mode: "default",
      instructionState: { ...instructionState(), saveSource: recordDelivery, invalidate },
    });
    onTestFinished(() => session.close());
    const { until, events } = collect(session);
    const q = fake.last();
    await session.compact!();
    const status = { type: "system", subtype: "status", status: null, compact_result: "success", uuid: "status" };
    const boundary = { type: "system", subtype: "compact_boundary", uuid: "boundary", compact_metadata: { pre_tokens: 123 } };
    q.emit(first === "status" ? status : boundary, result());
    await until(e => e.type === "turn.completed");
    const { turnId } = await session.send(text("continue"));
    q.emit(first === "status" ? boundary : status, result({ user_message_uuid: turnId }));
    await until(e => e.type === "turn.completed" && e.turnId === turnId);
    expect(invalidate.mock.calls).toEqual([[session.handle().nativeId]]);
    expect(recordDelivery.mock.calls.slice(1)).toEqual([[null], [turnId]]);
    expect(events.filter(e => e.type === "item.completed" && e.item.kind === "compaction")).toHaveLength(1);
    expect(events.filter(e => "item" in e && e.item.kind === "compaction").at(-1)).toMatchObject({ item: { tokensBefore: 123 } });
  });

  it.each(["manual", "auto"] as const)("resets delivery for a new %s compaction after a status-only manual compaction", async trigger => {
    const { fake, harness } = setup();
    const recordDelivery = vi.fn();
    const session = await harness.createSession({ cwd: "C:/work", mode: "default",
      instructionState: { ...instructionState(), saveSource: recordDelivery },
    });
    onTestFinished(() => session.close());
    const { until, events } = collect(session);
    const q = fake.last();
    await session.compact!();
    q.emit({ type: "system", subtype: "status", compact_result: "success" }, result());
    await until(e => e.type === "turn.completed");
    if (trigger === "manual") await session.compact!();
    else await session.send(text("continue"));
    const turnId = q.inputs.at(-1)?.uuid;
    q.emit({ type: "system", subtype: "compact_boundary", uuid: trigger, compact_metadata: { trigger } },
      result({ user_message_uuid: turnId }));
    await until(e => e.type === "turn.completed" && e.turnId === turnId);
    expect(recordDelivery.mock.calls.slice(1)).toEqual([[null], [null]]);
    expect(events.filter(e => e.type === "item.completed" && e.item.kind === "compaction")).toHaveLength(2);
  });

  it("keeps separate automatic boundaries and omits counts Claude did not report", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until, events } = collect(session);
    await session.send(text("continue"));
    fake.last().emit(
      { type: "system", subtype: "status", status: "requesting" },
      { type: "system", subtype: "compact_boundary", uuid: "first", compact_metadata: { trigger: "auto", pre_tokens: 321 } },
      { type: "system", subtype: "compact_boundary", uuid: "second" },
      result(),
    );
    await until(e => e.type === "turn.completed");
    const items = events.flatMap(e => "item" in e && e.item.kind === "compaction" ? [e.item] : []);
    expect(items).toMatchObject([{ id: "first", status: "completed", trigger: "auto", tokensBefore: 321 }, { id: "second", status: "completed" }]);
    expect(items.map(i => [i.tokensBefore, i.tokensAfter, i.contextWindow])).toEqual([[321, undefined, undefined], [undefined, undefined, undefined]]);
    await session.close();
  });

  it.each(["success", "failed"])("settles the running compaction from a %s status alone", async compact_result => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until, events } = collect(session);
    await session.compact!();
    fake.last().emit(
      { type: "system", subtype: "status", status: "compacting", uuid: "start" },
      { type: "system", subtype: "status", status: null, compact_result, compact_error: compact_result === "failed" ? "History too short" : undefined },
      result(),
    );
    await until(e => e.type === "turn.completed");
    const items = events.flatMap(e => e.type === "item.completed" && e.item.kind === "compaction" ? [e.item] : []);
    expect(items).toMatchObject([{ id: "start", status: compact_result === "failed" ? "failed" : "completed" }]);
    expect([items[0]!.tokensBefore, items[0]!.tokensAfter]).toEqual([undefined, undefined]);
    expect(items[0]!.error).toBe(compact_result === "failed" ? "History too short" : undefined);
    await session.close();
  });

  it("uses the main model's reported window for compaction and drops it after a model switch", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask", model: "parent" });
    const { until } = collect(session);
    const q = fake.last();
    await session.send(text("go"));
    q.emit(result({ modelUsage: { parent: { contextWindow: 200_000 }, child: { contextWindow: 1_000_000 } } }));
    await until(e => e.type === "turn.completed");
    q.emit({ type: "system", subtype: "compact_boundary", uuid: "first" });
    expect(await until(e => e.type === "item.completed" && e.item.id === "first")).toMatchObject({ item: { contextWindow: 200_000 } });
    await session.updateSettings({ model: "other" });
    q.emit({ type: "system", subtype: "compact_boundary", uuid: "second" });
    expect(await until(e => e.type === "item.completed" && e.item.id === "second")).toMatchObject({ item: { contextWindow: undefined } });
    await session.close();
  });

  it.each(["session", "localSettings", "userSettings"] as const)("saves the shown addRules suggestions to %s", async destination => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until, events } = collect(session);
    const suggestions: PermissionUpdate[] = [
      { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm i:*" }], behavior: "allow", destination: "userSettings" },
      { type: "addRules", rules: [{ toolName: "Read", ruleContent: "/docs/**" }], behavior: "allow", destination: "userSettings" },
    ];
    const decision = canUseTool(fake.last())("Bash", { command: "npm i" }, { signal: signal(), toolUseID: "tu_9", requestId: "r9", suggestions });
    const opened = (await until((e) => e.type === "request.opened")) as Extract<SessionEvent, { type: "request.opened" }>;
    expect(opened.request).toMatchObject({ id: "tu_9", kind: "command", command: "npm i",
      choices: ["allow", "session", "localSettings", "userSettings", "deny"].map(id => ({ id })),
      rememberedRule: expect.stringMatching(/Bash matching "npm i:\*"[\s\S]*Read matching "\/docs\/\*\*"/), denialFeedback: true });
    await until((e) => e.type === "session.status" && e.status === "awaiting-input");
    await expect(session.respond("tu_9", { kind: "approval_choice", id: "projectSettings" })).rejects.toThrow(/not offered/);
    await session.respond("tu_9", { kind: "approval_choice", id: destination });
    expect(await decision).toEqual({ behavior: "allow", updatedInput: { command: "npm i" }, toolUseID: "tu_9",
      updatedPermissions: suggestions.map(update => ({ ...update, destination })) });
    expect(events.some((e) => e.type === "request.resolved")).toBe(true);
  });

  const rule = (destination: PermissionUpdate["destination"]): PermissionUpdate => ({
    type: "addRules", rules: [{ toolName: "Edit" }], behavior: "allow", destination,
  });
  it.each([
    ["setMode", [{ type: "setMode", mode: "acceptEdits", destination: "session" }], []],
    ["addDirectories", [{ type: "addDirectories", directories: ["docs"], destination: "userSettings" }], []],
    ["removeDirectories", [{ type: "removeDirectories", directories: ["docs"], destination: "localSettings" }], []],
    ["mixed updates", [rule("userSettings"), { type: "setMode", mode: "acceptEdits", destination: "userSettings" }], []],
    ["removeRules", [{ type: "removeRules", rules: [{ toolName: "Edit" }], behavior: "deny", destination: "userSettings" }], []],
    ["replaceRules", [{ type: "replaceRules", rules: [], behavior: "allow", destination: "userSettings" }], []],
    ["session rule", [rule("userSettings"), rule("session")], []],
    ["CLI rule", [rule("cliArg")], []],
    ["project rule", [rule("projectSettings")], ["localSettings"]],
    ["local rule", [rule("localSettings"), rule("userSettings")], ["localSettings"]],
  ] satisfies [string, PermissionUpdate[], string[]][])("limits the offered and accepted scopes for %s", async (_, suggestions, persistent) => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until } = collect(session);
    const decision = canUseTool(fake.last())("Edit", { file_path: "a.txt" }, { signal: signal(), toolUseID: "edit", requestId: "r", suggestions });
    expect(await until(e => e.type === "request.opened")).toMatchObject({ request: {
      choices: ["allow", "session", ...persistent, "deny"].map(id => ({ id })),
    } });
    for (const id of ["localSettings", "userSettings"].filter(id => !persistent.includes(id))) {
      await expect(session.respond("edit", { kind: "approval_choice", id })).rejects.toThrow(/not offered/);
    }
    const destination = persistent[0] ?? "session";
    await session.respond("edit", { kind: "approval_choice", id: destination });
    expect(await decision).toMatchObject({ behavior: "allow", updatedPermissions: suggestions.map(update => ({ ...update, destination })) });
    await session.close();
  });

  it("offers only a one-time allow and denial with or without feedback when suggestions are absent", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until } = collect(session);
    const decision = canUseTool(fake.last())("Read", { file_path: "a.txt" }, { signal: signal(), toolUseID: "read", requestId: "r1" });
    expect(await until(e => e.type === "request.opened")).toMatchObject({ request: { kind: "tool", denialFeedback: true,
      choices: [{ id: "allow" }, { id: "deny" }] } });
    await expect(session.respond("read", { kind: "approval_choice", id: "userSettings" })).rejects.toThrow(/not offered/);
    await session.respond("read", { kind: "decision", decision: "allow" });
    expect(await decision).toEqual({ behavior: "allow", toolUseID: "read", updatedInput: { file_path: "a.txt" } });
  });

  it("honors suppressAlwaysAllowRule and defaultToNo, and denies with a message", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until } = collect(session);
    const decision = canUseTool(fake.last())("Write", { file_path: "C:/x.txt", content: "a" }, { signal: signal(), toolUseID: "tu_w", requestId: "rw",
      suppressAlwaysAllowRule: true, defaultToNo: true, suggestions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }] });
    const opened = (await until((e) => e.type === "request.opened")) as Extract<SessionEvent, { type: "request.opened" }>;
    expect(opened.request).toMatchObject({ kind: "file_change", defaultToNo: true,
      choices: [{ id: "allow" }, { id: "deny" }], denialFeedback: true });
    await session.respond("tu_w", { kind: "decision", decision: "deny", message: "Not there" });
    expect(await decision).toMatchObject({ behavior: "deny", message: "Not there", interrupt: false });
  });

  it("turns AskUserQuestion into a question and feeds the answers back", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until } = collect(session);
    const input = { questions: [{ question: "Which DB?", header: "DB", multiSelect: true, options: [{ label: "SQLite", description: "" }, { label: "Postgres", description: "" }] }] };
    const decision = canUseTool(fake.last())("AskUserQuestion", input, { signal: signal(), toolUseID: "tu_q" } as never);
    const opened = (await until((e) => e.type === "request.opened")) as Extract<SessionEvent, { type: "request.opened" }>;
    expect(opened.request).toMatchObject({ kind: "question", questions: [{ id: "0", question: "Which DB?", multiSelect: true, allowOther: true }] });
    await session.respond("tu_q", { kind: "answers", answers: { "0": ["SQLite", "Postgres"] } });
    const r = (await decision) as Extract<PermissionResult, { behavior: "allow" }>;
    expect(r.updatedInput).toMatchObject({ answers: { "Which DB?": "SQLite, Postgres" } });
  });

  it("approving a plan leaves plan mode for the chosen mode", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "auto-edit", planMode: true });
    const { until } = collect(session);
    const q = fake.last();
    expect(q.options.permissionMode).toBe("plan");
    const decision = canUseTool(q)("ExitPlanMode", { plan: "1. Do it" }, { signal: signal(), toolUseID: "tu_p" } as never);
    const opened = (await until((e) => e.type === "request.opened")) as Extract<SessionEvent, { type: "request.opened" }>;
    expect(opened.request).toMatchObject({ kind: "plan_approval", plan: "1. Do it" });
    await session.respond("tu_p", { kind: "decision", decision: "allow" });
    expect(await decision).toMatchObject({ behavior: "allow" });
    await vi.waitFor(() => expect(q.calls).toContainEqual({ method: "setPermissionMode", args: ["acceptEdits"] }));
    expect(session.settings().planMode).toBe(false);
  });

  it("waits for queued settings work before confirming a plan approval", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "acceptEdits", planMode: true });
    onTestFinished(() => session.close());
    const { until, events } = collect(session);
    const q = fake.last();
    let confirmStyle!: () => void;
    const styleReply = new Promise<void>(resolve => { confirmStyle = resolve; });
    const update = vi.spyOn(q, "updateSettings").mockReturnValueOnce(styleReply);
    const setting = session.updateSettings({ adapterOptions: { outputStyle: "Concise" } });
    await vi.waitFor(() => expect(update).toHaveBeenCalled());
    const decision = canUseTool(q)("ExitPlanMode", { plan: "Implement it" }, { signal: signal(), toolUseID: "plan" } as never);
    await until(e => e.type === "request.opened");
    await session.respond("plan", { kind: "decision", decision: "allow" });
    await new Promise(resolve => setImmediate(resolve));
    expect(q.calls.some(call => call.method === "setPermissionMode")).toBe(false);
    confirmStyle();
    await setting;
    expect(await decision).toMatchObject({ behavior: "allow" });
    expect(session.settings()).toMatchObject({ planMode: false, adapterOptions: { outputStyle: "Concise" }, permissionReport: { mode: "acceptEdits" } });
    expect(events.filter(e => e.type === "settings.updated" && !e.settings.planMode)).toHaveLength(1);
  });

  it("keeps Plan Mode when its approval is canceled behind another settings change", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "acceptEdits", planMode: true });
    onTestFinished(() => session.close());
    const { events, until } = collect(session);
    const q = fake.last();
    let confirmStyle!: () => void;
    const update = vi.spyOn(q, "updateSettings").mockReturnValueOnce(new Promise<void>(resolve => { confirmStyle = resolve; }));
    const setting = session.updateSettings({ adapterOptions: { outputStyle: "Concise" } });
    await vi.waitFor(() => expect(update).toHaveBeenCalled());
    const abort = new AbortController();
    const decision = canUseTool(q)("ExitPlanMode", { plan: "Implement it" }, { signal: abort.signal, toolUseID: "plan" } as never);
    await until(e => e.type === "request.opened");
    await session.respond("plan", { kind: "decision", decision: "allow" });
    abort.abort();
    expect(events.some(e => e.type === "request.resolved")).toBe(false);
    confirmStyle();
    await setting;
    expect(await decision).toMatchObject({ behavior: "deny" });
    await until(e => e.type === "request.resolved" && e.requestId === "plan");
    expect(q.calls.some(call => call.method === "setPermissionMode")).toBe(false);
    expect(session.settings()).toMatchObject({ planMode: true, adapterOptions: { outputStyle: "Concise" } });
  });

  it("withdraws a request when the CLI aborts it", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until } = collect(session);
    const ac = new AbortController();
    const decision = canUseTool(fake.last())("Bash", { command: "ls" }, { signal: ac.signal, toolUseID: "tu_a" } as never);
    await until((e) => e.type === "request.opened");
    ac.abort();
    await until((e) => e.type === "request.resolved" && e.requestId === "tu_a");
    expect(await decision).toMatchObject({ behavior: "deny", interrupt: true });
  });

  it("leaves busy messages with the host until it retries", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until } = collect(session);
    await session.send(text("one"));
    await expect(session.send(text("two"))).rejects.toBeInstanceOf(BusyError);
    const q = fake.last();
    await vi.waitFor(() => expect(q.inputs).toHaveLength(1));
    q.emit(result());
    await until(e => e.type === "turn.completed");
    expect(q.inputs).toHaveLength(1);
    await session.send(text("two"));
    await vi.waitFor(() => expect(q.inputs).toHaveLength(2));
    expect(q.inputs[1]!.message.content).toEqual([{ type: "text", text: "two" }]);
  });

  it("keeps a late background completion on the launching turn", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "default" });
    onTestFinished(() => session.close());
    const { until } = collect(session);
    const q = fake.last();
    const { turnId } = await session.send(text("Pause in the background"));
    q.emit(assistant("start", [{ type: "tool_use", id: "sleep", name: "Bash", input: { command: "Start-Sleep -Seconds 4" } }]),
      { type: "system", subtype: "task_started", task_id: "bg", tool_use_id: "sleep", is_backgrounded: true, description: "Pause" },
      toolResult("sleep", "Running in background"), result());
    await until(e => e.type === "turn.completed");
    await session.send(text("Another question"));
    q.emit({ type: "system", subtype: "task_notification", task_id: "bg", status: "completed", summary: "Pause finished" });
    expect(await until(e => e.type === "item.completed" && e.item.kind === "notice")).toMatchObject({
      item: { turnId, turnDetail: true, text: "Background task completed: Pause finished" },
    });
  });

  it("tracks work Claude starts itself as its own turn, so a user message waits for it", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until, events } = collect(session);
    await until((e) => e.type === "session.ready");
    const q = fake.last();
    // A background task finished and Claude responds without a message from us.
    q.emit({ type: "system", subtype: "task_notification", task_id: "t1", status: "completed", output_file: "x", summary: "tests passed", session_id: "s", uuid: "n1" });
    q.emit(assistant("msg_bg", [{ type: "text", text: "Tests passed." }]));
    const auto = (await until((e) => e.type === "turn.started")) as Extract<SessionEvent, { type: "turn.started" }>;
    await expect(session.send(text("next"))).rejects.toBeInstanceOf(BusyError);
    q.emit(result());
    const done = (await until((e) => e.type === "turn.completed")) as Extract<SessionEvent, { type: "turn.completed" }>;
    expect(done.turnId).toBe(auto.turnId);
    await session.send(text("next"));
    await vi.waitFor(() => expect(q.inputs).toHaveLength(1));
    expect(events.filter((e) => e.type === "turn.started")).toHaveLength(2);
    expect(events.some((e) => e.type === "item.completed" && e.item.kind === "notice" && e.item.text.includes("tests passed"))).toBe(true);
  });

  it("steers with a 'next' message so tool calls in flight are not canceled", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    collect(session);
    await session.send(text("one"));
    await session.steer!(text("also"));
    const q = fake.last();
    await vi.waitFor(() => expect(q.inputs).toHaveLength(2));
    expect(q.inputs[1]).toMatchObject({ priority: "next" });
  });

  it("applies settings live", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    collect(session);
    onTestFinished(() => session.close());
    const q = fake.last();
    await session.updateSettings({ mode: "full-access" });
    await session.updateSettings({ planMode: true });
    await session.updateSettings({ effort: "max", model: "claude-sonnet-5-5" });
    expect(q.calls.filter(c => c.method !== "supportedCommands")).toEqual([
      { method: "reinitialize", args: [] },
      { method: "getSettings", args: [] },
      { method: "setPermissionMode", args: ["bypassPermissions"] },
      { method: "reinitialize", args: [] },
      { method: "setPermissionMode", args: ["plan"] },
      { method: "reinitialize", args: [] },
      { method: "setModel", args: ["claude-sonnet-5-5"] },
      { method: "applyFlagSettings", args: [{ effortLevel: "max", ultracode: false }] },
      { method: "reinitialize", args: [] },
      { method: "getSettings", args: [] },
    ]);
  });

  it("publishes init styles, reloads custom styles from disk and saves the selection through Claude", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "default" });
    onTestFinished(() => session.close());
    const q = fake.last();
    const { until } = collect(session);
    await until(e => e.type === "settings.updated" && e.settings.adapterOptions?.outputStyle === "Learning");
    expect(session.settings().availableOutputStyles).toEqual(q.styles);
    q.styles = ["default", "Project notes"];
    expect(await session.reloadOutputStyles!()).toMatchObject({ availableOutputStyles: ["default", "Project notes"] });
    await until(e => e.type === "settings.updated" && !!e.settings.availableOutputStyles?.includes("Project notes"));
    await expect(session.updateSettings({ adapterOptions: { outputStyle: "Concise" } })).rejects.toThrow("unavailable");
    expect(await session.updateSettings({ adapterOptions: { outputStyle: "Project notes" } })).toMatchObject({ adapterOptions: { outputStyle: "Project notes" } });
    expect(q.calls).toContainEqual({ method: "reloadOutputStyles", args: [] });
    expect(q.calls.at(-1)).toEqual({ method: "updateSettings", args: ["localSettings", { outputStyle: "Project notes" }] });
    vi.spyOn(q, "updateSettings").mockRejectedValueOnce(new Error("Could not write local settings"));
    await expect(session.updateSettings({ adapterOptions: { outputStyle: "default" } })).rejects.toThrow("Could not write");
    expect(session.settings().adapterOptions?.outputStyle).toBe("Project notes");
  });

  it("surfaces an output style reload failure and retries from the reported styles", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "default" });
    onTestFinished(() => session.close());
    const q = fake.last();
    vi.spyOn(q, "reloadOutputStyles").mockRejectedValueOnce(new Error("Could not reload output styles"));
    await expect(session.reloadOutputStyles!()).rejects.toThrow("Could not reload");
    expect(await session.updateSettings({ adapterOptions: { fastMode: true } })).toMatchObject({ fastModeState: "on", availableOutputStyles: q.styles });
    q.styles = ["default", "New style"];
    expect(await session.reloadOutputStyles!()).toMatchObject({ availableOutputStyles: q.styles });
  });

  it("discards a launch flag rejection after the query has restarted", async () => {
    let rejectFlag!: (err: Error) => void;
    const pendingFlag = new Promise<void>((_, reject) => { rejectFlag = reject; });
    let first = true;
    const { fake, harness } = setup(q => {
      if (!first) return;
      first = false;
      vi.spyOn(q, "applyFlagSettings").mockReturnValueOnce(pendingFlag);
    });
    const session = await harness.createSession({ cwd: "C:/work", mode: "default", options: { adapterOptions: { ultracode: true } } });
    onTestFinished(() => session.close());
    const { until, events } = collect(session);
    fake.last().end(new Error("CLI exited"));
    await until(event => event.type === "session.status" && event.status === "error");
    await session.send(text("Restart"));
    rejectFlag(new Error("From the first query"));
    await new Promise(resolve => setImmediate(resolve));
    expect(session.settings().adapterOptions?.ultracode).toBe(true);
    expect(events.some(event => event.type === "item.completed" && event.item.kind === "notice" &&
      event.item.text.includes("From the first query"))).toBe(false);
  });

  it("reads Fast mode after each change, including when the CLI cannot serve it", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "acceptEdits", options: { adapterOptions: { fastMode: true } } });
    onTestFinished(() => session.close());
    const q = fake.last();
    await session.send(text("first"));
    expect(session.settings()).toMatchObject({ mode: "acceptEdits", adapterOptions: { fastMode: true }, fastModeState: "on" });
    expect(await session.updateSettings({ adapterOptions: { fastMode: false } })).toMatchObject({ adapterOptions: { fastMode: false }, fastModeState: "off" });
    q.fastBlocked = { fast_mode_state: "off", fast_mode_disabled_reason: "extra_usage_disabled" };
    expect(await session.updateSettings({ adapterOptions: { fastMode: true } })).toMatchObject({ fastModeState: "off", fastModeDisabledReason: "extra_usage_disabled" });
    q.fastBlocked = { fast_mode_state: "cooldown" };
    expect(await session.updateSettings({ adapterOptions: { fastMode: true } })).toMatchObject({ fastModeState: "cooldown", fastModeDisabledReason: undefined });
    expect(q.calls.filter(c => c.method !== "getSettings" && c.method !== "supportedCommands")).toEqual([true, false, true, true].flatMap(fastMode => [
      { method: "applyFlagSettings", args: [{ fastMode }] }, { method: "reinitialize", args: [] },
    ]));
  });

  it("keeps Ultracode across effort changes and returns to model default without dropping the flag", async () => {
    const { fake, harness } = setup(q => {
      q.reportedSettings = { applied: { model: "claude-sonnet-4-6", effort: null } };
    });
    const session = await harness.createSession({ cwd: "C:/work", mode: "default", options: { adapterOptions: { ultracode: true } } });
    onTestFinished(() => session.close());
    const q = fake.last();
    await session.send(text("first"));
    expect(await session.updateSettings({ effort: "xhigh" })).toMatchObject({ effort: "xhigh", adapterOptions: { ultracode: true } });
    await session.updateSettings({ effort: null });
    await session.updateSettings({ adapterOptions: { ultracode: false } });
    await session.updateSettings({ adapterOptions: { ultracode: true } });
    await session.updateSettings({ effort: "low", adapterOptions: { ultracode: false } });
    expect(q.calls.filter(c => c.method === "applyFlagSettings").map(c => c.args[0])).toEqual([
      { ultracode: true }, { effortLevel: "xhigh", ultracode: true }, { effortLevel: null, ultracode: true },
      { ultracode: false }, { ultracode: true }, { effortLevel: "low", ultracode: false },
    ]);
  });

  it("surfaces Ultracode refusals from flag changes and system notifications", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "default" });
    onTestFinished(() => session.close());
    const { until } = collect(session);
    const q = fake.last();
    const message = "Ultracode requires workflows";
    vi.spyOn(q, "applyFlagSettings").mockRejectedValueOnce(new Error(message));
    await expect(session.updateSettings({ effort: "high", adapterOptions: { ultracode: true } })).rejects.toThrow(message);
    expect(session.settings().effort).toBeNull();
    expect(session.settings().adapterOptions?.ultracode).toBeUndefined();
    q.emit({ type: "system", subtype: "notification", priority: "low", key: "ultracode", text: message });
    await until(e => e.type === "item.completed" && e.item.kind === "notice" && e.item.text === message);
    await session.updateSettings({ adapterOptions: { ultracode: true } });
    vi.spyOn(q, "reinitialize").mockRejectedValueOnce(new Error("Workflows disabled for this model"));
    await session.updateSettings({ model: "haiku" });
    await until(e => e.type === "item.completed" && e.item.kind === "notice" && e.item.text === "Workflows disabled for this model");
  });

  it("enters and leaves plan through the native permission picker", async () => {
    const { harness, fake } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "default" });
    onTestFinished(() => session.close());
    for (const mode of ["acceptEdits", "plan", "auto", "bypassPermissions", "default"] as const) {
      const settings = await session.updateSettings({ mode, ...(mode === "auto" && { planMode: false }) });
      expect(settings).toMatchObject({ mode: mode === "plan" ? "acceptEdits" : mode, planMode: mode === "plan" });
      expect(fake.last().calls.findLast(call => call.method === "setPermissionMode")).toEqual({ method: "setPermissionMode", args: [mode] });
    }
  });

  it("keeps the underlying permission mode through an SDK Plan event, resume, and an Auto fallback", async () => {
    const { harness, fake } = setup();
    const config = { cwd: "C:/work", mode: "auto" } as const;
    const session = await harness.createSession(config);
    const handle = session.handle();
    fake.last().emit({ type: "system", subtype: "status", permissionMode: "plan" });
    await vi.waitFor(() => expect(session.settings()).toMatchObject({ mode: "auto", planMode: true }));
    const saved = session.settings();
    await session.close();
    const resumed = await harness.resumeSession(handle, { ...config, ...saved });
    onTestFinished(() => resumed.close());
    const q = fake.last();
    expect(q.options.permissionMode).toBe("plan");
    await resumed.updateSettings({ model: "haiku", mode: "default" });
    expect(resumed.settings()).toMatchObject({ mode: "default", planMode: true });
    expect(q.calls.filter(c => c.method === "setPermissionMode")).toEqual([]);
    await resumed.updateSettings({ planMode: false });
    expect(q.calls.findLast(call => call.method === "setPermissionMode")).toEqual({ method: "setPermissionMode", args: ["default"] });
  });

  it("launches a draft explicitly in Plan and restores its inherited policy without a model turn", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "claude-plan-"));
    mkdirSync(join(cwd, ".claude"));
    const home = join(cwd, "user");
    mkdirSync(home);
    vi.stubEnv("CLAUDE_CONFIG_DIR", home);
    onTestFinished(() => { vi.unstubAllEnvs(); rmSync(cwd, { recursive: true, force: true }); });
    writeFileSync(join(home, "settings.json"), '{"permissions":{"defaultMode":"acceptEdits"}}');
    writeFileSync(join(cwd, ".claude/settings.local.json"), '{"permissions":{"defaultMode":"dontAsk"}}');
    const { harness, fake } = setup();
    const session = await harness.createSession({ cwd, mode: "default", planMode: true, options: { inheritPermissionMode: true } });
    onTestFinished(() => session.close());
    const q = fake.last();
    expect(q.options.permissionMode).toBe("plan");
    expect(await session.updateSettings({ planMode: false })).toMatchObject({ mode: "dontAsk", planMode: false, inheritPermissionMode: true });
    expect(q.calls.findLast(call => call.method === "setPermissionMode")).toEqual({ method: "setPermissionMode", args: ["dontAsk"] });
    expect(fake.queries).toEqual([q]);
    expect(q.inputs).toEqual([]);
  });

  it("reports an interrupted turn", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until } = collect(session);
    await session.send(text("long"));
    await session.interrupt();
    fake.last().emit(result({ subtype: "error_during_execution", is_error: true, errors: [], terminal_reason: "aborted_streaming" }));
    expect(await until((e) => e.type === "turn.completed")).toMatchObject({ outcome: "interrupted" });
  });

  it("recovers when the CLI dies by resuming the conversation", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until } = collect(session);
    const sessionId = fake.last().options.sessionId;
    await session.send(text("work"));
    fake.last().end(new Error("Claude Code process exited with code 1"));
    expect(await until((e) => e.type === "turn.completed")).toMatchObject({ outcome: "failed", error: expect.stringContaining("exited") });
    await until((e) => e.type === "session.status" && e.status === "error");

    await session.send(text("again"));
    expect(fake.queries).toHaveLength(2);
    expect(fake.last().options).toMatchObject({ resume: sessionId });
    await vi.waitFor(() => expect(fake.last().inputs).toHaveLength(1));
  });

  it("retains the native handle when a replacement query cannot be constructed", async () => {
    let failReplacement = false;
    const { fake, harness } = setup(() => {
      if (failReplacement) throw new Error("Could not create query");
    });
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    onTestFinished(() => session.close());
    const initial = session.handle();
    const { until } = collect(session);
    const { turnId } = await session.send(text("first turn"));
    fake.last().emit(result());
    await until(e => e.type === "turn.completed");
    failReplacement = true;
    await expect(session.rewind!(turnId!)).rejects.toThrow("Could not create query");
    expect(session.handle()).toEqual(initial);
    failReplacement = false;
    await session.send(text("recover"));
    expect(fake.last().options.resume).toBe(initial.nativeId);
  });

  it("rewinds the conversation just before the turn without touching files", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const { until } = collect(session);
    const sessionId = fake.last().options.sessionId;
    await session.send(text("first"));
    const lastOfFirst = assistant("msg_1", [{ type: "text", text: "done" }]);
    fake.last().emit(lastOfFirst, result());
    await until((e) => e.type === "turn.completed");
    const { turnId: second } = await session.send(text("second"));
    fake.last().emit({ type: "system", subtype: "task_started", task_id: "background", description: "Indexing" }, result());
    await vi.waitFor(() => expect(session.settings()).toBeTruthy());
    await until((e) => e.type === "turn.completed" && e.turnId === second);

    const first = fake.last();
    await session.rewind!(second!);
    expect(first.calls.filter(c => c.method === "rewindFiles")).toEqual([]);
    expect(first.closed).toBe(true);
    expect(fake.last().options).toMatchObject({ resume: sessionId, resumeSessionAt: lastOfFirst.uuid });
    await until((e) => e.type === "history.reset");
    await until(e => e.type === "child.updated" && e.child.id === "background" && e.child.status === "interrupted");
    await expect(session.stopChild!("background", "background")).rejects.toThrow();
  });

  it("returns the fork handle for the host to resume", async () => {
    const { fake, harness } = setup();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    collect(session);
    const forked = await session.fork!();
    expect(forked).toMatchObject({ harness: "claude", nativeId: "forked-id", cwd: "C:/work" });
    expect(fake.queries).toHaveLength(1);
  });

  it("forks through a reply or before the next prompt, keeping steers and using the fork's own prompt ids", async () => {
    const sdk = fakeQueryFactory(), forkSession = vi.fn(sdk.forkSession);
    const harness = new ClaudeHarness(ctx, { executable: process.execPath, query: sdk.factory, forkSession, getSessionInfo: sdk.getSessionInfo, getSessionMessages: sdk.getSessionMessages });
    const config = { cwd: "C:/work", mode: "ask" } as const;
    const parent = await harness.createSession(config);
    const { until } = collect(parent);
    const first = (await parent.send(text("first"))).turnId!;
    await parent.steer!(text("add this"));
    const last = assistant("reply", [{ type: "text", text: "done" }]);
    sdk.last().emit(assistant("call", [{ type: "tool_use", id: "tool", name: "Read", input: {} }]), toolResult("tool", "contents"), last, result());
    await until(e => e.type === "turn.completed" && e.turnId === first);
    const second = (await parent.send(text("second"))).turnId!;
    const q = sdk.last();
    const stop = vi.spyOn(q, "stopTask").mockRejectedValue(new Error("Native stop failed"));
    q.emit(assistant("later", [{ type: "tool_use", name: "Agent", id: "child", input: { description: "Keep working" } }]),
      { type: "system", subtype: "task_started", task_type: "local_agent", task_id: "running-task", tool_use_id: "child", description: "Keep working" },
      result());
    await until(e => e.type === "turn.completed" && e.turnId === second);
    await until(e => e.type === "child.updated" && e.child.stopId === "running-task" && e.child.rootTurnId === second);
    for (const point of [{ position: "after", turnId: first }, { position: "before", turnId: second }] as const) {
      const prompts = [{ id: first, turnId: first }, { id: sdk.queries[0]!.inputs[1]!.uuid!, turnId: first }, { id: second, turnId: second }];
      const timing = { startedAt: null, completedAt: null, status: "completed" as const };
      const replyId = last.uuid + ":0";
      const fork = await parent.fork!(point, [
        ...prompts.map(prompt => ({ ...prompt, ...timing, kind: "user_message" as const, input: [] })),
        { ...timing, id: replyId, turnId: first, kind: "assistant_message", text: "done" },
      ]);
      expect(forkSession).toHaveBeenLastCalledWith(parent.handle().nativeId, config.cwd, last.uuid);
      const copy = await sdk.getSessionMessages(fork.nativeId);
      expect(fork.sourceItems?.get(replyId)).toBe(copy.at(-1)?.uuid + ":0");
      expect(fork.omittedItems?.has(second)).toBe(true);
      const childPrompt = fork.sourceTurns!.get(first)!;
      expect(childPrompt).not.toBe(first);
      expect(copy[0]?.uuid).toBe(childPrompt);
      const child = await harness.resumeSession(fork, config);
      await child.rewind!(childPrompt);
      expect(child.handle().nativeId).not.toBe(fork.nativeId);
      await child.close();
    }
    expect(stop).not.toHaveBeenCalled();
    q.emit({ type: "system", subtype: "task_progress", task_id: "running-task", summary: "Still working" });
    await until(e => e.type === "child.updated" && e.child.id === "child" && e.child.progress === "Still working");
    await parent.close();
  });

  it("derives a rewind anchor from the transcript after a restart and after a resumed turn", async () => {
    const { harness, fake } = setup();
    const config = { cwd: "C:/work", mode: "ask" } as const;
    const s = await harness.createSession(config);
    const { until } = collect(s);
    await s.send(text("one"));
    const reply = assistant("m1", [{ type: "text", text: "one" }]);
    fake.last().emit(reply, result());
    await until(e => e.type === "turn.completed");
    const two = (await s.send(text("two"))).turnId!;
    const secondReply = assistant("m2", [{ type: "text", text: "two" }]);
    fake.last().emit(secondReply, result());
    await until(e => e.type === "turn.completed" && e.turnId === two);
    const handle = s.handle();
    await s.close();
    const resumed = await harness.resumeSession(handle, config);
    const events = collect(resumed);
    const three = (await resumed.send(text("three"))).turnId!;
    fake.last().emit(result());
    await events.until(e => e.type === "turn.completed" && e.turnId === three);
    await resumed.rewind!(three);
    expect(fake.last().options).toMatchObject({ resume: handle.nativeId, resumeSessionAt: secondReply.uuid });
    await resumed.close();
    const restarted = await harness.resumeSession(handle, config);
    await restarted.rewind!(two);
    expect(fake.last().options).toMatchObject({ resume: handle.nativeId, resumeSessionAt: reply.uuid });
    await restarted.close();
  });

  it("previews files, reports the real restore and never reopens the conversation for files alone", async () => {
    const { harness, fake } = setup();
    const s = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    const q = fake.last();
    const restore = vi.spyOn(q, "rewindFiles");
    await expect(s.rewindFiles!("user")).resolves.toMatchObject({ source: "native", canRewind: true, filesChanged: ["a.ts"], skippedLinks: 0 });
    expect(restore.mock.calls).toEqual([["user", { dryRun: true }], ["user"]]);
    restore.mockClear().mockResolvedValueOnce({ canRewind: false, error: "Checkpointing is disabled" });
    await expect(s.rewindFiles!("user")).resolves.toMatchObject({ canRewind: false, error: "Checkpointing is disabled", filesChanged: [] });
    expect(restore).toHaveBeenCalledTimes(1);
    restore.mockResolvedValueOnce({ canRewind: true, filesChanged: ["linked"] }).mockResolvedValueOnce({ canRewind: false, error: "Backup missing", skippedLinks: 1 });
    await expect(s.rewindFiles!("user")).resolves.toMatchObject({ canRewind: false, error: "Backup missing", filesChanged: [], skippedLinks: 1 });
    restore.mockResolvedValueOnce({ canRewind: true, filesChanged: ["a", "b"] }).mockResolvedValueOnce({ canRewind: true, skippedLinks: 1 });
    await expect(s.rewindFiles!("user")).resolves.toMatchObject({ canRewind: true, filesChanged: ["a", "b"], skippedLinks: 1 });
    expect(q.closed).toBe(false);
    expect(fake.queries).toHaveLength(1);
    await s.close();
  });

});

describe("ClaudeHarness catalog", () => {
  it("lists only user modelSettings effort entries with their original keys", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "terret-claude-defaults-"));
    const user = join(cwd, "user"), project = join(cwd, ".claude");
    vi.stubEnv("CLAUDE_CONFIG_DIR", user);
    onTestFinished(() => { vi.unstubAllEnvs(); rmSync(cwd, { recursive: true, force: true }); });
    mkdirSync(user);
    mkdirSync(project);
    writeFileSync(join(user, "settings.json"), JSON.stringify({ effortLevel: "high", modelSettings: {
      "claude-sonnet-4-6-20260217": { effortLevel: "medium" },
      "claude-opus-5-5": { effortLevel: "xhigh" },
      "cap-only": { maxEffortLevel: "low" },
    } }));
    writeFileSync(join(project, "settings.json"), '{"modelSettings":{"project-model":{"effortLevel":"low"}}}');
    const harness = new ClaudeHarness(ctx, { initialize: async () => ({ models: [], commands: [] }) as never });
    const catalog = await harness.catalog(cwd);
    expect(catalog.configuredModelEfforts).toEqual({ "claude-sonnet-4-6-20260217": "medium", "claude-opus-5-5": "xhigh" });
  });

  it("keeps a configured concrete model distinct from the SDK default alias", async () => {
    const harness = new ClaudeHarness(ctx, { initialize: async () => ({
      configuredModel: "claude-haiku-5-5", commands: [], models: [
        { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)" },
        { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5" },
        { value: "claude-haiku-4-5", displayName: "Haiku 4.5" },
        { value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku 5.5" },
      ],
    }) as never });
    const catalog = await harness.catalog("C:/work");
    expect(catalog.models.map(m => [m.id, m.older])).toEqual([["opus", false], ["claude-haiku-4-5", true], ["haiku", false]]);
    expect(catalog.configuredModel).toBe("claude-haiku-5-5");
    expect(catalog.models.find(m => m.isDefault)?.id).toBe("opus");
  });

  it("maps models, efforts and commands from the CLI's initialize response", async () => {
    const harness = new ClaudeHarness(ctx, {
      executable: null,
      initialize: async () =>
        ({
          models: [
            { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)" },
            { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus", description: "Opus 5.5 · Best for everyday tasks", supportedEffortLevels: ["low", "xhigh"], supportsAutoMode: true, supportsFastMode: true },
            { value: "sonnet", resolvedModel: "claude-sonnet-test", displayName: "Sonnet", description: "Fast", supportsAutoMode: false, supportsFastMode: false },
          ],
          commands: [
            { name: "compact", description: "Compact", argumentHint: "", builtin: true },
            { name: "deploy", description: "Ship it", argumentHint: "<env>", builtin: false },
          ],
        }) as never,
    });
    const c = await harness.catalog("C:/work");
    expect(c.models.map(m => [m.eligibleModes?.includes("auto"), m.supportsFastMode])).toEqual([[true, true], [false, false]]);
    expect(c.models[1]?.resolvedModel).toBe("claude-sonnet-test");
    expect(c.models[0]).toMatchObject({ id: "opus", label: "Opus 5.5", isDefault: true, defaultEffort: null, efforts: [{ id: "low", label: "Low" }, { id: "xhigh", label: "Extra high" }] });
    expect(c.commands).toEqual([
      { name: "compact", description: "Compact", kind: "command" },
      { name: "deploy", description: "Ship it", kind: "skill", argumentHint: "<env>" },
    ]);
    expect(c.modes.map((m) => m.id)).toEqual(["default", "acceptEdits", "dontAsk", "plan", "auto", "bypassPermissions"]);
  });

  it("maps rate-limit windows", () => {
    expect(mapRateLimit({ status: "allowed", rateLimitType: "five_hour", utilization: 0.423, resetsAt: 1_800_000_000 })).toEqual({
      label: "5-hour",
      usedPercent: 42.3,
      resetsAt: 1_800_000_000_000,
    });
  });
});

it("releases Opus pins for Haiku 4.5 and restores them on the live Claude query", async () => {
  const { harness, fake } = setup();
  const session = await harness.createSession({ cwd: "C:/work", mode: "default", model: "opus", effort: "high", options: { adapterOptions: { fastMode: true, ultracode: true } } });
  onTestFinished(async () => { await session.close(); await harness.dispose(); });
  const q = fake.last();
  const flags = vi.spyOn(q, "applyFlagSettings");
  const pins = { effort: "high", adapterOptions: { fastMode: true, ultracode: true } };
  const haiku = await session.updateSettings({ model: "claude-haiku-4-5", effort: null, adapterOptions: { fastMode: false, ultracode: false }, suspendedControls: pins });
  expect(haiku).toMatchObject({ model: "claude-haiku-4-5", effort: null, suspendedControls: pins });
  expect(flags).toHaveBeenCalledWith({ effortLevel: null, ultracode: false });
  const restored = await session.updateSettings({ model: "opus", ...pins, suspendedControls: {} });
  expect(restored).toMatchObject({ model: "opus", ...pins });
  expect(flags).toHaveBeenCalledWith({ effortLevel: "high", ultracode: true });
});

it("preserves Ultracode while suspending only effort", async () => {
  const { harness, fake } = setup();
  const session = await harness.createSession({ cwd: "C:/work", mode: "default", model: "opus", effort: "high", options: { adapterOptions: { ultracode: true } } });
  onTestFinished(async () => { await session.close(); await harness.dispose(); });
  const flags = vi.spyOn(fake.last(), "applyFlagSettings");
  await session.updateSettings({ model: "limited", effort: null, suspendedControls: { effort: "high" } });
  expect(flags).toHaveBeenCalledWith({ effortLevel: null, ultracode: true });
});

it.each(["effort", "fastMode"])("retains suspended %s until its SDK call succeeds", async failed => {
  const { harness, fake } = setup();
  const pins = { effort: "high", adapterOptions: { fastMode: true } };
  const session = await harness.createSession({ cwd: "C:/work", mode: "default", model: "limited", options: { suspendedControls: pins } });
  onTestFinished(async () => { await session.close(); await harness.dispose(); });
  const q = fake.last(), apply = q.applyFlagSettings.bind(q);
  const flags = vi.spyOn(q, "applyFlagSettings").mockImplementation(async patch => {
    if (failed === "effort" ? patch.effortLevel : patch.fastMode) throw new Error("refused");
    await apply(patch);
  });
  await expect(session.updateSettings({ model: "opus", ...pins, suspendedControls: {} })).rejects.toThrow("refused");
  expect(session.settings().suspendedControls).toEqual(failed === "effort" ? pins : { adapterOptions: { fastMode: true } });
  flags.mockRestore();
  await session.updateSettings({ ...pins, suspendedControls: {} });
  expect(session.settings()).toMatchObject({ ...pins, suspendedControls: {} });
});

it("keeps the environment effort lock when it matches the recommendation", async () => {
  vi.stubEnv("CLAUDE_CODE_EFFORT_LEVEL", "medium");
  const { harness } = setup(q => { q.reportedSettings = { applied: { model: "opus", effort: "medium" } }; });
  onTestFinished(async () => { vi.unstubAllEnvs(); await harness.dispose(); });
  expect((await harness.draftEffort("C:/work", "opus")).effortInfo).toMatchObject({ effective: "medium", environmentLocked: true });
});

it("preserves inherited dontAsk from live init through a Plan round trip", async () => {
  const { fake, harness } = setup();
  const session = await harness.createSession({ cwd: "C:/work", mode: "default", options: { inheritPermissionMode: true } });
  onTestFinished(async () => { await session.close(); await harness.dispose(); });
  const q = fake.last();
  expect(q.options.permissionMode).toBeUndefined();
  q.emit({ type: "system", subtype: "init", session_id: "s", permissionMode: "dontAsk" });
  await vi.waitFor(() => expect(session.settings().mode).toBe("dontAsk"));
  await session.updateSettings({ planMode: true });
  await session.updateSettings({ planMode: false });
  expect(q.calls.filter(c => c.method === "setPermissionMode").map(c => c.args)).toEqual([["plan"], ["dontAsk"]]);
});

it("treats a closed model validation transport as unconfirmed and retries", async () => {
  let closed = true;
  const { harness } = setup(q => {
    q.reportedSettings = { applied: { model: "opus", effort: "medium" } };
    vi.spyOn(q, "setModel").mockImplementation(async () => {
      if (closed) throw new Error("Query closed before response received");
    });
  });
  onTestFinished(() => harness.dispose());
  expect(await harness.draftEffort("C:/work", "opus")).toEqual({ validated: false, modelError: "Query closed before response received" });
  closed = false;
  expect((await harness.draftEffort("C:/work", "opus")).validated).toBe(true);
});

it("reports the title Claude Code generated once a turn ends, and only when it changes", async () => {
  const fake = fakeQueryFactory();
  const titles = ["", "Wikipedia article of the day\nsecond line", "Wikipedia article of the day"];
  const getSessionInfo = vi.fn(async (sessionId: string) => ({ sessionId, summary: "x", lastModified: 0, customTitle: titles.shift() || undefined }));
  const harness = new ClaudeHarness(ctx, { executable: process.execPath, query: fake.factory, forkSession: fake.forkSession,
    getSessionMessages: fake.getSessionMessages, getSessionInfo });
  const session = await harness.createSession({ cwd: "C:/work", mode: "default" });
  onTestFinished(() => session.close());
  const { events, until } = collect(session);
  const q = fake.last();
  for (let turn = 1; turn <= 3; turn++) {
    await session.send(text(`turn ${turn}`));
    q.emit(result());
    await vi.waitFor(() => expect(getSessionInfo).toHaveBeenCalledTimes(turn));
  }
  await until(e => e.type === "title.updated");
  expect(events.filter(e => e.type === "title.updated")).toEqual([{ type: "title.updated", title: "Wikipedia article of the day" }]);
  expect(getSessionInfo).toHaveBeenCalledWith(session.handle().nativeId, { dir: "C:/work" });
});

function instructionState(): NonNullable<SessionConfig["instructionState"]> {
  return { enabled: true, core: () => "Core rules", rules: () => "", source: () => null, saveSource() {},
    read: () => undefined, save() {}, invalidate() {} };
}
