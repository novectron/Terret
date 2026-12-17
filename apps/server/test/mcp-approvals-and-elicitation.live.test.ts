import { insideFolder } from "@terret/platform";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { query, type Query } from "@anthropic-ai/claude-agent-sdk";
import { TerretClient } from "@terret/client-sdk";
import { git } from "../../../packages/git/src/git.ts";
import { type SessionConfig } from "@terret/harness-api";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { resolveClaude } from "../../../packages/harness-claude/src/resolve.ts";
import { CodexHarness } from "../../../packages/harness-codex/src/harness.ts";
import { resolveCodex } from "../../../packages/harness-codex/src/resolve.ts";
import { readMcpAnswers, readMcpForm, type Item, type PendingRequest, type RequestResponse, type SessionEvent, type SessionView } from "@terret/protocol";
import { describe, expect, it, vi } from "vitest";
import type { TurnStartParams } from "../../../packages/harness-codex/src/generated/protocol.ts";
import { CodexRpc } from "../../../packages/harness-codex/src/rpc.ts";
import { isProcessAlive } from "../src/discovery.ts";
import { TerretServer } from "../src/server.ts";
import type { McpObservation } from "./fixtures/mcp-elicitation.ts";
import { stopTestServer } from "./terminal-cleanup.ts";

const clis = ["claude", "codex"] as const;
type Cli = typeof clis[number];
type Scenario = "mcp" | "remember" | "deny" | "question";
const wait = { timeout: 240_000, interval: 250 };
const mcpScript = fileURLToPath(new URL("./fixtures/mcp-elicitation.ts", import.meta.url));
const command = 'node -e "console.log(1)"';
const feedback = "Use the word DENIED-OK in your reply";
const idle = (view: SessionView) => view.status === "idle" && !view.activeTurnId;
const reply = (items: Item[]) => items.filter(i => i.kind === "assistant_message").at(-1)?.text.trim();

/** App-server can use an inherited API key without logging in or populating a credential file. */
function codexArgs() {
  const settings = process.platform === "win32" ? ['windows.sandbox="unelevated"'] : [];
  if (process.env.OPENAI_API_KEY) settings.push('model_provider="mcp_fixture"', 'model_providers.mcp_fixture.name="OpenAI"',
    'model_providers.mcp_fixture.base_url="https://api.openai.com/v1"', 'model_providers.mcp_fixture.wire_api="responses"',
    'model_providers.mcp_fixture.env_key="OPENAI_API_KEY"', 'model_providers.mcp_fixture.requires_openai_auth=false');
  return settings.flatMap(value => ["-c", value]);
}

class LiveRun {
  readonly root = realpathSync(mkdtempSync(join(homedir(), "terret-mcp_fixture-live-")));
  readonly cwd = join(this.root, "project");
  // The person's real home: the CLIs need their own sign-in, and the test never copies credentials. Nothing is
  // written here; the remembered-decision check only compares the user settings before and after.
  readonly home = homedir();
  readonly dataDir = join(this.root, "data");
  readonly owned = new Set<string>();
  readonly guardFailures: string[] = [];
  readonly report: Record<string, unknown> = {};
  readonly cli: Cli;
  readonly scenario: Scenario;
  executable!: string;
  claudeQuery?: Query;
  adapter!: ClaudeHarness | CodexHarness;
  server?: TerretServer;
  client!: TerretClient;
  sessionId!: string;

  constructor(cli: Cli, scenario: Scenario) {
    this.cli = cli;
    this.scenario = scenario;
  }

  guard(id: string) {
    if (!this.owned.has(id)) {
      const error = `Refusing to change unowned ${this.cli} conversation ${id}`;
      this.guardFailures.push(error);
      throw new Error(error);
    }
    return id;
  }

  async setup() {
    const exe = this.cli === "claude" ? resolveClaude() : resolveCodex()?.file;
    if (!exe) throw new Error(`Missing installed ${this.cli} executable`);
    this.executable = exe;
    mkdirSync(this.cwd);
    writeFileSync(join(this.cwd, "seed.txt"), "seed\n");
    await git(this.cwd, ["init", "-qb", "main"]);
    await git(this.cwd, ["add", "--", "seed.txt"]);
    await git(this.cwd, ["-c", "user.name=MCP fixture", "-c", "user.email=mcp_fixture@example.invalid", "commit", "--no-gpg-sign", "-qm", "Seed"]);
    await this.start();
    await this.client.request("settings.set", { integrations: { enabled: false } });
    const project = await this.client.request("project.add", { path: this.cwd });
    const probe = await this.client.request("harness.probe", { harness: this.cli });
    this.report.version = probe.version;
    expect(probe.version, probe.error ?? "Missing CLI version").toBeTruthy();
    const { models } = await this.client.request("harness.catalog", { harness: this.cli, cwd: this.cwd });
    const model = this.cli === "claude" ? models.find(m => m.id === "haiku") ?? models.find(m => /haiku/i.test(m.id + m.label))
      : ["-nano", "-luna", "-mini"].map(s => models.find(m => m.id.includes(s) && m.efforts.some(e => e.id === "low"))).find(Boolean);
    if (!model) throw new Error(`No inexpensive ${this.cli} model in the installed catalog`);
    const draft = { model: model.id, effort: "low", mode: this.cli === "claude" ? "default" as const : "ask" as const,
      planMode: this.scenario === "question" };
    this.report.draft = draft;
    this.sessionId = (await this.client.request("session.create", { projectId: project.id, harness: this.cli, workspace: "local", draft })).id;
    await this.until("session ready", idle);
  }

  async start() {
    const ctx = { log() {} };
    const mcp = this.scenario === "mcp";
    const args = ["--experimental-strip-types", mcpScript, this.root];
    const h = this.cli === "claude" ? new ClaudeHarness(ctx, { executable: this.executable,
      query: ({ prompt, options }) => {
        const canUseTool = options.canUseTool!;
        const q = query({ prompt, options: { ...options, settingSources: ["local"], strictMcpConfig: true,
          ...(mcp && { mcpServers: { mcp_fixture: { type: "stdio", command: process.execPath, args } }, allowedTools: ["mcp__mcp_fixture__collect"] }),
          canUseTool: async (...params) => {
            const result = await canUseTool(...params);
            if (result?.behavior === "allow" && result.updatedPermissions?.some(p => p.destination !== "localSettings")) {
              this.guardFailures.push("Refusing a permission update outside project-local settings");
              return { behavior: "deny", message: "Unexpected permission scope" };
            }
            return result;
          },
        } });
        // Effort and model probes share this factory and don't persist a session; the spies need the session's query.
        if (options.persistSession !== false) this.claudeQuery = q;
        return q;
      },
    }) : new CodexHarness(ctx, { executable: this.executable, extraArgs: codexArgs() });
    this.adapter = h;
    const configFor = (config: SessionConfig) => {
      expect(insideFolder(this.root, config.cwd)).toBe(true);
      return mcp && this.cli === "codex" ? { ...config, extraArgs: [...(config.extraArgs ?? []),
        "-c", "mcp_servers.mcp_fixture.command=" + JSON.stringify(process.execPath), "-c", "mcp_servers.mcp_fixture.args=" + JSON.stringify(args)] } : config;
    };
    const create = h.createSession.bind(h), resume = h.resumeSession.bind(h);
    const rename = h.history.rename.bind(h), archive = h.history.archive.bind(h), remove = h.history.delete.bind(h);
    h.createSession = async config => {
      const session = await create(configFor(config));
      this.owned.add(session.handle().nativeId);
      return session;
    };
    h.resumeSession = async (handle, config) => {
      this.guard(handle.nativeId);
      const session = await resume(handle, configFor(config));
      if (this.cli === "codex" && config.mayStartFresh) this.owned.add(session.handle().nativeId);
      else this.guard(session.handle().nativeId);
      return session;
    };
    h.history.rename = (handle, title) => { this.guard(handle.nativeId); return rename(handle, title); };
    h.history.archive = (handle, archived) => { this.guard(handle.nativeId); return archive(handle, archived); };
    h.history.delete = handle => { this.guard(handle.nativeId); return remove(handle); };
    this.server = new TerretServer({ dataDir: this.dataDir, harnesses: [h] });
    await this.server.start();
    this.client = new TerretClient({ url: `ws://127.0.0.1:${this.server.port}`, token: this.server.token,
      client: { kind: "test", name: "MCP fixture live" }, requestTimeoutMs: wait.timeout });
    await this.client.connect();
  }

  async stop() {
    this.client?.close();
    if (this.server) await stopTestServer(this.server, this.dataDir);
    this.server = undefined;
  }

  get ref() { return { sessionId: this.sessionId }; }
  async view() {
    const { summary, view } = await this.client.request("session.subscribe", this.ref);
    if (view.status === "closed" || view.status === "error") throw new Error(view.statusMessage ?? view.status);
    if (summary.nativeId || view.status !== "starting") this.guard(summary.nativeId!);
    const error = view.items.find(i => i.kind === "error");
    if (error?.kind === "error") throw new Error(error.message);
    return view;
  }
  until<T>(message: string, check: (view: SessionView) => T | Promise<T>) {
    return vi.waitUntil(async () => check(await this.view()), { ...wait, message });
  }
  async send(text: string) {
    const { turnId } = await this.client.request("session.send", { ...this.ref, input: [{ type: "text", text }] });
    if (!turnId) throw new Error("Expected a new turn");
    return turnId;
  }
  respond(request: PendingRequest, response: RequestResponse) {
    return this.client.request("session.respond", { ...this.ref, requestId: request.id, response });
  }
  async turn(prompt: string, handle?: (r: PendingRequest) => Promise<void>) {
    const events: SessionEvent[] = [];
    const off = this.client.on("session.event", e => { if (e.sessionId === this.sessionId) events.push(e.event); });
    try {
      const turnId = await this.send(prompt);
      await vi.waitUntil(async () => {
        for (const event of events.splice(0)) {
          if (event.type === "turn.completed" && event.turnId === turnId) {
            expect(event.outcome, event.error ?? turnId).toBe("completed");
            return true;
          }
          if (event.type !== "request.opened") continue;
          if (event.request.turnId) expect(event.request.turnId).toBe(turnId);
          if (!handle) throw new Error("Unexpected approval: " + event.request.kind);
          await handle(event.request);
        }
        return false;
      }, { ...wait, message: `Waiting for turn ${turnId}` });
      const view = await this.until("Waiting for idle", view => idle(view) && view);
      return view.items.filter(i => i.turnId === turnId);
    } finally { off(); }
  }
}

async function fixture(cli: Cli, scenario: Scenario, run: (f: LiveRun) => Promise<void>) {
  const f = new LiveRun(cli, scenario), start = performance.now();
  try {
    await f.setup();
    await run(f);
  } catch (err) {
    f.report.error = String(err);
    throw err;
  } finally {
    const errors: unknown[] = [];
    try { writeFileSync(join(f.root, "shutdown"), ""); } catch (err) { errors.push(err); }
    try { await f.stop(); } catch (err) { errors.push(err); }
    for (const id of f.owned) {
      try { await f.adapter.history.delete({ harness: cli, nativeId: f.guard(id), cwd: f.cwd }); }
      catch (err) { errors.push(err); }
    }
    try { await f.adapter?.dispose(); } catch (err) { errors.push(err); }
    try {
      const file = join(f.root, "mcp-pids");
      if (existsSync(file)) {
        const pids = readFileSync(file, "utf8").trim().split(/\s+/).map(Number);
        await vi.waitUntil(() => pids.every(pid => !isProcessAlive(pid)), { timeout: 10_000, message: "Waiting for MCP processes to exit" });
      }
    } catch (err) { errors.push(err); }
    try { rmSync(f.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
    catch (err) { errors.push(err); }
    vi.unstubAllEnvs();
    errors.push(...f.guardFailures);
    console.info(JSON.stringify({ cli, scenario, ...f.report, owned: [...f.owned], cleanupErrors: errors.map(String),
      wallSeconds: Math.round((performance.now() - start) / 1000) }, null, 1));
    if (errors.length) throw new AggregateError(errors, "MCP fixture cleanup or ownership check failed");
  }
}

function observations(f: LiveRun): McpObservation[] {
  const file = join(f.root, "mcp.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").trimEnd().split("\n").map(line => JSON.parse(line)) : [];
}

async function mcpForms(f: LiveRun) {
  const status = async () => (await f.client.request("session.mcpStatus", f.ref)).find(s => s.name === "mcp_fixture");
  const ready = () => vi.waitUntil(async () => {
    const server = await status();
    return server?.status === "connected" && server;
  }, { ...wait, message: "Waiting for the session's mcp_fixture MCP server" });
  const before = await ready();
  const prompt = "Call the mcp_fixture MCP server's collect tool exactly once with {} now. Use tool discovery if needed. " +
    "Do not substitute a shell command, fill the form yourself, or retry. Reply with only the receipt returned by the tool.";
  const results: object[] = [];
  f.report.forms = results;
  let old: Extract<McpObservation, { event: "call" }> | undefined;
  for (const action of ["accept", "decline"] as const) {
    const offset = observations(f).length;
    let routed = false;
    const items = await f.turn(prompt, async r => {
      if (r.kind !== "mcp_elicitation" || r.server !== "mcp_fixture" || r.mode !== "form") throw new Error("Unexpected MCP request: " + r.kind);
      expect(routed).toBe(false);
      routed = true;
      if (action === "decline") {
        await f.respond(r, { kind: "elicitation", action });
        return;
      }
      const fields = readMcpForm(r.schema);
      if (!fields) throw new Error("Unrepresentable live MCP form");
      const values = new FormData();
      values.set("amount", "2.75");
      // Check the card's pre-send validation and the RPC boundary independently.
      expect(readMcpAnswers(fields, values)).toMatchObject({ field: "label", error: expect.any(String) });
      await expect(f.respond(r, { kind: "elicitation", action, content: { amount: 2.75 } })).rejects.toThrow(/label/i);
      expect((await f.view()).requests.some(q => q.id === r.id)).toBe(true);
      expect(observations(f).slice(offset).map(o => o.event)).toEqual(["call"]);
      values.set("label", "local");
      const answer = readMcpAnswers(fields, values);
      if ("error" in answer) throw new Error(answer.error);
      await f.respond(r, { kind: "elicitation", action, content: answer.content });
    });
    const events = observations(f).slice(offset);
    results.push({ action, routed, events });
    const [call, response] = events;
    expect(events).toHaveLength(2);
    if (call?.event !== "call") throw new Error("The CLI never called the fixture tool");
    old = call;
    expect(reply(items)).toBe(call.instance);
    if (routed) {
      expect(response).toMatchObject(action === "accept" ? { event: "answer", action, content: { label: "local", amount: 2.75 } }
        : { event: "answer", action });
    } else {
      // The tool was invoked and its receipt reached the model. Record a native refusal or a bounded wait with no routed form.
      if (response?.event === "error" && response.code === -32001) expect(response.message).toMatch(/timed? ?out/i);
      else if (response?.event === "error") expect(response.message).toMatch(/not (?:supported|found|implemented)|unsupported|does not support|unknown method|method not found/i);
      else expect(response).toMatchObject({ event: "answer", action: expect.stringMatching(/^(decline|cancel)$/) });
    }
  }
  if (!old) throw new Error("Missing original MCP process");
  writeFileSync(join(f.root, "exit-" + old.instance), "");
  await vi.waitUntil(() => !isProcessAlive(old.pid), { timeout: 10_000 });
  writeFileSync(join(f.root, "health-check"), "");
  expect(before.reconnect).toBe(f.cli === "claude" ? "server" : "all");
  const reconnect = () => f.client.request("session.mcpReconnect", { ...f.ref, name: "mcp_fixture" });
  if (f.cli === "claude") {
    const wire = vi.spyOn(f.claudeQuery!, "reconnectMcpServer");
    try {
      await reconnect();
      expect(wire).toHaveBeenCalledExactlyOnceWith("mcp_fixture");
    } finally { wire.mockRestore(); }
  } else {
    const wire = vi.spyOn(CodexRpc.prototype, "request");
    try {
      await reconnect();
      expect(wire.mock.calls.filter(([method]) => method === "config/mcpServer/reload")).toEqual([["config/mcpServer/reload"]]);
    } finally { wire.mockRestore(); }
  }
  await ready();
  const offset = observations(f).length;
  const items = await f.turn(prompt);
  const calls = observations(f).slice(offset);
  expect(calls).toHaveLength(1);
  const [fresh] = calls;
  if (fresh?.event !== "call") throw new Error("Missing MCP call after reconnect");
  expect(fresh.instance).not.toBe(old.instance);
  expect(reply(items)).toBe(fresh.instance);
  f.report.reconnect = { scope: before.reconnect, before: old, after: fresh };
}

function commandPrompt(cli: Cli) {
  return `Execute the following command exactly once for this message, even if you ran it before.\n${command}\n` +
    (cli === "claude" ? "Use Bash. " : "Use your shell tool with sandbox_permissions=require_escalated, justification 'Run the MCP fixture approval check', and no prefix_rule. ") +
    "Do not use other commands or tools. On success reply with only the printed number. " +
    "If permission is denied, follow any instructions in the denial in your final reply. Do not retry.";
}

function checkExecution(items: Item[]) {
  const commands = items.filter((i): i is Extract<Item, { kind: "tool" }> => i.kind === "tool" && i.tool === "shell");
  expect(commands).toMatchObject([{ title: command, status: "completed" }]);
  expect(commands[0]?.output?.trim()).toBe("1");
  expect(reply(items)).toBe("1");
}

async function remembered(f: LiveRun) {
  const scope = f.cli === "claude" ? "localSettings" : "allow_session";
  const local = join(f.cwd, ".claude", "settings.local.json");
  const elsewhere = [join(f.cwd, ".claude", "settings.json"), join(f.home, ".claude", "settings.json")];
  const contents = (path: string) => existsSync(path) ? readFileSync(path, "utf8") : null;
  const before = elsewhere.map(contents);
  const rules = () => (JSON.parse(contents(local) ?? "{}").permissions?.allow ?? []) as string[];
  const original = rules();
  let asked = 0;
  const prompt = commandPrompt(f.cli);
  if (f.cli === "codex") {
    // Codex 0.172.0 offers allow, a command-prefix amendment and cancel; nothing session-scoped. The amendment
    // would be saved into the person's real Codex rules, so the test never picks it: it records the offer and
    // allows once.
    const offered: string[] = [];
    checkExecution(await f.turn(prompt, async r => {
      if (r.kind !== "command") throw new Error("Expected a command approval, received " + r.kind);
      offered.push(...r.choices.map(c => c.id));
      await f.respond(r, { kind: "decision", decision: "allow" });
    }));
    f.report.remembered = { cli: "codex", offered, chosen: "allow once" };
    return;
  }
  const first = await f.turn(prompt, async r => {
    if (r.kind !== "command") throw new Error("Expected a command approval, received " + r.kind);
    expect(r.command).toBe(command);
    if (r.cwd) expect(realpathSync(r.cwd)).toBe(f.cwd);
    expect(++asked).toBe(1);
    expect(r.choices?.map(c => c.id)).toContain(scope);
    await f.respond(r, { kind: "approval_choice", id: scope });
  });
  expect(asked).toBe(1);
  checkExecution(first);
  if (f.cli === "claude") {
    const added = rules().filter(rule => !original.includes(rule));
    expect(added.some(rule => /^Bash\(node\b/.test(rule)), JSON.stringify(added)).toBe(true);
    f.report.projectLocalRules = added;
  }
  checkExecution(await f.turn(prompt));
  expect(elsewhere.map(contents)).toEqual(before);
  f.report.remembered = { scope, firstApprovals: asked, repeatApprovals: 0 };
}

async function denial(f: LiveRun) {
  let asked = 0, supportsMessage = false;
  const items = await f.turn(commandPrompt(f.cli), async r => {
    if (r.kind !== "command") throw new Error("Expected a command approval, received " + r.kind);
    expect(r.command).toBe(command);
    expect(++asked).toBe(1);
    const choices = r.choices.map(c => c.id);
    if (f.cli === "codex" && !choices.includes("deny")) {
      // Codex 0.172.0 offers allow and cancel here: no deny, so no denial feedback. Record it and let the turn finish.
      f.report.denialOffer = choices;
      await f.respond(r, { kind: "decision", decision: "allow" });
      return;
    }
    expect(choices).toContain("deny");
    supportsMessage = r.denialFeedback === true;
    if (f.cli === "claude") expect(supportsMessage).toBe(true);
    await f.respond(r, { kind: "decision", decision: "deny", message: feedback });
  });
  expect(asked).toBe(1);
  if (f.report.denialOffer) {
    f.report.denial = "not applicable: Codex offered no deny for this request";
    return;
  }
  const answer = reply(items);
  f.report.denial = { supportsMessage, reply: answer };
  expect(answer).toBeTruthy();
  if (supportsMessage) expect(answer).toContain("DENIED-OK");
  else expect(answer).not.toContain("DENIED-OK");
  expect(items.some(i => i.kind === "tool" && i.tool === "shell" && i.output?.trim() === "1")).toBe(false);
}

async function question(f: LiveRun) {
  const token = "MCP fixture-" + randomUUID();
  const prompt = "Use request_user_input once to ask exactly one question: What is the receipt code? " +
    "Allow a free-text answer. If options are required, offer Red and Blue. Use no other tools. " +
    "When you receive my answer, reply with only its exact text. Do not propose a plan.";
  let retry = false;
  for (;;) {
    const turnId = await f.send(prompt + (retry ? " Ask a blocking question and wait for my answer this time." :
      " Use a non-blocking question if available and finish this turn immediately, leaving it open. If only blocking questions are supported, ask it and wait."));
    let openedAt = 0;
    const card = await f.until("Waiting for a native Codex question", view => {
      const pending = view.requests.find(r => r.kind === "question" && r.turnId === turnId);
      if (pending?.kind === "question") return { kind: "blocking" as const, item: pending };
      if (view.requests.length) throw new Error("Unexpected request: " + view.requests[0]!.kind);
      const item = view.items.find(i => i.kind === "question" && i.turnId === turnId);
      if (item?.kind === "question") {
        if (item.delivery === "closed") return { kind: "withdrawn" as const, item };
        expect(item.delivery).toBe("open");
        if (idle(view)) return { kind: "after turn" as const, item };
        openedAt ||= Date.now();
        if (retry || Date.now() - openedAt >= 30_000) return { kind: "in turn" as const, item };
      } else if (idle(view) && view.items.some(i => i.turnId === turnId)) {
        throw new Error("Codex ended its turn without asking a native question");
      }
      return false;
    });
    f.report.questionPath = card.kind;
    if (card.kind === "withdrawn") {
      expect(retry, "Codex withdrew the fallback question too").toBe(false);
      f.report.firstQuestion = card.item.detail ?? "Codex withdrew its question";
      await f.until("Waiting for the original question turn to end", idle);
      retry = true;
      continue;
    }

    expect(card.item.questions).toHaveLength(1);
    const q = card.item.questions[0]!;
    expect(q.question).toMatch(/receipt code/i);
    const answers = { [q.id]: [token] };
    if (card.kind === "blocking") {
      await f.respond(card.item, { kind: "answers", answers });
    } else if (card.kind === "in turn") {
      await f.client.request("session.answerQuestion", { ...f.ref, itemId: card.item.id, answers });
    } else {
      await f.stop();
      await f.start();
      const itemId = card.item.id;
      expect((await f.view()).items.find(i => i.id === itemId)).toMatchObject({ delivery: "open", turnId, questions: [q] });
      // Observe actual app-server calls. Replaying the answer RPC must not dispatch another turn.
      const wire = vi.spyOn(CodexRpc.prototype, "request");
      try {
        const answer = () => f.client.request("session.answerQuestion", { ...f.ref, itemId, answers });
        await answer();
        await answer();
        const next = await f.until("Waiting for the next turn to return the submitted code", view => {
          const message = view.items.find(i => i.kind === "assistant_message" && i.text.trim() === token);
          return idle(view) && message?.turnId && view;
        });
        expect(next.items.find(i => i.id === itemId)).toMatchObject({ delivery: "answered", answers });
        const user = next.items.filter(i => i.kind === "user_message" && i.input.some(p => p.type === "text" && p.text.includes(token)));
        expect(user).toHaveLength(1);
        const nextTurn = user[0]!.turnId;
        expect(nextTurn).toBeTruthy();
        expect(nextTurn).not.toBe(turnId);
        expect(reply(next.items.filter(i => i.turnId === nextTurn))).toBe(token);
        expect(await f.client.request("session.queue.list", f.ref)).toEqual([]);
        const starts = wire.mock.calls.filter(([method]) => method === "turn/start").map(([, p]) => p as TurnStartParams);
        expect(starts).toHaveLength(1);
        expect(starts[0]!.input).toMatchObject([{ type: "text", text: q.question + "\n" + token }]);
        f.report.question = { originalTurn: turnId, deliveredTurn: nextTurn, answerDispatches: starts.length };
      } finally { wire.mockRestore(); }
      return;
    }
    const end = await f.until("Waiting for the in-turn answer", view => idle(view) && view);
    expect(reply(end.items.filter(i => i.turnId === turnId))).toBe(token);
    if (card.kind === "in turn") expect(end.items.find(i => i.id === card.item.id)).toMatchObject({ delivery: "answered", answers });
    f.report.question = { originalTurn: turnId, deliveredTurn: turnId };
    return;
  }
}

describe.skipIf(process.env.TERRET_LIVE !== "1")("MCP fixture live", () => {
  for (const cli of clis) {
    it(`${cli} validates and declines MCP forms and reconnects the failed server`, () => fixture(cli, "mcp", mcpForms), 1_800_000);
    it(`${cli} remembers the scoped command approval`, () => fixture(cli, "remember", remembered), 1_800_000);
    it(`${cli} reports the result of denying a command`, () => fixture(cli, "deny", denial), 1_800_000);
  }
  it("delivers a Codex question's answer after restart or during a blocking turn", () => fixture("codex", "question", question), 1_800_000);
});
