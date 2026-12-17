import { insideFolder } from "@terret/platform";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { TerretClient } from "@terret/client-sdk";
import { git } from "../../../packages/git/src/git.ts";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { resolveClaude } from "../../../packages/harness-claude/src/resolve.ts";
import { CodexHarness } from "../../../packages/harness-codex/src/harness.ts";
import { resolveCodex } from "../../../packages/harness-codex/src/resolve.ts";
import type { HarnessCatalog, NotificationOf, SessionView } from "@terret/protocol";
import { describe, expect, it, vi } from "vitest";
import { effortLabel } from "../../client/src/renderer/state/effort.ts";
import type { ThreadStartResponse, TurnStartParams } from "../../../packages/harness-codex/src/generated/protocol.ts";
import { CodexRpc } from "../../../packages/harness-codex/src/rpc.ts";
import { TerretServer } from "../src/server.ts";
import { stopTestServer } from "./terminal-cleanup.ts";

type Cli = "claude" | "codex";
const wait = { timeout: 120_000, interval: 150 };
const idle = (view: SessionView) => view.status === "idle" && !view.activeTurnId;

class LiveRun {
  // The native processes use their installed sign-in. Only fixtures go under this root.
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), "terret-catalog-live-")));
  readonly cwd = join(this.root, "project");
  readonly dataDir = join(this.root, "data");
  readonly owned = new Set<string>();
  readonly guardFailures: string[] = [];
  readonly report: Record<string, unknown> = {};
  readonly clients: TerretClient[] = [];
  readonly threadStarts: ThreadStartResponse[] = [];
  readonly turnStarts: TurnStartParams[] = [];
  adapter?: ClaudeHarness | CodexHarness;
  server?: TerretServer;
  client!: TerretClient;
  projectId!: string;
  readonly cli: Cli;

  constructor(cli: Cli) { this.cli = cli; }

  guard(id: string) {
    if (!this.owned.has(id)) {
      const error = `Refusing to change unowned ${this.cli} conversation ${id}`;
      this.guardFailures.push(error);
      throw new Error(error);
    }
    return id;
  }

  guardCodexRpc() {
    const run = this, request = CodexRpc.prototype.request;
    vi.spyOn(CodexRpc.prototype, "request").mockImplementation(function (this: CodexRpc, method, params, signal) {
      const target = params as { cwd?: string; threadId?: string } | undefined;
      if (target?.threadId) run.guard(target.threadId);
      if (method === "thread/start") {
        expect(target?.cwd && insideFolder(run.root, target.cwd)).toBe(true);
        return request.call(this, method, params, signal).then(value => {
          const started = value as ThreadStartResponse;
          // Keep the receipt even if the adapter fails before it returns its handle.
          run.owned.add(started.thread.id);
          run.threadStarts.push(started);
          return value;
        });
      }
      if (method === "turn/start") run.turnStarts.push(params as TurnStartParams);
      return request.call(this, method, params, signal);
    });
  }

  async setup(watchConfig: boolean) {
    mkdirSync(this.cwd);
    writeFileSync(join(this.cwd, "seed.txt"), "seed\n");
    await git(this.cwd, ["init", "-qb", "main"]);
    await git(this.cwd, ["add", "--", "seed.txt"]);
    await git(this.cwd, ["-c", "user.name=Catalog and turn events", "-c", "user.email=catalog@example.invalid", "commit", "--no-gpg-sign", "-qm", "Seed"]);
    const ctx = { log() {} };
    const executable = this.cli === "claude" ? resolveClaude() : resolveCodex()?.file;
    if (!executable) throw new Error(`Missing installed ${this.cli} executable`);
    if (this.cli === "codex") this.guardCodexRpc();
    const h = this.adapter = this.cli === "claude" ? new ClaudeHarness(ctx, { executable, query: ({ prompt, options }) => {
      expect(options.cwd && insideFolder(this.root, options.cwd)).toBe(true);
      if (options.resume) this.guard(options.resume);
      if (options.sessionId && !options.resume) this.owned.add(options.sessionId);
      return query({ prompt, options: { ...options, settingSources: ["local"], strictMcpConfig: true, tools: [] } });
    } }) : new CodexHarness(ctx, { executable, extraArgs: process.platform === "win32" ? ["-c", 'windows.sandbox="unelevated"'] : [] });
    const create = h.createSession.bind(h), resume = h.resumeSession.bind(h);
    const rename = h.history.rename.bind(h), archive = h.history.archive.bind(h), remove = h.history.delete.bind(h);
    h.createSession = async config => {
      expect(insideFolder(this.root, config.cwd)).toBe(true);
      const session = await create(config);
      this.owned.add(session.handle().nativeId);
      return session;
    };
    h.resumeSession = async (handle, config) => {
      this.guard(handle.nativeId);
      expect(insideFolder(this.root, handle.cwd) && insideFolder(this.root, config.cwd)).toBe(true);
      const session = await resume(handle, config);
      this.guard(session.handle().nativeId);
      return session;
    };
    h.history.rename = (handle, title) => { this.guard(handle.nativeId); return rename(handle, title); };
    h.history.archive = (handle, archived) => { this.guard(handle.nativeId); return archive(handle, archived); };
    h.history.delete = handle => { this.guard(handle.nativeId); return remove(handle); };
    this.server = new TerretServer({ dataDir: this.dataDir, harnesses: [h], watchConfig });
    await this.server.start();
    this.client = await this.connect("Catalog and turn events live");
    await this.client.request("settings.set", { integrations: { enabled: false } });
    this.projectId = (await this.client.request("project.add", { path: this.cwd })).id;
    const probe = await this.client.request("harness.probe", { harness: this.cli });
    this.report.version = probe.version;
    expect(probe.version, probe.error ?? "Missing CLI version").toBeTruthy();
  }

  async connect(name: string) {
    const client = new TerretClient({ url: `ws://127.0.0.1:${this.server!.port}`, token: this.server!.token,
      client: { kind: "test", name }, requestTimeoutMs: wait.timeout });
    this.clients.push(client);
    await client.connect();
    return client;
  }

  catalog() { return this.client.request("harness.catalog", { harness: this.cli, cwd: this.cwd }); }

  async create(catalog: HarnessCatalog, useLowEffort: boolean) {
    const { models } = catalog;
    const low = models.filter(m => m.efforts.some(e => e.id === "low"));
    const model = this.cli === "claude" ? models.find(m => m.id === "haiku") ?? models.find(m => /haiku/i.test(m.id + m.label))
      : ["-nano", "-luna", "-mini"].map(suffix => low.find(m => m.id.includes(suffix))).find(Boolean) ?? low[0];
    if (!model) throw new Error(`No suitable ${this.cli} model`);
    const draft = { model: model.id, mode: this.cli === "claude" ? "default" as const : "ask" as const,
      ...(useLowEffort && { effort: "low" }) };
    this.report.draft = draft;
    const { id: sessionId } = await this.client.request("session.create",
      { projectId: this.projectId, harness: this.cli, workspace: "local", draft });
    return { sessionId };
  }

  until(ref: { sessionId: string }, message: string, check: (view: SessionView) => boolean) {
    return vi.waitUntil(async () => {
      const { summary, view } = await this.client.request("session.subscribe", ref);
      if (view.status === "closed" || view.status === "error") throw new Error(view.statusMessage ?? view.status);
      const error = view.items.find(i => i.kind === "error");
      if (error) throw new Error(error.message);
      if (view.requests.length) throw new Error("Unexpected approval: " + view.requests[0]!.kind);
      if (summary.nativeId) this.guard(summary.nativeId);
      return !!summary.nativeId && check(view) && view;
    }, { ...wait, message });
  }

  async send(ref: { sessionId: string }, word: string) {
    const { summary } = await this.client.request("session.subscribe", ref);
    this.guard(summary.nativeId!);
    const { turnId } = await this.client.request("session.send", { ...ref,
      input: [{ type: "text", text: `Answer with only the word ${word} and nothing else. Use no tools.` }] });
    if (!turnId) throw new Error("Expected a new turn");
    return turnId;
  }

  async finish(ref: { sessionId: string }, turnId: string, word: string) {
    const view = await this.until(ref, "Waiting for turn " + turnId, v => idle(v) &&
      v.items.some(i => i.turnId === turnId && i.kind === "assistant_message" && i.status === "completed"));
    const answer = view.items.findLast(i => i.turnId === turnId && i.kind === "assistant_message");
    expect(answer?.kind === "assistant_message" && answer.text.trim()).toBe(word);
    return view;
  }
}

/** Sample mtimes alone and do not follow links out of the plugins tree. */
function mtimes(path: string) {
  const result = new Map<string, number>();
  const visit = (file: string) => {
    try {
      const entry = lstatSync(file);
      result.set(file, entry.mtimeMs);
      if (entry.isDirectory()) for (const name of readdirSync(file)) visit(join(file, name));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  };
  visit(path);
  return result;
}

async function catalogStability(f: LiveRun) {
  const catalog = vi.spyOn(f.adapter!, "catalog");
  const invalidations: number[] = [];
  let last25Seconds: number[];
  const refreshes: Promise<unknown>[] = [];
  const problems: unknown[] = [];
  const file = join(homedir(), ".claude.json"), plugins = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "plugins");
  const paths = [file, plugins].map(path => {
    const before = mtimes(path);
    return { path, before, last: before, changes: 0 };
  });
  const sample = () => {
    for (const row of paths) {
      const next = mtimes(row.path);
      if (next.size !== row.last.size || [...next].some(([path, mtime]) => row.last.get(path) !== mtime)) row.changes++;
      row.last = next;
    }
  };
  const started = performance.now();
  const off = f.client.on("harness.changed", ({ harness, cliChanged }) => {
    if (harness !== "claude" || cliChanged) return;
    invalidations.push(performance.now() - started);
    // Like an open picker, fetch again if the catalog was invalidated.
    refreshes.push(f.catalog().catch(err => { problems.push(err); }));
  });
  try {
    const initial = f.catalog();
    // Sample even during CLI initialization, when bookkeeping can be rewritten.
    const timer = setInterval(() => {
      try { sample(); } catch (err) { problems.push(err); }
    }, 1000);
    try {
      expect((await initial).models.length).toBeGreaterThan(0);
      await delay(30_000);
    } finally { clearInterval(timer); }
  } finally {
    const ended = performance.now() - started;
    off();
    try { sample(); } catch (err) { problems.push(err); }
    await Promise.all(refreshes);
    last25Seconds = invalidations.filter(ms => ms >= ended - 25_000);
    const summary = (path: string, times: Map<string, number>) => ({
      mtimeMs: times.get(path) ?? null,
      latestMtimeMs: [...times.values()].reduce<number | null>((latest, ms) => latest === null ? ms : Math.max(latest, ms), null),
      entries: times.size,
    });
    f.report.catalog = { fetches: catalog.mock.calls.length, invalidations: invalidations.length,
      invalidationMs: invalidations.map(Math.round), invalidationsInLast25Seconds: last25Seconds.length, sampleIntervalMs: 1000,
      claudeJson: { changes: paths[0]!.changes, before: summary(file, paths[0]!.before), after: summary(file, paths[0]!.last) },
      plugins: { changes: paths[1]!.changes, before: summary(plugins, paths[1]!.before), after: summary(plugins, paths[1]!.last) } };
  }
  expect(problems).toEqual([]);
  expect(invalidations.length).toBeLessThanOrEqual(1);
  expect(last25Seconds).toEqual([]);
  expect(catalog).toHaveBeenCalledTimes(1 + invalidations.length);
}

async function finishedTurns(f: LiveRun) {
  const catalog = await f.catalog(), background = await f.connect("Catalog and turn events background observer");
  const finished: NotificationOf<"session.turnFinished">[] = [];
  const timeline: { sessionId: string; turnId?: string; signal: string }[] = [];
  f.report.timeline = timeline;
  background.on("session.event", ({ sessionId, event }) => {
    if (event.type === "turn.completed") timeline.push({ sessionId, turnId: event.turnId, signal: event.outcome });
  });
  background.on("session.turnFinished", notice => {
    finished.push(notice);
    timeline.push({ sessionId: notice.sessionId, signal: "finished" });
  });
  const ref = await f.create(catalog, true);
  await background.request("session.subscribe", ref);
  const expected: typeof finished = [];
  const checkFinished = async () => {
    // Drain messages already sent to the background socket before checking for extras.
    await background.request("session.list", {});
    expect(finished.filter(n => n.sessionId === ref.sessionId)).toEqual(expected);
  };
  await f.until(ref, "Waiting for session startup", idle);
  await checkFinished();

  const turn = async (word: string) => {
    const before = timeline.length;
    const turnId = await f.send(ref, word);
    await f.finish(ref, turnId, word);
    expected.push(ref);
    await checkFinished();
    expect(timeline.slice(before).filter(n => n.sessionId === ref.sessionId)).toEqual([
      { ...ref, turnId, signal: "completed" }, { ...ref, signal: "finished" },
    ]);
  };
  await turn("ONE");
  const resume = vi.spyOn(f.adapter!, "resumeSession");
  await f.client.request("session.restartForSettings", ref);
  await f.until(ref, "Waiting for native resume", idle);
  expect(resume).toHaveBeenCalledTimes(1);
  await checkFinished();
  await turn("TWO");
}

async function untouchedEffort(f: LiveRun) {
  const catalog = await f.catalog();
  const ref = await f.create(catalog, false);
  const ready = await f.until(ref, "Waiting for Codex startup", idle);
  const turnId = await f.send(ref, "ONE");
  const done = await f.finish(ref, turnId, "ONE");
  f.report.rpcCounts = { threadStarts: f.threadStarts.length, turnStarts: f.turnStarts.length };
  expect(f.threadStarts).toHaveLength(1);
  expect(f.turnStarts).toHaveLength(1);
  const started = f.threadStarts[0]!;
  const params = f.turnStarts[0]!;
  const model = catalog.models.find(m => m.id === started.model);
  const expected = started.reasoningEffort ?? model?.defaultEffort;
  const label = model?.efforts.find(e => e.id === expected)?.label ??
    (expected === "xhigh" ? "Extra high" : expected && expected[0]!.toUpperCase() + expected.slice(1));
  const displayed = effortLabel(model, done.settings.effortInfo?.effective);
  f.report.effort = { model: started.model, wireEffortPresent: Object.hasOwn(params, "effort"), wireEffort: params.effort,
    reported: started.reasoningEffort, modelDefault: model?.defaultEffort,
    effective: done.settings.effortInfo?.effective, displayed };
  expect(params.threadId).toBe(started.thread.id);
  expect(params).not.toHaveProperty("effort");
  expect(ready.settings.effort).toBeNull();
  expect(done.settings.effort).toBeNull();
  expect(ready.settings.effortInfo?.effective).toBe(expected);
  expect(expected).toBeTruthy();
  expect(displayed).toBe(label);
}

async function fixture(cli: Cli, scenario: string, run: (f: LiveRun) => Promise<void>) {
  const f = new LiveRun(cli), started = performance.now();
  const errors: unknown[] = [];
  try {
    await f.setup(run === catalogStability);
    await run(f);
  } catch (err) {
    f.report.error = String(err);
    throw err;
  } finally {
    for (const client of f.clients) {
      try { client.close(); } catch (err) { errors.push(err); }
    }
    try { if (f.server) await stopTestServer(f.server, f.dataDir); } catch (err) { errors.push(err); }
    for (const id of f.owned) {
      try { await f.adapter!.history.delete({ harness: cli, nativeId: f.guard(id), cwd: f.cwd }); }
      catch (err) { if (cli !== "codex" || !/no rollout found/i.test(String(err))) errors.push(err); }
    }
    try { await f.adapter?.dispose(); } catch (err) { errors.push(err); }
    try { rmSync(f.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
    catch (err) { errors.push(err); }
    vi.restoreAllMocks();
    errors.push(...f.guardFailures);
    console.info(JSON.stringify({ cli, scenario, ...f.report, owned: [...f.owned], cleanupErrors: errors.map(String),
      wallSeconds: Math.round((performance.now() - started) / 1000) }, null, 1));
    if (errors.length) throw new AggregateError(errors, "Catalog and turn events cleanup or ownership check failed");
  }
}

describe.skipIf(process.env.TERRET_LIVE !== "1")("Catalog and turn events live", () => {
  it("Claude's catalog settles after the first fetch", () => fixture("claude", "catalog", catalogStability), 360_000);
  for (const cli of ["claude", "codex"] as const) {
    it(`${cli} broadcasts one finish per completed turn across a native resume`, () => fixture(cli, "finished", finishedTurns), 600_000);
  }
  it("Codex keeps its native effort when the draft leaves it untouched", () => fixture("codex", "effort", untouchedEffort), 360_000);
});
