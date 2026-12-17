import { folderKey, insideFolder } from "@terret/platform";
import { claudeMode } from "../../../packages/harness-claude/src/modes.ts";
import { codexPolicyFor } from "../../../packages/harness-codex/src/modes.ts";
﻿import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { TerretClient } from "@terret/client-sdk";
import { git } from "../../../packages/git/src/git.ts";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { CodexHarness } from "../../../packages/harness-codex/src/harness.ts";
import { PROTOCOL_VERSION, selectedModel, splitCliArgs, type CliSettings, type HarnessCatalog, type Item, type ModelOption, type SessionEvent,
  type SessionSettings, type SessionSummary, type UserInput } from "@terret/protocol";
import { describe, expect, it, vi } from "vitest";
import { commandArgs } from "../../client/src/renderer/shell/cli-command.ts";
import { permissionModes } from "../../client/src/renderer/shell/provider-model.ts";
import type { TurnStartParams } from "../../../packages/harness-codex/src/generated/protocol.ts";
import { CodexRpc } from "../../../packages/harness-codex/src/rpc.ts";
import { TerretServer } from "../src/server.ts";
import { stopTestServer } from "./terminal-cleanup.ts";

const clis = ["claude", "codex"] as const;
type Cli = typeof clis[number];
const turnTimeout = 240_000;
const wait = { timeout: turnTimeout, interval: 200 };
const text = (value: string): UserInput => [{ type: "text", text: value }];
const prompt = (word: string) => `Answer with only the word ${word} and nothing else.`;
const runFile = promisify(execFile);

class LiveRun {
  readonly root = realpathSync(mkdtempSync(join(homedir(), "terret-options-live-")));
  readonly cwd = join(this.root, "project");
  readonly dataDir = join(this.root, "data");
  readonly owned = { claude: new Set<string>(), codex: new Set<string>() };
  readonly guardFailures: string[] = [];
  readonly report: Record<string, unknown> = {};
  server!: TerretServer;
  client!: TerretClient;
  projectId!: string;

  guard(cli: Cli, id: string) {
    if (!this.owned[cli].has(id)) {
      const error = `Refusing to change unowned ${cli} conversation ${id}`;
      this.guardFailures.push(error);
      throw new Error(error);
    }
    return id;
  }

  async start() {
    const ctx = { log() {} };
    const adapters = { claude: new ClaudeHarness(ctx), codex: new CodexHarness(ctx) };
    for (const cli of clis) {
      const h = adapters[cli];
      const create = h.createSession.bind(h), resume = h.resumeSession.bind(h);
      const rename = h.history.rename.bind(h), archive = h.history.archive.bind(h), remove = h.history.delete.bind(h);
      h.createSession = async config => {
        expect(insideFolder(this.root, config.cwd)).toBe(true);
        const session = await create(config);
        this.owned[cli].add(session.handle().nativeId);
        return session;
      };
      h.resumeSession = async (handle, config) => {
        this.guard(cli, handle.nativeId);
        const session = await resume(handle, config);
        if (cli === "codex" && config.mayStartFresh) this.owned.codex.add(session.handle().nativeId);
        else this.guard(cli, session.handle().nativeId);
        return session;
      };
      h.history.rename = (handle, title) => { this.guard(cli, handle.nativeId); return rename(handle, title); };
      h.history.archive = (handle, archived) => { this.guard(cli, handle.nativeId); return archive(handle, archived); };
      h.history.delete = handle => { this.guard(cli, handle.nativeId); return remove(handle); };
    }
    this.server = new TerretServer({ dataDir: this.dataDir, harnesses: Object.values(adapters) });
    await this.server.start();
    this.client = new TerretClient({ url: `ws://127.0.0.1:${this.server.port}`, token: this.server.token,
      client: { kind: "test", name: "Session options live" }, requestTimeoutMs: turnTimeout });
    await this.client.connect();
  }

  async stop() {
    this.client?.close();
    if (this.server) await stopTestServer(this.server, this.dataDir);
  }

  read(sessionId: string) { return this.client.request("session.subscribe", { sessionId }); }

  async create(harness: Cli, model: string, planMode = false) {
    const row = await this.client.request("session.create", { harness, projectId: this.projectId, workspace: "local",
      draft: { model, effort: "low", mode: harness === "claude" ? "default" : "ask", planMode,
        ...(harness === "codex" && { serviceTier: null }) } });
    return vi.waitUntil(async () => {
      const { summary, view } = await this.read(row.id);
      if (view.status === "error") throw new Error(view.statusMessage ?? "Session failed to start");
      return view.status === "idle" && summary.nativeId && { ...summary, nativeId: this.guard(harness, summary.nativeId) };
    }, wait);
  }

  settings(sessionId: string, patch: Partial<SessionSettings>) {
    return this.client.request("session.updateSettings", { sessionId, patch });
  }

  async turn(sessionId: string, input: UserInput) {
    const events: SessionEvent[] = [];
    const off = this.client.on("session.event", e => { if (e.sessionId === sessionId) events.push(e.event); });
    try {
      const { turnId } = await this.client.request("session.send", { sessionId, input });
      if (!turnId) throw new Error("Expected a new turn");
      const end = await vi.waitUntil(async () => {
        for (const event of events.splice(0)) {
          if (event.type === "turn.completed" && event.turnId === turnId) return event;
          if (event.type !== "request.opened" || event.request.turnId !== turnId) continue;
          // Some versions ask before implementing. Leave the plan as a card for the next explicit action.
          if (event.request.kind !== "plan_approval") throw new Error(`Unexpected ${event.request.kind} request: ${event.request.reason}`);
          await this.client.request("session.respond", { sessionId, requestId: event.request.id, response: { kind: "decision", decision: "deny" } });
        }
        return false;
      }, { ...wait, message: `Waiting for turn ${turnId}` });
      expect(end.outcome, end.error ?? turnId).toBe("completed");
      const view = await vi.waitUntil(async () => {
        const { view } = await this.read(sessionId);
        return view.status === "idle" && !view.activeTurnId && view;
      }, wait);
      return { turnId, view, items: view.items.filter(i => i.turnId === turnId) };
    } finally { off(); }
  }

  async word(sessionId: string, word: string) {
    const result = await this.turn(sessionId, text(prompt(word)));
    expect(result.items.filter(i => i.kind === "assistant_message").at(-1)?.text.trim()).toBe(word);
    return result;
  }
}

async function fixture(cli: Cli, run: (f: LiveRun, catalog: HarnessCatalog, override: CliSettings) => Promise<void>) {
  const f = new LiveRun(), started = performance.now();
  try {
    mkdirSync(f.cwd);
    writeFileSync(join(f.cwd, "seed.txt"), "seed\n");
    await git(f.cwd, ["init", "-qb", "main"]);
    await git(f.cwd, ["add", "--", "seed.txt"]);
    await git(f.cwd, ["-c", "user.name=Session options", "-c", "user.email=options@example.invalid", "commit", "--no-gpg-sign", "-qm", "Seed"]);
    await f.start();
    f.projectId = (await f.client.request("project.add", { path: f.cwd })).id;
    const probe = await f.client.request("harness.probe", { harness: cli });
    f.report.version = probe.version;
    if (!probe.installed || !probe.path || !probe.version) throw new Error(probe.error ?? `Missing installed ${cli} path or version`);
    const override = { executable: probe.path, extraArgs: cli === "claude" ? "--no-chrome" : "-c model_reasoning_effort=\"low\"" };
    await f.client.request("settings.set", { agents: { [cli]: override } });
    const invalid = join(f.root, `missing-${cli}.exe`);
    await expect(f.client.request("settings.set", { agents: { [cli]: { executable: invalid } } })).rejects.toThrow("existing executable file");
    expect((await f.client.request("hello", { protocolVersion: PROTOCOL_VERSION, token: f.server.token,
      client: { kind: "test", name: "Session options" } })).settings.agents[cli]).toEqual(override);
    f.report.override = override;
    await run(f, await f.client.request("harness.catalog", { harness: cli, cwd: f.cwd }), override);
  } catch (err) {
    f.report.error = String(err);
    throw err;
  } finally {
    const errors: unknown[] = [];
    try { await f.stop(); } catch (err) { errors.push(err); }
    // Use the installed binaries even if a scenario failed with a compatibility override still configured.
    const ctx = { log() {} };
    const cleanup = { claude: new ClaudeHarness(ctx), codex: new CodexHarness(ctx) };
    for (const harness of clis) {
      for (const id of f.owned[harness]) {
        try { await cleanup[harness].history.delete({ harness, nativeId: f.guard(harness, id), cwd: f.cwd }); }
        catch (err) { errors.push(err); }
      }
      try { await cleanup[harness].dispose(); } catch (err) { errors.push(err); }
    }
    try { rmSync(f.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
    catch (err) { errors.push(err); }
    errors.push(...f.guardFailures);
    console.info(JSON.stringify({ cli, ...f.report, owned: { claude: [...f.owned.claude], codex: [...f.owned.codex] },
      cleanupErrors: errors.map(String), wallSeconds: Math.round((performance.now() - started) / 1000) }, null, 1));
    if (errors.length) throw new AggregateError(errors, `Session options cleanup or ownership check failed: ${errors.join(", ")}`);
  }
}

function checkPicker(catalog: HarnessCatalog, session: SessionSummary, model: ModelOption) {
  const selected = selectedModel(catalog, session.settings.model);
  expect(selected?.id).toBe(model.id);
  const modes = permissionModes(catalog, selected, false).map(m => m.id).sort();
  expect(modes).toEqual((session.harness === "codex" ? ["read-only", "ask", "auto", "full-access"]
    : ["default", "acceptEdits", "dontAsk", "plan", "bypassPermissions", ...(model.eligibleModes?.includes("auto") ? ["auto"] : [])]).sort());
  return { model: model.id, modes, fast: !!selected?.supportsFastMode };
}

async function resumeInCli(f: LiveRun, cli: Cli, sessionId: string, model: string, override: CliSettings) {
  const { summary, view } = await f.read(sessionId);
  const id = f.guard(cli, summary.nativeId!);
  const { argv, cwd, policyVersion, executable } = await f.client.request("session.cliResumeCommand", { sessionId, nativeId: id });
  const target = {
    key: `resume:${sessionId}`,
    cwd,
    command: commandArgs(argv, { ...override, executable: executable ?? override.executable }),
    launch: { purpose: "conversation" as const, owner: { sessionId }, nativeId: id },
  };
  const prefix = [executable ?? override.executable, ...splitCliArgs(override.extraArgs)];
  // Resume carries the session's own permissions, so the CLI can't fall back to more permissive defaults.
  const { mode, planMode } = summary.settings;
  const resumeArgs = argv.slice(3);
  expect(target.command.slice(0, prefix.length + 2)).toEqual([...prefix, cli === "claude" ? "--resume" : "resume", id]);
  if (cli === "claude") expect(resumeArgs).toEqual(expect.arrayContaining(["--permission-mode", planMode ? "plan" : claudeMode(mode)]));
  else expect(resumeArgs).toContain(`approval_policy=${JSON.stringify(codexPolicyFor(mode).approvalPolicy)}`);
  expect(target.launch).toEqual({ purpose: "conversation", owner: { sessionId }, nativeId: id });
  expect(folderKey(target.cwd)).toBe(folderKey(f.cwd));
  f.report.resume = target;
  const { stdout: help } = await runFile(prefix[0]!, [...prefix.slice(1), ...(cli === "codex" ? ["exec"] : []), "--help"],
    { cwd: target.cwd, windowsHide: true, timeout: 15_000 });
  if (cli === "codex" ? !/^\s*resume\s/m.test(help) : !/--print\b/.test(help) || !/--resume\b/.test(help)) {
    f.report.resume = { ...target, headless: "Installed CLI help does not offer non-interactive resume." };
    return;
  }
  // Headless stand-ins for the interactive resume: `codex exec` takes options before its `resume <id> <prompt>`.
  const command = cli === "claude" ? [...target.command, "--model", model, "--effort", "low", "-p", prompt("TWO")]
    : [...prefix, "exec", "--model", model, ...resumeArgs, "resume", id, prompt("TWO")];
  // The server refuses to hand a working session to the CLI. Wait out any turn (a goal may continue by itself).
  const busy = (await f.read(sessionId)).view.activeTurnId;
  await vi.waitUntil(async () => { const { view } = await f.read(sessionId); return view.status === "idle" && !view.activeTurnId; }, wait);
  f.report.resumeWaitedFor = busy ?? null;
  const before = new Set((await f.read(sessionId)).view.items.map(i => i.id));
  const exits = new Map<string, number>();
  const off = f.client.on("terminal.exit", e => exits.set(e.terminalId, e.exitCode));
  try {
    const { terminalId } = await f.client.request("terminal.open", {
      key: target.key, cwd: target.cwd, launch: { ...target.launch, policyVersion }, cols: 100, rows: 24,
    });
    await vi.waitUntil(() => exits.has(terminalId), wait);
    const terminal = await f.client.request("terminal.open", { key: target.key, cwd: target.cwd, attachOnly: true, cols: 100, rows: 24 });
    const diagnostic = terminal.buffer.slice(-1500);
    if (exits.get(terminalId) !== 0 && /(?:resume.{1,80}(?:requires an interactive|only supported in interactive)|cannot resume in (?:print|non-interactive) mode)/i.test(diagnostic)) {
      f.report.resume = { ...target, headless: diagnostic };
      return;
    }
    expect(exits.get(terminalId), diagnostic).toBe(0);
    // The terminal exit handler reads native history while the Terret writer is still closed.
    const added = await vi.waitUntil(async () => {
      const { view } = await f.read(sessionId);
      const messages = view.items.filter(i => !before.has(i.id)).flatMap(i => i.kind === "user_message"
        ? i.input.flatMap(p => p.type === "text" ? [p.text.trim()] : []) : i.kind === "assistant_message" ? [i.text.trim()] : []);
      return messages.includes("TWO") && messages;
    }, wait);
    expect(added.slice(-2)).toEqual([prompt("TWO"), "TWO"]);
    f.report.resume = { ...target, headlessCommand: command, added };
  } finally { off(); }
}

async function claudeOptions(f: LiveRun, catalog: HarnessCatalog, override: CliSettings) {
  const haiku = catalog.models.find(m => m.id === "haiku") ?? catalog.models.find(m => /haiku/i.test(m.label));
  const opus = catalog.models.find(m => /opus/i.test(m.id) && m.supportsFastMode);
  if (!haiku || !opus) throw new Error("Expected Haiku and a fast-capable Opus in the installed catalog");
  const session = await f.create("claude", haiku.id);
  const haikuPicker = checkPicker(catalog, session, haiku);
  expect(haikuPicker.fast).toBe(false);
  const fastSession = await f.create("claude", opus.id);
  const opusPicker = checkPicker(catalog, fastSession, opus);
  expect(opusPicker.fast).toBe(true);
  const fast = await f.settings(fastSession.id, { adapterOptions: { fastMode: true } });
  f.report.permissionsAndSpeed = { haikuPicker, opusPicker, fast };
  expect(fast.fastModeState, fast.fastModeDisabledReason).toBe("on");
  await f.settings(fastSession.id, { adapterOptions: { fastMode: false } });

  expect((await f.settings(session.id, { adapterOptions: { ultracode: true } })).adapterOptions?.ultracode).toBe(true);
  const afterEffort = await f.settings(session.id, { effort: "medium" });
  expect(afterEffort).toMatchObject({ effort: "medium", adapterOptions: { ultracode: true } });
  const result = await f.word(session.id, "ONE");
  const signals = result.view.items.flatMap(i => {
    if (i.kind === "notice" && /workflow|ultra[ -]?code/i.test(i.text)) return [i.text];
    if (i.kind === "tool" && i.turnId === result.turnId) return [i.name];
    return [];
  });
  f.report.ultracode = { turnId: result.turnId, adapterSettings: result.view.settings, signals,
    observation: signals.length ? "See turn evidence." : "No workflow notice or tool was observed on this turn." };
  expect(result.view.settings.adapterOptions?.ultracode).toBe(true);
  expect((await f.settings(session.id, { adapterOptions: { ultracode: false } })).adapterOptions?.ultracode).toBe(false);

  const styles = () => f.client.request("session.reloadOutputStyles", { sessionId: session.id });
  const initial = await styles();
  expect(initial.availableOutputStyles).toContain("Concise");
  const folder = join(f.cwd, ".claude"), file = join(folder, "settings.local.json");
  const backup = join(f.root, "before-output-styles");
  if (existsSync(folder)) cpSync(folder, backup, { recursive: true });
  const customDir = join(folder, "output-styles"), custom = join(customDir, "SessionBrief.md");
  expect(existsSync(custom)).toBe(false);
  try {
    await f.settings(session.id, { adapterOptions: { outputStyle: "Concise" } });
    expect(JSON.parse(readFileSync(file, "utf8")).outputStyle).toBe("Concise");
    mkdirSync(customDir, { recursive: true });
    writeFileSync(custom, "---\nname: SessionBrief\ndescription: Brief answers for the Session options test.\n---\nGive brief answers.\n");
    const refreshed = await styles();
    f.report.styles = { initial: initial.availableOutputStyles, selected: refreshed.adapterOptions?.outputStyle, refreshed: refreshed.availableOutputStyles };
    expect(refreshed.availableOutputStyles).toContain("SessionBrief");
  } finally {
    rmSync(folder, { recursive: true, force: true });
    if (existsSync(backup)) renameSync(backup, folder);
  }
  await resumeInCli(f, "claude", session.id, haiku.id, override);
}

function cheapest(models: ModelOption[]) {
  return models.find(m => /-nano\b/.test(m.id)) ?? models.find(m => /-luna\b/.test(m.id)) ?? models.find(m => /-mini\b/.test(m.id));
}

function planText(items: Item[]) {
  const plan = items.findLast(i => i.kind === "plan" && i.status === "completed");
  if (plan?.kind !== "plan" || !plan.text.trim()) throw new Error("Codex did not return an actionable plan");
  return plan.text;
}

async function codexTurns(f: LiveRun, catalog: HarnessCatalog, model: ModelOption) {
  // Observe the real RPC before serialization. The Terret transcript retains the user's original plan attachment.
  const wire = vi.spyOn(CodexRpc.prototype, "request");
  const turnParams = (nativeId: string) => {
    const calls = wire.mock.calls.filter(([method]) => method === "turn/start").map(([, p]) => p as TurnStartParams);
    const params = calls.findLast(p => p.threadId === nativeId);
    if (!params) throw new Error(`No turn/start for ${nativeId}`);
    return params;
  };
  try {
    const session = await f.create("codex", model.id, true);
    const picker = checkPicker(catalog, session, model);
    expect(picker.fast).toBe(false);
    f.report.permissionsAndSpeed = { picker, windowsSandbox: catalog.windowsSandbox };
    if (process.platform === "win32") expect(["ready", "notConfigured", "updateRequired"]).toContain(catalog.windowsSandbox);
    const file = join(f.cwd, "a.txt");
    const plan = await f.turn(session.id, text("Return a one-step proposed plan to create a.txt in the current folder containing only ONE. Do not create or edit any file yet."));
    const first = planText(plan.items);
    expect(turnParams(session.nativeId).collaborationMode?.mode).toBe("plan");
    expect(existsSync(file)).toBe(false);
    const feedback = "Keep the plan to one step. Specify that ONE has no trailing newline. Do not implement it yet.";
    const revision = await f.turn(session.id, [{ type: "text", planAction: "revise", text: first }, ...text(feedback)]);
    const second = planText(revision.items);
    const revise = turnParams(session.nativeId);
    expect(revise.collaborationMode?.mode).toBe("plan");
    expect(revise.input).toEqual(expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining(first) }), expect.objectContaining({ text: feedback })]));
    expect(revision.view.settings.planMode).toBe(true);
    expect(existsSync(file)).toBe(false);

    const implementation = await f.turn(session.id, [{ type: "text", planAction: "implement", text: second }]);
    const implement = turnParams(session.nativeId);
    expect(implement.collaborationMode?.mode).toBe("default");
    expect(implement.input).toContainEqual(expect.objectContaining({ text: expect.stringContaining(second) }));
    expect(implementation.view.settings.planMode).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("ONE");
    f.report.plan = { first, revised: second, revisionTurn: revision.turnId, implementationTurn: implementation.turnId };

    const candidates = catalog.models.filter(m => m.efforts.some(e => e.id === "ultra") && m.serviceTiers?.length);
    const ultra = cheapest(candidates) ?? candidates[0];
    if (!ultra) throw new Error("Expected a Codex model offering Ultra and a service tier");
    const accelerated = ultra.id === model.id ? session : await f.create("codex", ultra.id);
    const tier = ultra.serviceTiers![0]!.id;
    await f.settings(accelerated.id, { effort: "ultra", adapterOptions: { serviceTier: tier } });
    const result = await f.word(accelerated.id, "ONE");
    const params = turnParams(accelerated.nativeId);
    expect(params.effort).toBe("ultra");
    expect(params.serviceTier).toBe(tier);
    f.report.codexUltra = { turnId: result.turnId, model: ultra.id, effort: params.effort, serviceTier: params.serviceTier };
    await f.settings(accelerated.id, { effort: "low", adapterOptions: { serviceTier: null } });
    return session;
  } finally { wire.mockRestore(); }
}

async function goals(f: LiveRun, session: SessionSummary & { nativeId: string }) {
  const sessionId = session.id, threadId = f.guard("codex", session.nativeId);
  const objective = "When asked, answer with only the word OK and nothing else.";
  const change = (patch: { objective?: string; status?: "paused" | "active" } | null) =>
    f.client.request("session.updateGoal", { sessionId, patch });
  const read = async () => (await f.read(sessionId)).view.goal;
  expect(await read()).toBeNull();
  await change({ objective, status: "active" });
  expect(await read()).toMatchObject({ objective, status: "active", threadId });
  await f.stop();
  await f.start();
  const reopened = await read();
  expect(reopened).toMatchObject({ objective, status: "active", threadId });
  await change({ status: "paused" });
  expect(await read()).toMatchObject({ status: "paused", objective, threadId });
  await change({ status: "active" });
  expect(await read()).toMatchObject({ status: "active", objective, threadId });
  await change(null);
  expect(await read()).toBeNull();
  f.report.goal = { reopened, paused: true, resumed: true, cleared: true };
}

/** Emulate an older binary at the override boundary. All non-goal requests still reach installed Codex. */
async function noGoalsOverride(f: LiveRun, model: string, override: CliSettings) {
  const shim = join(f.root, "no-goals.cjs");
  writeFileSync(shim, `
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const { writeFileSync } = require("node:fs");
const [binary, ...args] = process.argv.slice(2);
const server = args.includes("app-server");
const child = spawn(binary, args, { windowsHide: true, stdio: [server ? "pipe" : "inherit", "inherit", "inherit"] });
child.on("exit", code => { process.exitCode = code ?? 1; });
if (server) {
  const input = createInterface({ input: process.stdin });
  input.on("line", line => {
    const frame = JSON.parse(line);
    if (frame.method?.startsWith("thread/goal/")) {
      writeFileSync(${JSON.stringify(join(f.root, "goal-probe.json"))}, JSON.stringify(frame));
      process.stdout.write(JSON.stringify({ id: frame.id, error: { code: -32601, message: "Method not found" } }) + "\\n");
    } else child.stdin.write(line + "\\n");
  });
  input.on("close", () => child.stdin.end());
}
`);
  await f.client.request("settings.set", { agents: { codex: { executable: process.execPath, extraArgs: `"${shim}" "${override.executable}"` } } });
  try {
    const session = await f.create("codex", model);
    expect((await f.read(session.id)).view.goal).toBeUndefined();
    const result = await f.word(session.id, "OK");
    expect(result.view.goal).toBeUndefined();
    const probe = JSON.parse(readFileSync(join(f.root, "goal-probe.json"), "utf8"));
    expect(probe).toMatchObject({ method: "thread/goal/get", params: { threadId: session.nativeId } });
    f.report.goalsFallback = { method: probe.method, methodError: -32601, completedTurn: result.turnId };
  } finally { await f.client.request("settings.set", { agents: { codex: override } }); }
}

describe.skipIf(process.env.TERRET_LIVE !== "1")("Session options live", () => {
  it("checks Claude permission modes, Fast mode, Ultracode, output styles, overrides and CLI resume",
    () => fixture("claude", claudeOptions), 1_800_000);

  it("revises and implements a Codex plan, checks modes, speed, Ultra, goals, overrides and CLI resume", () =>
    fixture("codex", async (f, catalog, override) => {
      const model = cheapest(catalog.models);
      if (!model) throw new Error("No inexpensive Codex model in the installed catalog");
      const session = await codexTurns(f, catalog, model);
      await goals(f, session);
      await resumeInCli(f, "codex", session.id, model.id, override);
      await noGoalsOverride(f, model.id, override);
    }), 1_800_000);
});
