import { folderKey, insideFolder } from "@terret/platform";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { deleteSession, getSessionInfo, query } from "@anthropic-ai/claude-agent-sdk";
import { TerretClient } from "@terret/client-sdk";
import { git } from "../../../packages/git/src/git.ts";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { resolveClaude } from "../../../packages/harness-claude/src/resolve.ts";
import { CodexHarness } from "../../../packages/harness-codex/src/harness.ts";
import { resolveCodex } from "../../../packages/harness-codex/src/resolve.ts";
import { CHATS_PROJECT_ID, type SessionSummary, type SessionView, type UserInput } from "@terret/protocol";
import { describe, expect, it, vi } from "vitest";
import { CLAUDE_ERROR_RESULT, CLAUDE_RESUME_ERROR_SUBTYPE, CLAUDE_RESUME_NOT_FOUND, claudeProjectsDir, indexClaudeTranscripts } from "../../../packages/harness-claude/src/native-info.ts";
import { processConnector } from "../../../packages/harness-codex/src/connection.ts";
import type { InitializeResponse, ThreadReadResponse, ThreadResumeResponse, ThreadStartResponse,
  TurnCompletedNotification, TurnStartResponse } from "../../../packages/harness-codex/src/generated/protocol.ts";
import { CodexRpc, CodexRpcError, MISSING_THREAD, missingThread } from "../../../packages/harness-codex/src/rpc.ts";
import { claudeProjectName } from "../../../packages/harness-claude/src/transcripts.ts";
import { TerretServer } from "../src/server.ts";

const clis = ["claude", "codex"] as const;
type Cli = typeof clis[number];
const turnTimeout = 240_000;
const timeout = 1_800_000;
const input = (text: string): UserInput => [{ type: "text", text }];
// Haiku once echoed "Reply exactly ONE" back verbatim; name the word as the whole answer.
const prompt = (word: string) => `Answer with only the word ${word} and nothing else.`;
const transcriptDir = (cwd: string) => join(claudeProjectsDir(), claudeProjectName(cwd));

function messages(view: SessionView) {
  return view.items.flatMap(item => {
    if (item.kind === "assistant_message") return [item.text.trim()];
    if (item.kind === "user_message") return [item.input.flatMap(p => p.type === "text" ? [p.text] : []).join("")];
    return [];
  });
}

async function cheapDraft(client: TerretClient, harness: Cli, cwd: string) {
  const { models } = await client.request("harness.catalog", { harness, cwd });
  const model = harness === "claude"
    ? models.find(m => m.id === "haiku") ?? models.find(m => /haiku/i.test(m.id + " " + m.label))
    : models.find(m => /-nano\b/.test(m.id)) ?? models.find(m => /-luna\b/.test(m.id)) ?? models.find(m => /-mini\b/.test(m.id));
  if (!model) throw new Error(`No cheap ${harness} model in the installed catalog`);
  return { model: model.id, effort: "low", mode: "ask" as const };
}

/** A different originator makes this an external thread when Terret reads the CLI list. */
async function withCodex<T>(run: (rpc: CodexRpc, home: string) => Promise<T>) {
  const launch = resolveCodex();
  if (!launch) throw new Error("Codex CLI missing");
  const rpc = new CodexRpc(processConnector(launch)());
  try {
    const { codexHome } = await rpc.request<InitializeResponse>("initialize", {
      clientInfo: { name: "codex_cli_rs", title: "Native history live", version: "1" }, capabilities: { experimentalApi: true },
    }, AbortSignal.timeout(30_000));
    rpc.notify("initialized");
    return await run(rpc, codexHome);
  } finally { await rpc.close(); }
}

function claudeQuery(cwd: string, model: string, word: string, id: { sessionId: string } | { resume: string }, stderr?: (s: string) => void) {
  const executable = resolveClaude();
  if (!executable) throw new Error("Missing installed Claude Code executable");
  return query({ prompt: prompt(word), options: {
    cwd, model, ...id, effort: "low", tools: [], maxTurns: 1, settingSources: [], stderr,
    pathToClaudeCodeExecutable: executable,
    // The sidebar requests interactive history. The SDK otherwise labels this external fixture sdk-ts.
    env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: "cli" },
    abortController: timedController(),
  } });
}

function timedController() {
  const controller = new AbortController();
  AbortSignal.timeout(turnTimeout).addEventListener("abort", () => controller.abort(), { once: true });
  return controller;
}

class LiveRun {
  readonly root = realpathSync(mkdtempSync(join(homedir(), "terret-history-live-")));
  readonly cwd = join(this.root, "project");
  dataDir = join(this.root, "data");
  readonly owned = { claude: new Set<string>(), codex: new Set<string>() };
  readonly report: Record<string, unknown> = {};
  readonly guardFailures: string[] = [];
  server!: TerretServer;
  client!: TerretClient;
  adapters!: { claude: ClaudeHarness; codex: CodexHarness };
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
    this.adapters = { claude: new ClaudeHarness(ctx), codex: new CodexHarness(ctx) };
    for (const cli of clis) {
      const h = this.adapters[cli];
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
        // Codex starts a fresh thread when the owned, never-saved thread cannot be resumed.
        if (cli === "codex" && config.mayStartFresh) this.owned.codex.add(session.handle().nativeId);
        else this.guard(cli, session.handle().nativeId);
        return session;
      };
      h.history.rename = (handle, title) => { this.guard(cli, handle.nativeId); return rename(handle, title); };
      h.history.archive = (handle, archived) => { this.guard(cli, handle.nativeId); return archive(handle, archived); };
      h.history.delete = handle => { this.guard(cli, handle.nativeId); return remove(handle); };
    }
    this.server = new TerretServer({ dataDir: this.dataDir, harnesses: Object.values(this.adapters) });
    await this.server.start();
    this.client = new TerretClient({ url: `ws://127.0.0.1:${this.server.port}`, token: this.server.token,
      client: { kind: "test", name: "Native history live" }, requestTimeoutMs: turnTimeout });
    await this.client.connect();
  }

  async stop() {
    this.client?.close();
    await this.server?.stop();
  }

  async enable() {
    await this.client.request("settings.set", { integrations: { syncConversations: true } });
    await this.pass();
  }

  async pass() {
    await this.client.request("nativeSessions.sync", {});
    // The RPC schedules work. Join the real engine before checking absence or starting another pass.
    await this.server.sessions.history.run();
  }

  read(id: string) { return this.client.request("session.subscribe", { sessionId: id }); }
  list() { return this.client.request("session.list", { includeArchived: true }); }

  async removeSession(cli: Cli, sessionId: string, deleteNative = false) {
    const { summary } = await this.read(sessionId);
    expect(summary.harness).toBe(cli);
    this.guard(cli, summary.nativeId!);
    await this.client.request("session.delete", { sessionId, ...(deleteNative && { deleteNative }) });
  }

  async create(cli: Cli, draft: Awaited<ReturnType<typeof cheapDraft>>, kind: "local" | "chat" | "worktree" = "local") {
    const row = await this.client.request("session.create", { harness: cli, draft,
      projectId: kind === "chat" ? null : this.projectId, workspace: kind === "worktree" ? kind : "local" });
    return vi.waitUntil(async () => {
      const { summary, view } = await this.read(row.id);
      if (view.status === "error") throw new Error(view.statusMessage ?? "Session failed to start");
      return summary.nativeId && view.status === "idle" && { ...summary, nativeId: this.guard(cli, summary.nativeId) };
    }, { timeout: turnTimeout, interval: 250 });
  }

  async turn(id: string, word: string, request = prompt(word)) {
    const { turnId } = await this.client.request("session.send", { sessionId: id, input: input(request) });
    expect(turnId).toBeTruthy();
    return vi.waitUntil(async () => {
      const { view } = await this.read(id);
      const error = view.items.find(i => i.kind === "error" && i.turnId === turnId);
      if (error?.kind === "error") throw new Error(error.message);
      if (view.status === "error" || view.status === "closed") throw new Error(view.statusMessage ?? view.status);
      if (view.status !== "idle" || view.activeTurnId || !view.items.some(i => i.kind === "assistant_message" && i.turnId === turnId)) return false;
      expect(messages(view).slice(-2)).toEqual([request, word]);
      return view;
    }, { timeout: turnTimeout, interval: 250, message: `Waiting for ${word}` });
  }

  /**
   * Claude leaves SDK sessions (entrypoint sdk-*) out of its /resume list, and so does the sync, by design.
   * A test can't drive the interactive terminal, so it marks only its own transcript as a terminal one.
   */
  markInteractive(id: string) {
    this.guard("claude", id);
    for (const folder of readdirSync(claudeProjectsDir())) {
      const file = join(claudeProjectsDir(), folder, id + ".jsonl");
      if (!existsSync(file)) continue;
      writeFileSync(file, readFileSync(file, "utf8").replace(/"entrypoint":"sdk-[a-z]+"/g, '"entrypoint":"cli"'));
      return;
    }
    throw new Error("No transcript found for " + id);
  }

  async external(cli: Cli, model: string, word: string, resume?: string) {
    if (resume) this.guard(cli, resume);
    if (cli === "claude") {
      const id = resume ?? randomUUID();
      if (!resume) {
        if (existsSync(claudeProjectsDir())) expect((await indexClaudeTranscripts(AbortSignal.timeout(30_000)))(id)).toBe(false);
        this.owned.claude.add(id);
      }
      const q = claudeQuery(this.cwd, model, word, resume ? { resume } : { sessionId: id });
      let reply: string | undefined;
      try {
        for await (const m of q) {
          if (m.type !== "result") continue;
          expect(m.session_id).toBe(id);
          if (m.subtype !== "success") throw new Error(`Claude ${m.subtype}: ${m.errors.join("\n")}`);
          reply = m.result.trim();
        }
      } finally { q.close(); }
      expect(reply).toBe(word);
      this.markInteractive(id);
      return id;
    }
    return withCodex(async rpc => {
      const signal = AbortSignal.timeout(turnTimeout);
      const options = { cwd: this.cwd, model, sandbox: "read-only", approvalPolicy: "never" };
      const { thread } = resume
        ? await rpc.request<ThreadResumeResponse>("thread/resume", { threadId: resume, ...options }, signal)
        : await rpc.request<ThreadStartResponse>("thread/start", options, signal);
      if (resume) expect(thread.id).toBe(resume);
      else this.owned.codex.add(thread.id);
      const completed = new Map<string, TurnCompletedNotification["turn"]>();
      rpc.onNotification((method, params) => {
        const e = params as TurnCompletedNotification;
        if (method === "turn/completed" && e.threadId === thread.id) completed.set(e.turn.id, e.turn);
      });
      const { turn } = await rpc.request<TurnStartResponse>("turn/start", {
        threadId: thread.id, model, effort: "low", input: [{ type: "text", text: prompt(word), text_elements: [] }],
      }, signal);
      const end = await vi.waitUntil(() => completed.get(turn.id), { timeout: turnTimeout });
      expect(end.status, end.error?.message).toBe("completed");
      const saved = await rpc.request<ThreadReadResponse>("thread/read", { threadId: thread.id, includeTurns: true }, signal);
      const answers = saved.thread.turns.find(t => t.id === turn.id)?.items.filter(i => i.type === "agentMessage");
      expect(answers?.at(-1)?.text.trim()).toBe(word);
      return thread.id;
    });
  }

  async removeNative(cli: Cli, id: string, cleanup = false) {
    this.guard(cli, id);
    if (cli === "claude") {
      // Omitting dir finds this id even if relocation failed halfway through.
      try { await deleteSession(id); }
      catch (err) {
        if (!cleanup || !(err instanceof Error) || err.message !== `Session ${id} not found in any project directory`) throw err;
      }
    } else {
      await withCodex(async rpc => {
        if (cleanup) {
          try { await rpc.request("thread/read", { threadId: id }, AbortSignal.timeout(30_000)); }
          catch (err) { if (missingThread(err, "thread/read", id)) return; throw err; }
        }
        await rpc.request("thread/delete", { threadId: id }, AbortSignal.timeout(30_000));
      });
    }
  }
}

async function fixture(scenario: string, run: (f: LiveRun) => Promise<void>) {
  const f = new LiveRun(), start = performance.now();
  f.report.scenario = scenario;
  try {
    mkdirSync(f.cwd);
    writeFileSync(join(f.cwd, "seed.txt"), "seed\n");
    await git(f.cwd, ["init", "-qb", "main"]);
    await git(f.cwd, ["add", "--", "seed.txt"]);
    await git(f.cwd, ["-c", "user.name=Native history", "-c", "user.email=history@example.invalid", "commit", "--no-gpg-sign", "-qm", "Seed"]);
    await f.start();
    f.projectId = (await f.client.request("project.add", { path: f.cwd })).id;
    await run(f);
  } catch (err) {
    f.report.error = String(err);
    throw err;
  } finally {
    const errors: unknown[] = [];
    try { await f.stop(); } catch (err) { errors.push(err); }
    for (const cli of clis) {
      for (const id of f.owned[cli]) {
        try { await f.removeNative(cli, id, true); } catch (err) { errors.push(err); }
      }
    }
    try { rmSync(f.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
    catch (err) { errors.push(err); }
    errors.push(...f.guardFailures);
    console.info(JSON.stringify({ ...f.report, owned: { claude: [...f.owned.claude], codex: [...f.owned.codex] },
      cleanupErrors: errors.map(String), wallSeconds: Math.round((performance.now() - start) / 1000) }, null, 1));
    if (errors.length) throw new AggregateError(errors, `Native history cleanup or ownership check failed: ${errors.join(", ")}`);
  }
}

async function nativeInfo(cli: Cli, id: string) {
  if (cli === "claude") {
    const info = await getSessionInfo(id);
    if (!info) {
      expect((await indexClaudeTranscripts(AbortSignal.timeout(30_000)))(id)).toBe(false);
      return null;
    }
    expect(info.sessionId).toBe(id);
    return { title: info.customTitle ?? null, archived: !!info.archived };
  }
  return withCodex(async (rpc, home) => {
    let read: ThreadReadResponse;
    try { read = await rpc.request("thread/read", { threadId: id }, AbortSignal.timeout(30_000)); }
    catch (err) { if (missingThread(err, "thread/read", id)) return null; throw err; }
    expect(read.thread.id).toBe(id);
    // thread/read exposes the rollout path, not an archived boolean.
    const path = read.thread.path;
    if (!path) throw new Error(`Codex did not return the rollout path for ${id}`);
    const archived = insideFolder(join(home, "archived_sessions"), path);
    expect(archived || insideFolder(join(home, "sessions"), path)).toBe(true);
    return { title: read.thread.name, archived };
  });
}

async function pinMissingErrors(f: LiveRun, cli: Cli, id: string, model: string) {
  f.guard(cli, id);
  if (cli === "claude") {
    let stderr = "", message: string | undefined, subtype: string | undefined;
    const q = claudeQuery(f.cwd, model, "OK", { resume: id }, s => { stderr += s; });
    try { for await (const m of q) if (m.type === "result") subtype = m.subtype; }
    catch (err) { message = err instanceof Error ? err.message : String(err); }
    finally { q.close(); }
    const diagnostic = stderr.trim().split(/\r?\n/).find(line => line.includes(CLAUDE_RESUME_NOT_FOUND));
    f.report.missing = { id, message, subtype, diagnostic };
    expect(subtype).toBe(CLAUDE_RESUME_ERROR_SUBTYPE);
    expect(message).toBe(CLAUDE_ERROR_RESULT + CLAUDE_RESUME_NOT_FOUND + id);
    expect(diagnostic?.trimEnd().endsWith(CLAUDE_RESUME_NOT_FOUND + id)).toBe(true);
  } else {
    const errors: object[] = [];
    f.report.missing = errors;
    await withCodex(async rpc => {
      for (const method of ["thread/read", "thread/resume"] as const) {
        const threadId = method === "thread/read" ? randomUUID() : id;
        const error = await rpc.request(method, { threadId }, AbortSignal.timeout(30_000)).then(() => null, (err: unknown) => err);
        if (!(error instanceof CodexRpcError)) throw new Error(`Expected ${method} RPC error, got ${error}`);
        errors.push({ threadId, method, code: error.code, message: error.message });
        expect(error.code).toBe(-32600);
        expect(error.message).toBe(`${method}: ${MISSING_THREAD[method]} ${threadId}`);
      }
    });
  }
}

async function terretHistory(f: LiveRun, cli: Cli) {
  const draft = await cheapDraft(f.client, cli, f.cwd);
  f.report.draft = draft;
  const empty = await f.create(cli, draft);
  const ref = { sessionId: empty.id };
  await f.enable();
  async function checkPasses() {
    for (let i = 0; i < 3; i++) {
      await f.pass();
      expect((await f.read(empty.id)).summary.nativeGone).toBeUndefined();
    }
  }
  await checkPasses();
  expect(messages((await f.read(empty.id)).view)).toEqual([]);
  await f.stop(); // Unsubscribe only detaches the client. Stopping releases the CLI writer.
  await pinMissingErrors(f, cli, empty.nativeId, draft.model);
  await f.start();
  await f.turn(empty.id, "ONE");
  const id = (await f.read(empty.id)).summary.nativeId!;
  f.guard(cli, id);
  if (cli === "claude") expect(id).toBe(empty.nativeId);
  else expect(id).not.toBe(empty.nativeId);
  await checkPasses();

  await f.stop();
  await f.external(cli, draft.model, "TWO", id);
  await f.start();
  await f.read(empty.id);
  // Observe the transcript at the real resume boundary, before the CLI can supply any new events.
  const adapter = f.adapters[cli], resume = adapter.resumeSession.bind(adapter);
  let caughtUp: string[] | undefined;
  adapter.resumeSession = async (handle, config) => {
    caughtUp = messages((await f.read(empty.id)).view);
    return resume(handle, config);
  };
  await f.client.request("session.mcpStatus", ref); // Wakes a dormant session without sending a prompt.
  adapter.resumeSession = resume;
  const expected = [prompt("ONE"), "ONE", prompt("TWO"), "TWO"];
  f.report.beforeResume = caughtUp;
  expect(caughtUp).toEqual(expected);
  expect(messages((await f.read(empty.id)).view)).toEqual(expected);

  const title = "Native history chosen title";
  await f.client.request("session.rename", { ...ref, title });
  expect(await nativeInfo(cli, id)).toEqual({ title, archived: false });
  for (const archived of [true, false]) {
    await f.client.request("session.archive", { ...ref, archived });
    expect(await nativeInfo(cli, id)).toEqual({ title, archived });
  }
  await f.removeNative(cli, id);
  await f.pass();
  const pruned = await f.read(empty.id); // Unlisted Terret ids are verified when opened.
  expect(pruned.summary.nativeGone).toBe(true);
  expect(messages(pruned.view)).toEqual(expected);
  await expect(f.client.request("session.send", { ...ref, input: input(prompt("THREE")) }))
    .rejects.toThrow(`No longer in ${cli === "claude" ? "Claude Code" : "Codex"}`);
  await f.removeSession(cli, empty.id);
  expect((await f.list()).some(s => s.id === empty.id)).toBe(false);
}

async function discoveryAndDeletion(f: LiveRun, cli: Cli) {
  const draft = await cheapDraft(f.client, cli, f.cwd);
  f.report.draft = draft;
  const unopened = await f.external(cli, draft.model, "RED");
  const keep = await f.external(cli, draft.model, "BLUE");
  const folder = await f.external(cli, draft.model, "GREEN");
  const synced = (includeRemoved = false) => f.server.sessions.repos.native.list(f.projectId, includeRemoved);
  const open = (id: string) => f.client.request("nativeSessions.open", { harness: cli, nativeId: f.guard(cli, id) });
  await f.enable();
  const listed = await synced();
  for (const id of [unopened, keep, folder]) {
    const row = listed.find(r => r.nativeId === id);
    expect(row).toMatchObject({ harness: cli, projectId: f.projectId, sessionId: null, removedAt: null });
    expect(folderKey(row!.cwd)).toBe(folderKey(f.cwd));
  }
  await f.removeNative(cli, unopened);
  await f.pass();
  expect((await synced(true)).some(r => r.nativeId === unopened)).toBe(false);
  expect((await f.list()).some(r => r.nativeId === unopened)).toBe(false);

  const local = await open(keep);
  await f.removeSession(cli, local.id); // Exercise the RPC default.
  await f.pass();
  expect(await nativeInfo(cli, keep)).not.toBeNull();
  expect((await f.list()).some(s => s.id === local.id)).toBe(false);
  expect((await synced()).some(r => r.nativeId === keep)).toBe(false);
  expect((await synced(true)).find(r => r.nativeId === keep)).toMatchObject({ removedAt: expect.any(Number), sessionId: null });

  await f.client.request("nativeSessions.bringBack", { harness: cli, nativeId: f.guard(cli, keep) });
  const restored = await open(keep);
  await f.removeSession(cli, restored.id, true);
  expect(await nativeInfo(cli, keep)).toBeNull();
  await f.pass();
  expect((await synced(true)).some(r => r.nativeId === keep)).toBe(false);
  expect((await f.list()).some(s => s.id === restored.id)).toBe(false);

  const session = await open(folder);
  const before = messages((await f.read(session.id)).view);
  expect(before).toEqual([prompt("GREEN"), "GREEN"]);
  await f.client.request("project.hide", { projectId: f.projectId });
  await f.pass();
  expect(await synced()).toEqual([]);
  expect((await synced(true)).find(r => r.nativeId === folder)).toMatchObject({ hidden: true, removedAt: null, sessionId: session.id });
  expect(messages((await f.read(session.id)).view)).toEqual(before);
  expect(await nativeInfo(cli, folder)).not.toBeNull();

  // The folder action covers every row in the group, including catalog-only entries.
  for (const row of await synced(true)) f.guard(cli, row.nativeId);
  for (const row of (await f.list()).filter(s => s.projectId === f.projectId)) f.guard(cli, row.nativeId!);
  await f.client.request("project.delete", { projectId: f.projectId, confirmedTeamIds: [] });
  await f.pass();
  expect((await f.client.request("project.list", {})).some(p => p.id === f.projectId)).toBe(false);
  expect((await f.list()).some(s => s.projectId === f.projectId)).toBe(false);
  const removed = await f.server.sessions.repos.native.list(undefined, true);
  expect(removed.find(r => r.nativeId === folder)).toMatchObject({ projectId: null, sessionId: null, removedAt: expect.any(Number) });
  expect(await nativeInfo(cli, folder)).not.toBeNull();
  expect(existsSync(join(f.cwd, "seed.txt"))).toBe(true);
}

async function moveData(f: LiveRun) {
  const sessions: { cli: Cli; row: SessionSummary & { nativeId: string }; word: string }[] = [];
  for (const cli of clis) {
    const draft = await cheapDraft(f.client, cli, f.cwd);
    for (const kind of ["chat", "worktree"] as const) {
      const row = await f.create(cli, draft, kind);
      expect(insideFolder(f.dataDir, row.cwd)).toBe(true);
      if (kind === "chat") expect(row).toMatchObject({ projectId: CHATS_PROJECT_ID, worktree: null });
      else expect(row).toMatchObject({ projectId: f.projectId, worktree: { path: row.cwd } });
      const word = ["JADE", "RUBY", "ONYX", "OPAL"][sessions.length]!;
      sessions.push({ cli, row, word });
      await f.turn(row.id, word);
    }
  }
  expect(new Set(sessions.map(s => folderKey(s.row.cwd))).size).toBe(sessions.length);
  await f.stop();
  const old = f.dataDir, next = join(f.root, "moved-data");
  for (const { cli, row } of sessions) {
    const newCwd = join(next, relative(old, row.cwd));
    const from = transcriptDir(row.cwd), to = transcriptDir(newCwd);
    expect(existsSync(to)).toBe(false);
    // On very long paths repair can also select a directory by its 200-character prefix.
    for (const cwd of [row.cwd, newCwd]) {
      const name = claudeProjectName(cwd).toLowerCase();
      if (name.length <= 200) continue;
      const matches = readdirSync(claudeProjectsDir()).map(n => n.toLowerCase()).filter(n => n.startsWith(name.slice(0, 200) + "-"));
      expect(matches.filter(n => n !== name)).toEqual([]);
    }
    if (cli === "claude") expect(existsSync(join(from, row.nativeId + ".jsonl"))).toBe(true);
    // Repair moves whole Claude directories, even for Codex working folders.
    if (existsSync(from)) {
      // Only transcripts are conversations; Claude also keeps e.g. a per-project memory folder here.
      for (const name of readdirSync(from)) if (name.endsWith(".jsonl")) f.guard("claude", name.slice(0, -6));
    }
  }
  // Windows refuses to move a folder while a process that is still exiting has files open in it.
  await vi.waitUntil(() => {
    try { renameSync(old, next); return true; }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err; return false; }
  }, { timeout: 15_000, interval: 250 });
  f.dataDir = next;
  await f.start();
  for (const { cli, row, word } of sessions) {
    const cwd = join(next, relative(old, row.cwd));
    const summary = (await f.read(row.id)).summary;
    expect(summary).toMatchObject({ nativeId: row.nativeId, cwd });
    expect(existsSync(cwd)).toBe(true);
    if (row.worktree) {
      expect(summary.worktree?.path).toBe(cwd);
      expect((await git(cwd, ["branch", "--show-current"])).trim()).toBe(row.worktree.branch);
    }
    if (cli === "claude") {
      expect(existsSync(transcriptDir(row.cwd))).toBe(false);
      expect(existsSync(join(transcriptDir(cwd), row.nativeId + ".jsonl"))).toBe(true);
    }
    const recall = "Repeat your previous one-word reply.";
    const view = await f.turn(row.id, word, recall);
    expect(messages(view)).toEqual([prompt(word), word, recall, word]);
    expect((await f.read(row.id)).summary.nativeId).toBe(row.nativeId);
  }
  f.report.moved = sessions.map(({ cli, row }) => ({ cli, sessionId: row.id, nativeId: row.nativeId }));
}

async function fullInventory(f: LiveRun) {
  const counts = { claude: new Set<string>(), codex: new Set<string>() }, finished = new Set<string>();
  for (const cli of clis) {
    const h = f.adapters[cli], list = h.history.list.bind(h);
    h.history.list = async function* (options) {
      for await (const page of list(options)) {
        for (const row of page) counts[cli].add(row.nativeId);
        yield page;
      }
      finished.add(`${cli}/${options?.archived}`);
    };
  }
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  const passes = vi.spyOn(f.server.sessions.history, "run");
  histogram.enable();
  try {
    await delay(25); // Arm the sampling timer before a possibly synchronous stall.
    histogram.reset();
    await f.client.request("settings.set", { integrations: { syncConversations: true } });
    // Await just the startup inventory. A later explicit sync can stop at an incremental watermark.
    expect(passes.mock.calls[0]).toEqual([true]);
    await passes.mock.results[0]!.value;
    await delay(20); // Include a stall at the end of the last page.
  } finally {
    histogram.disable();
    passes.mockRestore();
    const count = counts.claude.size + counts.codex.size;
    f.report.inventory = { claude: counts.claude.size, codex: counts.codex.size, count,
      maxDelayMs: histogram.max / 1e6, bound: count < 200 ? "skipped: fewer than 200 listed" : "500 ms",
      completedLists: [...finished] };
  }
  expect([...finished].sort()).toEqual(["claude/all", "codex/false", "codex/true"]);
  expect(histogram.count).toBeGreaterThan(0);
  if (counts.claude.size + counts.codex.size >= 200) expect(histogram.max / 1e6).toBeLessThan(500);
}

describe.skipIf(process.env.TERRET_LIVE !== "1")("Native conversation history", () => {
  it.each(clis)("%s reopens, catches up, mirrors edits and retains pruned history", { timeout },
    cli => fixture(`${cli}-terret-history`, f => terretHistory(f, cli)));
  it.each(clis)("%s discovers CLI conversations and respects session and folder deletion", { timeout },
    cli => fixture(`${cli}-sync-and-delete`, f => discoveryAndDeletion(f, cli)));
  it("continues both CLIs' chats and worktree sessions after moving Terret", { timeout }, () => fixture("move", moveData));
  it("measures event-loop delay during the full CLI inventory", { timeout }, () => fixture("full-inventory", fullInventory));
});
