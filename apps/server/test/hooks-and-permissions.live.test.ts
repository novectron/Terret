import { insideFolder } from "@terret/platform";
import { readHistoryPage } from "./read-history-page.ts";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, type Query } from "@anthropic-ai/claude-agent-sdk";
import { TerretClient } from "@terret/client-sdk";
import { git } from "../../../packages/git/src/git.ts";
import { type SessionConfig } from "@terret/harness-api";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { resolveClaude } from "../../../packages/harness-claude/src/resolve.ts";
import { CodexHarness } from "../../../packages/harness-codex/src/harness.ts";
import { resolveCodex } from "../../../packages/harness-codex/src/resolve.ts";
import type { Item, SessionEvent, SessionView } from "@terret/protocol";
import { describe, expect, it, vi } from "vitest";
import { connect, processConnector } from "../../../packages/harness-codex/src/connection.ts";
import type { HooksListResponse, ItemCompletedNotification, ThreadReadResponse, ThreadStartedNotification } from "../../../packages/harness-codex/src/generated/protocol.ts";
import { lineage } from "../../../packages/harness-codex/src/history.ts";
import { CodexRpc, CodexRpcError, missingThread } from "../../../packages/harness-codex/src/rpc.ts";
import { TerretServer } from "../src/server.ts";
import { stopTestServer } from "./terminal-cleanup.ts";

type Cli = "claude" | "codex";
type Scenario = "child" | "hook" | "usage";
const wait = { timeout: 240_000, interval: 150 };
const idle = (v: SessionView) => v.status === "idle" && !v.activeTurnId;
const reply = (items: Item[], id: string) => items.findLast((i): i is Extract<Item, { kind: "assistant_message" }> =>
  i.turnId === id && i.kind === "assistant_message")?.text.trim();

function codexArgs() {
  const settings = process.platform === "win32" ? ['windows.sandbox="unelevated"'] : [];
  if (process.env.OPENAI_API_KEY) settings.push('model_provider="hooks"', 'model_providers.hooks.name="OpenAI"',
    'model_providers.hooks.base_url="https://api.openai.com/v1"', 'model_providers.hooks.wire_api="responses"',
    'model_providers.hooks.env_key="OPENAI_API_KEY"', 'model_providers.hooks.requires_openai_auth=false');
  return settings.flatMap(value => ["-c", value]);
}

class LiveRun {
  // Only the CLIs access their real homes. All fixture files live under the disposable test root.
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), "terret-hooks-live-")));
  readonly cwd = join(this.root, "project");
  readonly dataDir = join(this.root, "data");
  readonly owned = new Set<string>();
  readonly guardFailures: string[] = [];
  readonly report: Record<string, unknown> = {};
  readonly completed = new Map<string, Extract<SessionEvent, { type: "turn.completed" }>>();
  readonly reason = "Hooks and permissions hook denial " + randomUUID();
  readonly costs: (number | undefined)[] = [];
  readonly startedChildren = new Map<string, ReturnType<typeof lineage>>();
  readonly cli: Cli;
  readonly scenario: Scenario;
  adapter!: ClaudeHarness | CodexHarness;
  server?: TerretServer;
  client!: TerretClient;
  sessionId!: string;
  nativeId!: string;
  claude?: Query;
  rpc?: CodexRpc;
  hookSkip?: string;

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

  /** Collect native spawn receipts even if the Terret never projects a child row. */
  observeCodex() {
    const f = this, on = CodexRpc.prototype.onNotification;
    vi.spyOn(CodexRpc.prototype, "onNotification").mockImplementation(function (this: CodexRpc, handler) {
      f.rpc = this;
      return on.call(this, (method, params) => {
        if (method === "thread/started") {
          const { thread } = params as ThreadStartedNotification;
          const source = lineage(thread);
          if (source.parent && f.owned.has(source.parent)) {
            f.owned.add(thread.id);
            f.startedChildren.set(thread.id, source);
          }
        } else if (method === "item/completed") {
          const { threadId, item } = params as ItemCompletedNotification;
          if (f.owned.has(threadId) && item.type === "collabAgentToolCall" && item.tool === "spawnAgent" && item.senderThreadId === threadId)
            for (const id of item.receiverThreadIds) f.owned.add(id);
        }
        handler(method, params);
      });
    });
  }

  async configureHook() {
    const file = "deny-" + randomUUID() + ".cjs";
    // Codex on Windows wraps hooks in a shell that reports any failure as exit 1, so it denies with JSON instead.
    const deny = this.cli === "claude" ? `process.stderr.write(${JSON.stringify(this.reason)}); process.exitCode = 2;`
      : `process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: ${JSON.stringify(this.reason)} } }));`;
    writeFileSync(join(this.cwd, file), `require("fs").writeFileSync(${JSON.stringify(join(this.root, "hook-ran"))}, "1"); ${deny}\n`);
    const command = "node " + file;
    if (this.cli === "claude") {
      mkdirSync(join(this.cwd, ".claude"));
      writeFileSync(join(this.cwd, ".claude/settings.local.json"), JSON.stringify({
        // On Windows the model may pick Claude Code's PowerShell tool for the shell command.
        hooks: { PreToolUse: [{ matcher: "Bash|PowerShell", hooks: [{ type: "command", command }] }] },
      }));
      return [];
    }

    // Inspect the override before opening a thread. Trust only this generated command's hash, in memory.
    const args = ["-c", "features.hooks=true", "-c",
      `hooks.PreToolUse=[{matcher="Bash",hooks=[{type="command",command=${JSON.stringify(command)}}]}]`];
    const probe = async () => {
      const { rpc } = await connect(processConnector(resolveCodex()!, args, undefined, codexArgs()));
      try {
        const { data } = await rpc.request<HooksListResponse>("hooks/list", { cwds: [this.cwd] }, AbortSignal.timeout(15_000));
        const entry = data.find(row => insideFolder(this.cwd, row.cwd));
        if (entry?.errors.length) throw new Error("Hook configuration: " + entry.errors.map(e => e.message).join(", "));
        return entry?.hooks.find(h => h.handlerType === "command" && h.command === command && h.eventName === "preToolUse");
      } finally { await rpc.close(); }
    };
    try {
      let hook = await probe();
      if (!hook) {
        // Some releases discover hooks only from a trusted project layer.
        mkdirSync(join(this.cwd, ".codex"));
        writeFileSync(join(this.cwd, ".codex/hooks.json"), JSON.stringify({
          hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }] },
        }));
        args.splice(2, 2, "-c", `projects={${JSON.stringify(this.cwd)}={trust_level="trusted"}}`);
        hook = await probe();
      }
      if (hook && (hook.trustStatus === "untrusted" || hook.trustStatus === "modified")) {
        args.push("-c", `hooks.state={${JSON.stringify(hook.key)}={trusted_hash=${JSON.stringify(hook.currentHash)}}}`);
        hook = await probe();
      }
      this.report.hookProbe = hook ? { key: hook.key, enabled: hook.enabled, trust: hook.trustStatus, source: hook.sourcePath, args } : { args };
      if (!hook || !hook.enabled || hook.trustStatus === "untrusted" || hook.trustStatus === "modified")
        this.hookSkip = hook ? `Session-scoped hook enabled=${hook.enabled}, trust=${hook.trustStatus}` : "Neither scoped hook appeared in hooks/list";
    } catch (err) {
      if (!(err instanceof CodexRpcError && (err.code === -32601 || /unknown (method|variant).*hooks\/list/i.test(err.message)))) throw err;
      this.hookSkip = err.message;
    }
    return this.hookSkip ? [] : args;
  }

  async setup() {
    const executable = this.cli === "claude" ? resolveClaude() : resolveCodex()?.file;
    if (!executable) throw new Error(`Missing installed ${this.cli} executable`);
    mkdirSync(this.cwd);
    writeFileSync(join(this.cwd, "seed.txt"), "seed\n");
    await git(this.cwd, ["init", "-qb", "main"]);
    await git(this.cwd, ["add", "--", "seed.txt"]);
    await git(this.cwd, ["-c", "user.name=Hooks and permissions", "-c", "user.email=hooks@example.invalid", "commit", "--no-gpg-sign", "-qm", "Seed"]);
    const ctx = { log() {} };
    const h = this.cli === "claude" ? new ClaudeHarness(ctx, { executable, query: ({ prompt, options }) => {
      const q = query({ prompt, options: { ...options, settingSources: ["local"], strictMcpConfig: true,
        ...(this.scenario === "child" && { allowedTools: ["Task", "Agent"] }),
        canUseTool: async (...params) => {
          const result = await options.canUseTool!(...params);
          if (result?.behavior === "allow" && result.updatedPermissions?.some(p => p.destination !== "localSettings")) {
            this.guardFailures.push("Refusing a permission update outside project-local settings");
            return { behavior: "deny", message: "Unexpected permission scope" };
          }
          return result;
        },
      } });
      if (this.scenario === "usage") {
        const iterator = q[Symbol.asyncIterator](), costs = this.costs;
        vi.spyOn(q, Symbol.asyncIterator).mockImplementation(async function* () {
          for await (const msg of { [Symbol.asyncIterator]: () => iterator }) {
            if (msg.type === "result") costs.push(msg.total_cost_usd);
            yield msg;
          }
        });
      }
      // Effort and model probes share this factory and don't persist a session; the spies need the session's query.
      if (options.persistSession !== false) this.claude = q;
      return q;
    } }) : new CodexHarness(ctx, { executable, extraArgs: codexArgs() });
    this.adapter = h;
    let sessionArgs: string[] = [];
    const configFor = (config: SessionConfig) => {
      expect(insideFolder(this.root, config.cwd)).toBe(true);
      return { ...config, extraArgs: [...(config.extraArgs ?? []), ...sessionArgs] };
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
      client: { kind: "test", name: "Hooks and permissions live" }, requestTimeoutMs: wait.timeout });
    await this.client.connect();
    await this.client.request("settings.set", { integrations: { enabled: false } });
    const project = await this.client.request("project.add", { path: this.cwd });
    const probe = await this.client.request("harness.probe", { harness: this.cli });
    this.report.version = probe.version;
    expect(probe.version, probe.error ?? "Missing CLI version").toBeTruthy();
    const { models } = await this.client.request("harness.catalog", { harness: this.cli, cwd: this.cwd });
    const low = models.filter(m => m.efforts.some(e => e.id === "low"));
    const model = this.cli === "claude" ? models.find(m => m.id === "haiku") ?? models.find(m => /haiku/i.test(m.id + m.label))
      : ["-nano", "-luna", "-mini"].map(s => low.find(m => m.id.includes(s))).find(Boolean) ?? low[0];
    if (!model) throw new Error(`No suitable ${this.cli} model`);
    const draft = { model: model.id, effort: "low", mode: this.cli === "claude" ? "default" as const : "ask" as const };
    this.report.draft = draft;
    if (this.scenario === "hook") sessionArgs = await this.configureHook();
    if (this.hookSkip) return;
    if (this.cli === "codex" && this.scenario === "child") this.observeCodex();
    this.sessionId = (await this.client.request("session.create", { projectId: project.id, harness: this.cli, workspace: "local", draft })).id;
    this.client.on("session.event", ({ sessionId, event }) => {
      if (sessionId === this.sessionId && event.type === "turn.completed") this.completed.set(event.turnId, event);
    });
    await this.until("session ready", idle);
  }

  get ref() { return { sessionId: this.sessionId }; }
  async view() {
    const { summary, view, seq, childrenWithItems } = await this.client.request("session.subscribe", this.ref);
    if (this.scenario === "child") for (const child of view.children.filter(c => childrenWithItems.includes(c.id))) {
      child.items = (await readHistoryPage(this.client, { ...this.ref, snapshotSeq: seq, target: { kind: "child", childId: child.id } })).items;
    }
    if (view.status === "closed" || view.status === "error") throw new Error(view.statusMessage ?? view.status);
    if (summary.nativeId || view.status !== "starting") this.nativeId = this.guard(summary.nativeId!);
    const error = view.items.find(i => i.kind === "error");
    if (error) throw new Error(error.message);
    if (view.requests.length) throw new Error("Unexpected approval: " + view.requests[0]!.kind);
    return view;
  }
  until<T>(message: string, check: (view: SessionView) => T) {
    return vi.waitUntil(async () => check(await this.view()), { ...wait, message });
  }
  async send(text: string) {
    this.guard(this.nativeId);
    const { turnId } = await this.client.request("session.send", { ...this.ref, input: [{ type: "text", text }] });
    if (!turnId) throw new Error("Expected a new turn");
    return turnId;
  }
  async finish(id: string) {
    const view = await this.until("Waiting for " + id, v => this.completed.has(id) && idle(v) && v);
    expect(this.completed.get(id)).toMatchObject({ outcome: "completed" });
    return view;
  }
}

async function child(f: LiveRun) {
  const spawn = f.cli === "claude" ? "Invoke the Task (Agent) tool once, with a foreground general-purpose Haiku subagent."
    : "Use the native spawn_agent tool once, with the default agent role and the same model and low reasoning effort as yourself.";
  const unavailable = "SPAWN-UNAVAILABLE: ";
  const id = await f.send(spawn + " Give the child exactly this assignment: First send a short progress message saying CHILD-STARTED. " +
    "Then count from 1 to 600, spelling each integer in English on its own line. Do not summarize, skip numbers, use tools or spawn children. " +
    "Parent: wait for this child in this turn. Do not do its work, stop it, or start a replacement. " +
    "Once it is stopped, reply with only PARENT-OK." + (f.cli === "codex" ?
      ` If the native spawn tool is unavailable or rejects spawning for your account/model, reply only with '${unavailable}' followed by the exact reason.` : ""));
  const found = await f.until("Waiting for child history and a live Stop", v => {
    const row = v.children?.find(c => c.parentId === f.nativeId && c.rootTurnId === id &&
      c.kind === (f.cli === "claude" ? "task" : "thread") && c.status === "in_progress" && c.stopId &&
      c.items.some(i => i.kind === "assistant_message" && i.text.trim() ||
        i.kind === "reasoning" && (i.text.trim() || i.rawContent?.some(s => s.trim()))) &&
      (f.cli !== "claude" || c.progress?.trim()));
    const claudeRow = f.cli === "claude" && v.children?.find(c => c.parentId === f.nativeId && c.rootTurnId === id &&
      c.kind === "task" && c.status === "in_progress" && c.stopId && c.progress?.trim());
    if (!row && claudeRow && v.activeTurnId === id) return claudeRow;
    if (row && v.activeTurnId === id && v.items.some(i => i.kind === "tool" && i.tool === "subagent" && i.id === row.parentItemId)) return row;
    if (f.completed.has(id)) {
      const answer = reply(v.items, id);
      if (f.cli === "codex" && f.owned.size === 1 && !v.children?.some(c => c.kind === "thread") &&
          answer?.startsWith(unavailable) &&
          /unavailable|not available|unsupported|not supported|not (?:enabled|exposed|provided)|disabled|no .*tool|does not (?:have|support)|not allowed/i
            .test(answer.slice(unavailable.length))) return answer;
      f.report.children = v.children?.map(c => ({ id: c.id, kind: c.kind, status: c.status, parentId: c.parentId, rootTurnId: c.rootTurnId,
        stopId: c.stopId, progress: c.progress, items: c.items.map(i => i.kind) }));
      f.report.turnItems = v.items.filter(i => i.turnId === id).map(i => i.kind + (i.kind === "tool" ? ":" + i.tool : ""));
      throw new Error("Parent finished before a stoppable child showed history: " + answer);
    }
    return false;
  });
  if (typeof found === "string") {
    await f.finish(id);
    f.report.child = { unavailable: found };
    return;
  }
  const stopId = found.stopId!;
  if (f.cli === "codex") {
    // Read the child natively on a separate connection: the shared one may predate the notification spy.
    const started = f.startedChildren.get(found.id);
    let metadata = started;
    const { rpc: reader } = await connect(processConnector(resolveCodex()!, [], undefined, codexArgs()));
    try {
      const { thread } = await reader.request<ThreadReadResponse>("thread/read", { threadId: found.id, includeTurns: false });
      expect(thread.id).toBe(found.id);
      metadata = lineage(thread);
      if (metadata.parent && f.owned.has(metadata.parent)) f.owned.add(found.id);
    } catch (err) {
      if (!started || !missingThread(err, "thread/read", found.id)) throw err;
    } finally { await reader.close(); }
    f.guard(found.id);
    const agentRole = metadata?.agentRole ?? started?.agentRole, agentNickname = metadata?.agentNickname ?? started?.agentNickname;
    await f.until("Waiting for native child metadata", v => v.children?.some(c => c.id === found.id &&
      (!agentRole || c.agentRole === agentRole) && (!agentNickname || c.agentNickname === agentNickname)));
    f.report.metadata = { agentRole: agentRole ?? null, agentNickname: agentNickname ?? null };
  } else {
    expect(stopId).toBe(found.taskId);
  }
  f.report.child = { id: found.id, turnId: id, stopId, progress: found.progress, historyItems: found.items.length };
  const before = await f.view();
  expect(before.activeTurnId).toBe(id);
  expect(reply(before.items, id)).not.toBe("PARENT-OK");
  // Guard the actual native target as well as the Terret row selected above.
  const request = CodexRpc.prototype.request;
  const interrupt = f.cli === "codex" && vi.spyOn(CodexRpc.prototype, "request").mockImplementation(function (this: CodexRpc, method, params, signal) {
    if (method === "turn/interrupt") {
      const target = params as { threadId: string; turnId: string };
      f.guard(target.threadId);
      expect(target).toMatchObject({ threadId: found.id, turnId: stopId });
    }
    return request.call(this, method, params, signal);
  });
  const stopTask = f.claude && vi.spyOn(f.claude, "stopTask");
  await f.client.request("session.stopChild", { ...f.ref, childId: found.id, stopId });
  if (stopTask) expect(stopTask).toHaveBeenCalledExactlyOnceWith(stopId);
  if (interrupt) expect(interrupt.mock.calls.filter(([method]) => method === "turn/interrupt"))
    .toEqual([["turn/interrupt", { threadId: found.id, turnId: stopId }]]);
  if (interrupt) interrupt.mockRestore();
  await f.until("Waiting for the child to stop", v => v.children?.some(c => c.id === found.id && c.status === "interrupted" && !c.stopId));
  if (f.cli === "codex") {
    // Codex's parent may keep waiting on a stopped child; it must stay running, and the person can stop it.
    const done = await vi.waitUntil(async () => f.completed.has(id) && idle(await f.view()), { timeout: 90_000, interval: 500 }).catch(() => false);
    f.report.parentAfterChildStop = done ? "finished" : "still running after 90s";
    if (!done) {
      expect((await f.view()).activeTurnId).toBe(id);
      await f.client.request("session.interrupt", f.ref);
      await f.until("Waiting for the parent to stop", v => f.completed.has(id) && idle(v));
      return;
    }
  }
  const end = await f.finish(id);
  expect(reply(end.items, id)).toBe("PARENT-OK");
}

async function hook(f: LiveRun) {
  if (f.hookSkip) { f.report.hook = { skipped: f.hookSkip }; return; }
  const id = await f.send("Run this exact command once with the shell tool:\necho Hooks and permissions-ALLOWED\nDo not read files, use other tools, " +
    "or retry. If denied, reply with only DENIED. If the command succeeds, reply with only ALLOWED.");
  const end = await f.finish(id);
  // Codex reports the reason in a notice. Claude Code returns it as the denied tool's output, and Terret keeps hook output out of its notice.
  const notice = end.items.find(i => i.kind === "notice" && i.turnId === id && (f.cli === "codex" ? i.text.includes(f.reason) : i.id.startsWith("hook-")));
  const denied = end.items.find(i => i.kind === "tool" && i.turnId === id && String(i.output ?? "").includes(f.reason));
  if (!notice || f.cli === "claude" && !denied) {
    f.report.turnItems = end.items.filter(i => i.turnId === id).map(i => i.kind + (i.kind === "tool" ? ":" + i.name : ""));
    f.report.hookRan = existsSync(join(f.root, "hook-ran"));
  }
  expect(notice).toMatchObject({ kind: "notice", status: "completed" });
  if (f.cli === "claude") expect(denied).toMatchObject({ kind: "tool", status: "failed" });
  expect(reply(end.items, id)).toBe("DENIED");
  f.report.hook = { turnId: id, notice };
}

async function usage(f: LiveRun) {
  const first = await f.send("Answer with only the word ONE and nothing else. Use no tools.");
  expect(reply((await f.finish(first)).items, first)).toBe("ONE");
  const native = f.claude && vi.spyOn(f.claude, "getContextUsage");
  const { cached, reading } = await f.client.request("usage.context", f.ref);
  expect(reading?.used).toBeGreaterThan(0);
  expect(reading?.window).toBeGreaterThanOrEqual(reading!.used!);
  expect(reading?.recordedAt).toBeGreaterThan(0);
  if (native) {
    expect(cached).toBe(false);
    expect(native).toHaveBeenCalledExactlyOnceWith({ detail: "full" });
    const raw: Awaited<ReturnType<Query["getContextUsage"]>> = await native.mock.results[0]!.value;
    const categories = reading!.categories!;
    expect(categories).toEqual(raw.categories.map(c => ({ name: c.name, tokens: c.tokens, deferred: c.kind === "deferred" || !!c.isDeferred })));
    // Free space, compaction reserves and deferred schemas are displayed but don't occupy used context.
    const used = categories.reduce((sum, row, i) => sum + (raw.categories[i]!.kind === "used" ? row.tokens : 0), 0);
    expect(used).toBe(reading!.used);
  } else expect(reading?.categories).toBeUndefined();

  // Long enough that the context read lands while the turn is still running.
  const second = await f.send("Use no tools. Write the integers from 1 to 150, each on its own line, then a last line with only the word TWO.");
  await f.until("Waiting for the second turn to run", v => {
    if (f.completed.has(second)) throw new Error("The second turn finished before a busy read");
    return v.activeTurnId === second;
  });
  const running = await f.client.request("usage.context", f.ref);
  expect(running).toEqual({ cached: true, reading });
  expect((await f.view()).activeTurnId).toBe(second);
  if (native) expect(native).toHaveBeenCalledTimes(1);
  expect(reply((await f.finish(second)).items, second)?.split(/\r?\n/).at(-1)?.trim()).toBe("TWO");
  const rows = await f.client.request("usage.turns", f.ref);
  f.report.usage = rows;
  f.report.context = { idle: reading, running };
  expect(rows.map(r => r.turnId)).toEqual([second, first]);
  // Claude Code also reports results outside turns: a zero-cost one at startup and a repeat of the running total.
  const totals = f.cli === "claude" ? [...new Set(f.costs)].filter((cost): cost is number => !!cost) : f.costs;
  if (f.cli === "claude") expect(totals).toHaveLength(2);
  for (const [i, row] of rows.toReversed().entries()) {
    expect(row.inputTokens).toBeGreaterThan(0);
    expect(row.outputTokens).toBeGreaterThan(0);
    const cost = totals[i], prior = i === 0 ? 0 : totals[i - 1];
    if (cost !== undefined && prior !== undefined) expect(row.costUsd).toBeCloseTo(cost - prior, 8);
    else expect(row.costUsd ?? null).toBeNull();
  }
  if (f.cli === "codex") {
    const before = Date.now();
    const limits = await f.client.request("usage.limits", { harness: "codex" });
    f.report.limits = limits;
    expect(limits?.readAt).toBeGreaterThanOrEqual(before);
    expect(limits?.readAt).toBeLessThanOrEqual(Date.now());
    expect(limits?.windows.length).toBeGreaterThan(0);
    for (const window of limits!.windows) expect(Number.isFinite(window.usedPercent)).toBe(true);
  }
}

async function fixture(cli: Cli, scenario: Scenario) {
  const f = new LiveRun(cli, scenario), start = performance.now();
  try {
    await f.setup();
    await { child, hook, usage }[scenario](f);
  } catch (err) {
    f.report.error = String(err);
    throw err;
  } finally {
    const errors: unknown[] = [];
    try { f.client?.close(); } catch (err) { errors.push(err); }
    try { if (f.server) await stopTestServer(f.server, f.dataDir); } catch (err) { errors.push(err); }
    // A Codex child has its own thread. Claude deletes nested task history with its parent.
    for (const id of [...f.owned].reverse()) {
      try { await f.adapter.history.delete({ harness: cli, nativeId: f.guard(id), cwd: f.cwd }); }
      catch (err) { errors.push(err); }
    }
    try { await f.adapter?.dispose(); } catch (err) { errors.push(err); }
    try { rmSync(f.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
    catch (err) { errors.push(err); }
    vi.restoreAllMocks();
    errors.push(...f.guardFailures);
    console.info(JSON.stringify({ cli, scenario, ...f.report, owned: [...f.owned], cleanupErrors: errors.map(String),
      wallSeconds: Math.round((performance.now() - start) / 1000) }, null, 1));
    if (errors.length) throw new AggregateError(errors, "Hooks and permissions cleanup or ownership check failed");
  }
}

describe.skipIf(process.env.TERRET_LIVE !== "1")("Hooks and permissions live", () => {
  for (const cli of ["claude", "codex"] as const) {
    it(`${cli} shows child history and stops the child while its parent finishes`, () => fixture(cli, "child"), 1_800_000);
    it(`${cli} shows the scoped hook's denial reason`, () => fixture(cli, "hook"), 1_800_000);
    it(`${cli} reports usage for two turns and keeps the last context reading while busy`, () => fixture(cli, "usage"), 1_800_000);
  }
});
