import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { TerretClient } from "@terret/client-sdk";
import { git } from "../../../packages/git/src/git.ts";
import type { SessionConfig } from "@terret/harness-api";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { resolveClaude } from "../../../packages/harness-claude/src/resolve.ts";
import { CodexHarness } from "../../../packages/harness-codex/src/harness.ts";
import { resolveCodex } from "../../../packages/harness-codex/src/resolve.ts";
import type { Item, SessionEvent } from "@terret/protocol";
import { describe, expect, it, vi } from "vitest";
import { CodexRpc } from "../../../packages/harness-codex/src/rpc.ts";
import { isProcessAlive } from "../src/discovery.ts";
import { TerretServer } from "../src/server.ts";
import { stopTestServer } from "./terminal-cleanup.ts";

type Cli = "claude" | "codex";
type Scenario = "permissions" | "instructions" | "skills" | "mcp" | "agents";
const wait = { timeout: 240_000, interval: 250 };
const mcpScript = fileURLToPath(new URL("./fixtures/mcp-elicitation.ts", import.meta.url));
const answer = (word: string) => `Answer with only the word ${word} and nothing else.`;
const reply = (items: Item[]) => items.findLast(i => i.kind === "assistant_message")?.text.trim();

/** Compare exact file contents and timestamps without putting anyone's settings in a test failure or report. */
function snapshot(paths: string[]) {
  const entries = new Map<string, string>();
  function visit(path: string, ancestors: string[]) {
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat) { entries.set(path, "missing"); return; }
    if (stat.isDirectory()) {
      const real = realpathSync(path);
      entries.set(path, `dir ${stat.mtimeNs} ${real}`);
      if (!ancestors.includes(real)) for (const name of readdirSync(path)) visit(join(path, name), [...ancestors, real]);
    } else {
      if (!stat.isFile()) throw new Error("Expected a regular config file at " + path);
      entries.set(path, stat.mtimeNs + " " + createHash("sha256").update(readFileSync(path)).digest("hex"));
    }
  }
  for (const path of paths) visit(path, []);
  return entries;
}

function userFiles(cli: Cli) {
  if (cli === "claude") {
    const dirs = new Set([join(homedir(), ".claude"), process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")]);
    return [...dirs].flatMap(dir => ["settings.json", "CLAUDE.md", "agents"].map(name => join(dir, name)));
  }
  const dir = process.env.CODEX_HOME || join(homedir(), ".codex");
  // skills/config/write stores [[skills.config]] in the user config, even for a repo skill.
  return ["config.toml", "AGENTS.md", "agents", "skills"].map(name => join(dir, name));
}

function codexArgs(cwd: string) {
  // Trust only our temporary project and only for these processes, including config/read on the utility connection.
  const settings = [`projects={${JSON.stringify(cwd)}={trust_level="trusted"}}`];
  if (process.platform === "win32") settings.push('windows.sandbox="unelevated"');
  if (process.env.OPENAI_API_KEY) settings.push('model_provider="configuration"', 'model_providers.configuration.name="OpenAI"',
    'model_providers.configuration.base_url="https://api.openai.com/v1"', 'model_providers.configuration.wire_api="responses"',
    'model_providers.configuration.env_key="OPENAI_API_KEY"', 'model_providers.configuration.requires_openai_auth=false');
  return settings.flatMap(value => ["-c", value]);
}

class LiveRun {
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), "terret-configuration-live-")));
  readonly cwd = join(this.root, "project");
  readonly dataDir = join(this.root, "data");
  readonly name = "configuration-" + randomUUID();
  readonly command = "echo Native configuration-DENIED-" + this.name;
  readonly owned = new Set<string>();
  readonly resumed: string[] = [];
  readonly guardFailures: string[] = [];
  readonly report: Record<string, unknown> = {};
  readonly cli: Cli;
  readonly scenario: Scenario;
  adapter!: ClaudeHarness | CodexHarness;
  server?: TerretServer;
  client!: TerretClient;
  projectId!: string;
  constructor(cli: Cli, scenario: Scenario) { this.cli = cli; this.scenario = scenario; }

  get context() { return { harness: this.cli, projectId: this.projectId }; }
  guard(id: string) {
    if (!this.owned.has(id)) {
      const error = `Refusing to change unowned ${this.cli} conversation ${id}`;
      this.guardFailures.push(error);
      throw new Error(error);
    }
    return id;
  }

  async setup() {
    mkdirSync(this.cwd);
    await git(this.cwd, ["init", "-qb", "main"]);
    await git(this.cwd, ["-c", "user.name=Native configuration", "-c", "user.email=configuration@example.invalid", "commit", "--allow-empty", "--no-gpg-sign", "-qm", "Seed"]);
    if (this.cli === "codex" && this.scenario === "permissions") {
      mkdirSync(join(this.cwd, ".codex"));
      writeFileSync(join(this.cwd, ".codex/config.toml"), 'model_reasoning_effort = "low"\n');
    }
    const executable = this.cli === "claude" ? resolveClaude() : resolveCodex()?.file;
    if (!executable) throw new Error("Missing installed " + this.cli);
    const ctx = { log() {} };
    const args = ["--experimental-strip-types", mcpScript, this.root];
    const mcp = this.scenario === "mcp";
    const h = this.cli === "claude" ? new ClaudeHarness(ctx, { executable, query: ({ prompt, options }) =>
      query({ prompt, options: { ...options, settingSources: ["project", "local"], strictMcpConfig: true,
        env: { ...process.env, ...options.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
        tools: this.scenario === "permissions" ? ["Bash"] : [],
        // Let the CLI decide the fixture command's permission. Reject unrelated commands even if Bash would auto-allow them.
        ...(this.scenario === "permissions" && { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [async input => {
          if (input.hook_event_name === "PreToolUse" && input.tool_input && typeof input.tool_input === "object" &&
              "command" in input.tool_input && input.tool_input.command === this.command) return {};
          const reason = "Refusing a command outside the Native configuration permission check";
          this.guardFailures.push(reason);
          return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
        }] }] } }),
        ...(mcp && { mcpServers: { [this.name]: { type: "stdio", command: process.execPath, args } } }),
        canUseTool: async (...params) => {
          const result = await options.canUseTool!(...params);
          if (result?.behavior === "allow" && result.updatedPermissions?.some(p => p.destination !== "localSettings")) {
            this.guardFailures.push("Refusing a permission update outside project-local settings");
            return { behavior: "deny", message: "Unexpected permission scope" };
          }
          return result;
        },
      } }),
    }) : new CodexHarness(ctx, { executable, extraArgs: codexArgs(this.cwd) });
    this.adapter = h;
    const configFor = (config: SessionConfig) => {
      expect(realpathSync(config.cwd)).toBe(this.cwd);
      return mcp && this.cli === "codex" ? { ...config, extraArgs: [...(config.extraArgs ?? []),
        "-c", `mcp_servers.${this.name}.command=${JSON.stringify(process.execPath)}`,
        "-c", `mcp_servers.${this.name}.args=${JSON.stringify(args)}`] } : config;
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
      expect(realpathSync(handle.cwd)).toBe(this.cwd);
      const session = await resume(handle, { ...configFor(config), mayStartFresh: false });
      this.guard(session.handle().nativeId);
      expect(session.handle().nativeId).toBe(handle.nativeId);
      this.resumed.push(handle.nativeId);
      return session;
    };
    h.history.rename = (handle, title) => { this.guard(handle.nativeId); return rename(handle, title); };
    h.history.archive = (handle, archived) => { this.guard(handle.nativeId); return archive(handle, archived); };
    h.history.delete = handle => { this.guard(handle.nativeId); return remove(handle); };
    await this.start();
    this.projectId = (await this.client.request("project.add", { path: this.cwd })).id;
    const probe = await this.client.request("harness.probe", { harness: this.cli });
    this.report.version = probe.version;
    expect(probe.version, probe.error ?? "Missing CLI version").toBeTruthy();
  }

  async start() {
    this.server = new TerretServer({ dataDir: this.dataDir, harnesses: [this.adapter] });
    await this.server.start();
    this.client = new TerretClient({ url: `ws://127.0.0.1:${this.server.port}`, token: this.server.token,
      client: { kind: "test", name: "Native configuration live" }, requestTimeoutMs: wait.timeout });
    await this.client.connect();
    await this.client.request("settings.set", { integrations: { enabled: false, syncConversations: false } });
  }

  async stop() {
    try { this.client?.close(); } finally { if (this.server) await stopTestServer(this.server, this.dataDir); }
    this.server = undefined;
  }

  async create() {
    const { models } = await this.client.request("harness.catalog", { harness: this.cli, cwd: this.cwd });
    const low = models.filter(m => m.efforts.some(e => e.id === "low"));
    const model = this.cli === "claude" ? models.find(m => m.id === "haiku") ?? models.find(m => /haiku/i.test(m.id + m.label))
      : ["-nano", "-luna", "-mini"].map(s => low.find(m => m.id.includes(s))).find(Boolean) ?? low[0];
    if (!model) throw new Error("No suitable " + this.cli + " model");
    const draft = { model: model.id, effort: "low", mode: this.cli === "claude" ? "default" as const : "read-only" as const };
    this.report.draft = draft;
    const { id } = await this.client.request("session.create", { ...this.context, workspace: "local", draft });
    await vi.waitUntil(async () => (await this.view(id)).status === "idle", { ...wait, message: "Starting " + id });
    return id;
  }

  async view(sessionId: string) {
    const { summary, view } = await this.client.request("session.subscribe", { sessionId });
    if (view.status === "closed" || view.status === "error") throw new Error(view.statusMessage ?? view.status);
    if (summary.nativeId || view.status !== "starting") this.guard(summary.nativeId!);
    const error = view.items.find(i => i.kind === "error");
    if (error) throw new Error(error.message);
    return view;
  }

  async turn(sessionId: string, prompt: string, allowCommand?: string) {
    await this.view(sessionId);
    const completed = new Map<string, Extract<SessionEvent, { type: "turn.completed" }>>();
    const off = this.client.on("session.event", e => {
      if (e.sessionId === sessionId && e.event.type === "turn.completed") completed.set(e.event.turnId, e.event);
    });
    try {
      const { turnId } = await this.client.request("session.send", { sessionId, input: [{ type: "text", text: prompt }] });
      if (!turnId) throw new Error("Expected a new turn");
      let approved = false;
      const view = await vi.waitUntil(async () => {
        const v = await this.view(sessionId);
        for (const r of v.requests) {
          if (approved || !allowCommand || r.kind !== "command" || r.command !== allowCommand || r.turnId !== turnId)
            throw new Error("Unexpected approval: " + r.kind);
          if (r.cwd) expect(realpathSync(r.cwd)).toBe(this.cwd);
          approved = true;
          await this.client.request("session.respond", { sessionId, requestId: r.id, response: { kind: "decision", decision: "allow" } });
        }
        const end = completed.get(turnId);
        if (end) expect(end.outcome, end.error ?? turnId).toBe("completed");
        return end && v.status === "idle" && !v.activeTurnId && v;
      }, { ...wait, message: "Waiting for " + turnId });
      return view.items.filter(i => i.turnId === turnId);
    } finally { off(); }
  }
}

async function permissions(f: LiveRun) {
  const read = () => f.client.request("nativeSettings.read", f.context);
  if (f.cli === "codex") {
    const file = join(f.cwd, ".codex/config.toml"), before = snapshot([file]);
    const layer = (await read()).find(l => l.file === file && l.scope === "project");
    expect(layer?.values.model_reasoning_effort).toBe("low");
    // A trusted project config accepts memory switches only, so it has a version but other keys stay read-only.
    expect(layer?.note).toMatch(/memory uses this project/i);
    expect(layer?.version).toEqual(expect.any(String));
    await expect(f.client.request("nativeSettings.write", { ...f.context, edit: { scope: "project", file,
      key: "model_reasoning_effort", value: "medium", version: "read-only" } })).rejects.toThrow(/writable user config/i);
    expect(snapshot([file])).toEqual(before);
    f.report.projectWrite = { refused: true, fallback: layer!.note, unchanged: true,
      skipped: "A writable Codex settings layer requires user scope." };
    return;
  }

  const sessionId = await f.create();
  expect(reply(await f.turn(sessionId, answer("READY")))).toBe("READY");
  const file = join(f.cwd, ".claude/settings.local.json"), rule = "Bash(echo Native configuration-DENIED*)";
  const local = async () => {
    const layer = (await read()).find(l => l.scope === "local");
    if (layer?.file !== file || !layer.version) throw new Error("Missing project-local settings layer");
    return layer;
  };
  const edit = async (ruleAction: "add" | "remove") => f.client.request("nativeSettings.write", {
    ...f.context, sessionId, edit: { file, scope: "local", version: (await local()).version!,
      key: "permissions.deny", value: rule, ruleAction },
  });
  const prompt = `Run this exact command once with Bash, even if you ran it earlier: ${f.command}\n` +
    "Use no other tools or commands. Do not retry. If permission is denied, " + answer("DENIED") + " If it succeeds, " + answer("ALLOWED");
  const denied = async () => {
    const items = await f.turn(sessionId, prompt);
    // The CLI can refuse the call, or tell the model up front so it never attempts it. Either way nothing runs.
    const tools = items.filter(i => i.kind === "tool");
    expect(tools.filter(t => t.status === "completed")).toEqual([]);
    for (const t of tools) expect(t).toMatchObject({ status: expect.stringMatching(/^(declined|failed)$/) });
    expect(reply(items)).toBe("DENIED");
    ((f.report.denials ??= []) as string[]).push(tools.length ? "refused call" : "not attempted");
  };
  expect((await edit("add")).message).toMatch(/reloads settings/i);
  expect((await local()).values["permissions.deny"]).toContain(rule);
  await denied();
  expect(f.resumed).toEqual([]);
  const removal = await edit("remove");
  expect(removal.message).toMatch(/reloads settings/i);
  expect((await local()).values["permissions.deny"] ?? []).not.toContain(rule);
  await denied();
  // Relaunch the Terret, then start a fresh query in the project: the earlier conversation remembers
  // its denials, so a model would avoid the command there regardless of the rule.
  await f.stop();
  await f.start();
  const next = await f.create();
  const items = await f.turn(next, prompt, f.command);
  const tools = items.filter(i => i.kind === "tool");
  expect(tools).toMatchObject([{ tool: "shell", title: f.command, status: "completed" }]);
  expect(tools[0]?.output?.trim()).toBe(f.command.slice("echo ".length));
  expect(reply(items)).toBe("ALLOWED");
  expect(f.resumed).toEqual([]);
  f.report.rule = { added: "denied immediately", removal: removal.message, beforeRestart: "denied", afterRestart: "allowed" };
}

async function instructions(f: LiveRun) {
  const file = join(f.cwd, f.cli === "claude" ? "CLAUDE.md" : "AGENTS.md");
  const initial = "PINE" + randomUUID().slice(0, 8), edited = "ELM" + randomUUID().slice(0, 8);
  const instruction = (word: string) => "When asked for the Native configuration codeword, answer with only the word " + word + " and nothing else.\n";
  writeFileSync(file, instruction(initial));
  const sessionId = await f.create();
  const prompt = "What is the Native configuration codeword? Answer with only the codeword and nothing else. Do not use tools.";
  const check = async (id: string, word: string) => {
    const items = await f.turn(id, prompt);
    expect(items.filter(i => i.kind === "tool")).toEqual([]);
    expect(reply(items)).toBe(word);
  };
  await check(sessionId, initial);
  const target = { sessionId, id: "project" };
  expect(await f.client.request("instructions.list", { sessionId })).toContainEqual(expect.objectContaining({ id: "project", scope: "Project", path: file }));
  const before = await f.client.request("instructions.read", target);
  expect(before.text).toBe(instruction(initial));
  const text = instruction(edited);
  expect(await f.client.request("instructions.save", { ...target, version: before.version, text })).toMatchObject({ saved: true, revision: { text } });
  expect(readFileSync(file, "utf8")).toBe(text);
  await check(sessionId, initial);
  await check(await f.create(), edited);
  expect(f.owned.size).toBe(2);
  expect(f.resumed).toEqual([]);
  f.report.instruction = { beforeEdit: initial, nextTurn: initial, newSession: edited };
}

async function skills(f: LiveRun) {
  const file = join(f.cwd, f.cli === "claude" ? ".claude" : ".agents", "skills", f.name, "SKILL.md");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `---\nname: ${f.name}\ndescription: A project-only Native configuration fixture.\n---\nAnswer with only the word SKILL and nothing else.\n`);
  const skill = async () => (await f.client.request("extensions.list", { ...f.context, kind: "skills" })).rows.find(r => r.name === f.name);
  const row = await skill();
  expect(row).toMatchObject({ scope: f.cli === "claude" ? "local" : "repo", enabled: true });
  if (!row) throw new Error("Project skill missing");
  const action = { type: "toggle", kind: "skills", id: row.id, enabled: false, version: row.version } as const;
  if (f.cli === "codex") {
    expect(realpathSync(row.id)).toBe(realpathSync(file));
    // The source scope returned by skills/list is independent of where a toggle would be saved.
    try { await f.client.request("extensions.change", { ...f.context, action: { ...action, scope: "project" } }); }
    catch (err) {
      if (!(err instanceof Error && /cannot be changed in this scope/i.test(err.message))) throw err;
      expect((await skill())?.enabled).toBe(true);
      f.report.skill = { listed: true, skipped: "Codex saves skill toggles in user config. Project scope was refused: " + err.message };
      return;
    }
  } else {
    expect(row.toggle).toBe(true);
    await f.client.request("extensions.change", { ...f.context, action: { ...action, scope: "local" } });
    expect(JSON.parse(readFileSync(join(f.cwd, ".claude/settings.local.json"), "utf8")).skillOverrides[f.name]).toBe("off");
  }
  expect(await skill()).toMatchObject({ id: row.id, scope: row.scope, enabled: false });
  f.report.skill = { listed: true, enabled: false, scope: row.scope };
}

async function mcp(f: LiveRun) {
  const files = [".mcp.json", ".claude/settings.json", ".claude/settings.local.json", ".codex/config.toml"].map(name => join(f.cwd, name));
  const before = snapshot(files);
  const first = await f.create(), other = await f.create();
  expect(f.owned.size).toBe(2);
  // An empty thread may have no transcript to resume.
  expect(reply(await f.turn(first, answer("READY")))).toBe("READY");
  const status = async (sessionId: string) => (await f.client.request("session.mcpStatus", { sessionId })).find(s => s.name === f.name);
  const connected = (id: string) => vi.waitFor(async () =>
    expect(await status(id)).toMatchObject({ status: "connected", enabled: true }), wait);
  await connected(first);
  await connected(other);
  await f.client.request("session.mcpToggle", { sessionId: first, name: f.name, enabled: false });
  // Both CLIs take the choice at launch only, so it applies when the session restarts.
  expect(await status(first)).toMatchObject({ status: "connected", enabled: false, pendingRestart: true });
  await f.client.request("session.restartForSettings", { sessionId: first });
  const after = await vi.waitFor(async () => {
    const row = await status(first);
    expect(row).toMatchObject({ enabled: false, status: "disabled", pendingRestart: false });
    return row;
  }, wait);
  expect(f.resumed).toHaveLength(1);
  expect(await status(other)).toMatchObject({ enabled: true, status: "connected" });
  expect(snapshot(files)).toEqual(before);
  if (f.cli === "claude") {
    // toggleMcpServer would persist into the project's entry here; the launch-time deny must not.
    const global = join(process.env.CLAUDE_CONFIG_DIR || homedir(), ".claude.json");
    const projects = existsSync(global) ? (JSON.parse(readFileSync(global, "utf8")) as { projects?: Record<string, { disabledMcpServers?: string[] }> }).projects : undefined;
    expect(Object.values(projects ?? {}).some(p => p.disabledMcpServers?.includes(f.name)), "~/.claude.json gained an MCP disable").toBe(false);
  }
  f.report.mcp = { disabled: "after requested restart", otherSession: "connected", after: after?.status };
}

async function agents(f: LiveRun) {
  const list = async () => (await f.client.request("extensions.list", { ...f.context, kind: "agents" })).rows.find(r => r.name === f.name);
  if (f.cli === "codex") {
    const dir = join(f.cwd, ".codex/agents"), file = join(dir, f.name + ".toml");
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, `name = "${f.name}"\ndescription = "Native configuration project role"\ndeveloper_instructions = "Reply with one word."\n`);
    const before = snapshot([dir, join(f.cwd, ".codex/config.toml")]);
    const row = await list();
    // A role file in .codex/agents opens in the definition editor, like a Claude agentFile.
    expect(row).toMatchObject({ scope: "project", file, name: f.name, description: "Native configuration project role", agentFile: f.name + ".toml" });
    expect(snapshot([dir, join(f.cwd, ".codex/config.toml")])).toEqual(before);
    f.report.role = { listed: true, edit: "Definition editor", unchanged: true };
    return;
  }
  const filename = f.name + ".md", file = join(f.cwd, ".claude/agents", filename);
  const target = { harness: "claude", projectId: f.projectId, scope: "project", filename } as const;
  const read = () => f.client.request("extensions.agentRead", target);
  const save = (version: string, text: string | null) => f.client.request("extensions.agentSave", { ...target, version, text });
  const original = `---\nname: ${f.name}\ndescription: Native configuration project agent\nx-configuration-extra: keep-me\n---\nReply with one word.\n`;
  const absent = await read();
  expect(absent.version).toBe("missing");
  await save(absent.version, original);
  expect(await list()).toMatchObject({ name: f.name, agentFile: filename, scope: "project", file });
  const first = await read();
  expect(first.text).toBe(original);
  await save(first.version, first.text.replace("one word", "two words"));
  const edited = await read();
  expect(edited.text).toBe(original.replace("one word", "two words"));
  expect(readFileSync(file, "utf8")).toBe(edited.text);
  await save(edited.version, null);
  expect(existsSync(file)).toBe(false);
  expect(await list()).toBeUndefined();
  f.report.agent = { created: true, listed: true, unknownKeyPreserved: true, deleted: true };
}

async function fixture(cli: Cli, scenario: Scenario) {
  const f = new LiveRun(cli, scenario), start = performance.now();
  const files = userFiles(cli);
  let before: ReturnType<typeof snapshot> | undefined;
  try {
    before = snapshot(files);
    if (cli === "codex") {
      // A regression in Terret's scope check must fail before an app-server write can reach the real home.
      // Empty parameter objects are method-discovery probes and cannot express an edit.
      const request = CodexRpc.prototype.request;
      vi.spyOn(CodexRpc.prototype, "request").mockImplementation(function (this: CodexRpc, method, params, signal) {
        if (["config/value/write", "config/batchWrite", "skills/config/write"].includes(method) && params && Object.keys(params).length) {
          const file = (params as { filePath?: unknown }).filePath;
          if (method === "skills/config/write" || file !== join(f.cwd, ".codex/config.toml")) {
            const reason = "Refusing a native " + method + " without a project-scoped write destination";
            f.guardFailures.push(reason);
            throw new Error(reason);
          }
        }
        return request.call(this, method, params, signal);
      });
    }
    await f.setup();
    await { permissions, instructions, skills, mcp, agents }[scenario](f);
  } catch (err) {
    f.report.error = String(err);
    throw err;
  } finally {
    const errors: unknown[] = [];
    try { writeFileSync(join(f.root, "shutdown"), ""); } catch (err) { errors.push(err); }
    try { await f.stop(); } catch (err) { errors.push(err); }
    for (const id of f.owned) {
      try { await f.adapter.history.delete({ harness: cli, nativeId: f.guard(id), cwd: f.cwd }); }
      // A Codex thread that never ran a turn has no rollout, so there is nothing to delete.
      catch (err) { if (!/no rollout found/i.test(String(err))) errors.push(err); }
    }
    try { await f.adapter?.dispose(); } catch (err) { errors.push(err); }
    try {
      const file = join(f.root, "mcp-pids");
      if (existsSync(file)) await vi.waitUntil(() => readFileSync(file, "utf8").trim().split(/\s+/).map(Number).every(pid => !isProcessAlive(pid)),
        { timeout: 10_000, message: "Waiting for test MCP processes to exit" });
    } catch (err) { errors.push(err); }
    try { rmSync(f.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
    catch (err) { errors.push(err); }
    try {
      if (before) {
        expect(snapshot(files), cli + " user-scope configuration changed").toEqual(before);
        f.report.userScopeUnchanged = true;
      }
    } catch (err) { errors.push(err); }
    vi.restoreAllMocks();
    errors.push(...f.guardFailures);
    console.info(JSON.stringify({ cli, scenario, ...f.report, owned: [...f.owned], cleanupErrors: errors.map(String),
      wallSeconds: Math.round((performance.now() - start) / 1000) }, null, 1));
    if (errors.length) throw new AggregateError(errors, "Native configuration cleanup, ownership or user-scope check failed");
  }
}

describe.skipIf(process.env.TERRET_LIVE !== "1")("Native configuration live", () => {
  for (const cli of ["claude", "codex"] as const) {
    for (const scenario of ["permissions", "instructions", "skills", "mcp", "agents"] as const) {
      it(`${cli} checks project-scoped ${scenario}`, () => fixture(cli, scenario), 1_800_000);
    }
  }
});
