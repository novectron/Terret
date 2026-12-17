import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { TerretClient } from "@terret/client-sdk";
import { captureCheckpoint } from "@terret/git";
import { git } from "../../../packages/git/src/git.ts";
import { type PersistenceHandle } from "@terret/harness-api";
import { killProcessTree, insideFolder } from "@terret/platform";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { resolveClaude } from "../../../packages/harness-claude/src/resolve.ts";
import { CodexHarness } from "../../../packages/harness-codex/src/harness.ts";
import type { ParamsOf, SessionView, UserInput } from "@terret/protocol";
import { describe, expect, it, vi } from "vitest";
import { buildInput } from "../../client/test/harness-fixture.ts";
import { addTerminalSelection, draftStore } from "../../client/src/renderer/state/composer-drafts.ts";
import { isProcessAlive, readWorker } from "../src/discovery.ts";
import { TerretServer } from "../src/server.ts";

const clis = ["claude", "codex"] as const;
type Cli = typeof clis[number];
const turnTimeout = 240_000;
const terminalTimeout = { timeout: 20_000 };
const count = "Count from 1 to 60, one number per line, then answer with only the word END on the final line.";
const continuation = "Continue where you left off. The app restarted.";
const queued = "Answer with only the word TWO and nothing else.";
const text = (value: string): UserInput => [{ type: "text", text: value }];
const author = ["-c", "user.name=Terminal recovery", "-c", "user.email=recovery@example.invalid"];

function prompts(view: SessionView) {
  return view.items.filter(i => i.kind === "user_message").map(i => ({
    turnId: i.turnId, text: i.input.flatMap(p => p.type === "text" ? [p.text] : []).join("\n"),
  }));
}

function reply(view: SessionView, turnId: string | null) {
  return view.items.flatMap(i => i.kind === "assistant_message" && i.turnId === turnId ? [i.text] : []).join("\n").trim();
}

class LiveRun {
  readonly root = realpathSync(mkdtempSync(join(homedir(), "terret-recovery-live-")));
  readonly cwd = join(this.root, "project");
  readonly dataDir = join(this.root, "data");
  readonly owned = { claude: new Map<string, PersistenceHandle>(), codex: new Map<string, PersistenceHandle>() };
  readonly guardFailures: string[] = [];
  readonly report: Record<string, unknown> = {};
  server?: TerretServer;
  client!: TerretClient;
  adapters!: { claude: ClaudeHarness; codex: CodexHarness };
  projectId!: string;

  guard(cli: Cli, id: string) {
    if (!this.owned[cli].has(id)) {
      const error = `Refusing to change unowned ${cli} conversation ${id}`;
      this.guardFailures.push(error);
      throw new Error(error);
    }
  }

  async start(terretPid?: number) {
    const ctx = { log() {} };
    this.adapters = { claude: new ClaudeHarness(ctx), codex: new CodexHarness(ctx) };
    for (const cli of clis) {
      const h = this.adapters[cli];
      const create = h.createSession.bind(h), resume = h.resumeSession.bind(h);
      const rename = h.history.rename.bind(h), archive = h.history.archive.bind(h), remove = h.history.delete.bind(h);
      h.createSession = async config => {
        expect(insideFolder(this.root, config.cwd)).toBe(true);
        const session = await create(config);
        const handle = session.handle();
        this.owned[cli].set(handle.nativeId, handle);
        return session;
      };
      h.resumeSession = async (handle, config) => {
        this.guard(cli, handle.nativeId);
        const session = await resume(handle, config);
        const next = session.handle();
        // Codex can replace an owned thread that was never saved.
        if (cli === "codex" && config.mayStartFresh) this.owned.codex.set(next.nativeId, next);
        else this.guard(cli, next.nativeId);
        return session;
      };
      h.history.rename = (handle, title) => { this.guard(cli, handle.nativeId); return rename(handle, title); };
      h.history.archive = (handle, archived) => { this.guard(cli, handle.nativeId); return archive(handle, archived); };
      h.history.delete = handle => { this.guard(cli, handle.nativeId); return remove(handle); };
    }
    this.server = new TerretServer({ dataDir: this.dataDir, harnesses: Object.values(this.adapters) });
    await this.server.start();
    await this.connect(terretPid);
  }

  async connect(terretPid?: number) {
    this.client?.close();
    this.client = new TerretClient({ url: `ws://127.0.0.1:${this.server!.port}`, token: this.server!.token,
      client: { kind: terretPid ? "desktop" : "test", name: "Terminal recovery live", terretPid }, requestTimeoutMs: turnTimeout });
    await this.client.connect();
  }

  async stop() {
    this.client?.close();
    await this.server?.stop();
    this.server = undefined;
  }

  async restart(terretPid?: number) {
    await this.stop();
    await this.start(terretPid);
  }

  async create(cli: Cli, worktree?: ParamsOf<"session.create">["worktree"]) {
    if (cli === "claude") expect(resolveClaude(), "Claude Code CLI missing").toBeTruthy();
    const { models } = await this.client.request("harness.catalog", { harness: cli, cwd: this.cwd });
    const model = cli === "claude"
      ? models.find(m => m.id === "haiku") ?? models.find(m => /haiku/i.test(m.id + " " + m.label))
      : models.find(m => /-nano\b/.test(m.id)) ?? models.find(m => /-luna\b/.test(m.id)) ?? models.find(m => /-mini\b/.test(m.id));
    if (!model) throw new Error(`No cheap ${cli} model in the installed catalog`);
    const draft = { model: model.id, effort: "low", mode: "ask" as const };
    this.report.draft = draft;
    const { id } = await this.client.request("session.create", { projectId: this.projectId, harness: cli, draft,
      workspace: worktree ? "worktree" : "local", worktree });
    return vi.waitUntil(async () => {
      const { summary, view } = await this.read(id);
      if (summary.nativeId && view.status === "idle") {
        this.guard(cli, summary.nativeId);
        return { ...summary, nativeId: summary.nativeId };
      }
    }, { timeout: turnTimeout, interval: 150 });
  }

  async read(sessionId: string) {
    const snapshot = await this.client.request("session.subscribe", { sessionId });
    const { view } = snapshot;
    if (view.status === "error" || view.status === "closed") throw new Error(view.statusMessage ?? view.status);
    const error = view.items.find(i => i.kind === "error");
    if (error?.kind === "error") throw new Error(error.message);
    return snapshot;
  }

  async until(sessionId: string, message: string, matches: (view: SessionView) => boolean) {
    return vi.waitUntil(async () => {
      const { view } = await this.read(sessionId);
      return matches(view) && view;
    }, { timeout: turnTimeout, interval: 75, message });
  }

  async answer(sessionId: string, input: UserInput, commandOutputIds?: string[]) {
    const { turnId } = await this.client.request("session.send", { sessionId, input, ...(commandOutputIds && { commandOutputIds }) });
    if (!turnId) throw new Error("Expected a new turn");
    const view = await this.until(sessionId, "Waiting for the model reply", v =>
      v.status === "idle" && !v.activeTurnId && !!reply(v, turnId));
    return reply(view, turnId);
  }
}

async function fixture(scenario: string, run: (f: LiveRun) => Promise<void>) {
  const f = new LiveRun(), start = performance.now();
  try {
    mkdirSync(f.cwd);
    writeFileSync(join(f.cwd, "seed.txt"), "seed\n");
    await git(f.cwd, ["init", "-qb", "main"]);
    await git(f.cwd, ["add", "--", "seed.txt"]);
    await git(f.cwd, [...author, "commit", "--no-gpg-sign", "-qm", "Seed"]);
    await f.start();
    f.projectId = (await f.client.request("project.add", { path: f.cwd })).id;
    await run(f);
  } catch (err) {
    f.report.error = String(err);
    throw err;
  } finally {
    const errors: unknown[] = [];
    const worker = readWorker(f.dataDir);
    try { await f.server?.terminals.closeUnder(f.dataDir); } catch (err) { errors.push(err); }
    try { await f.stop(); } catch (err) { errors.push(err); }
    if (worker) {
      try { await gone(worker.pid); } catch (err) { errors.push(err); }
    }
    for (const cli of clis) {
      for (const handle of f.owned[cli].values()) {
        try { await f.adapters[cli].history.delete(handle); } catch (err) { errors.push(err); }
      }
      // Codex's native delete opens a utility app-server after the session writer has stopped.
      try { await f.adapters?.[cli].dispose(); } catch (err) { errors.push(err); }
    }
    try { rmSync(f.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch (err) { errors.push(err); }
    errors.push(...f.guardFailures);
    console.info(JSON.stringify({ scenario, ...f.report, owned: { claude: [...f.owned.claude.keys()], codex: [...f.owned.codex.keys()] },
      cleanupErrors: errors.map(String), wallSeconds: Math.round((performance.now() - start) / 1000) }, null, 1));
    if (errors.length) throw new AggregateError(errors, `Terminal recovery cleanup or ownership check failed: ${errors.join(", ")}`);
  }
}

async function interruptByRestart(f: LiveRun, sessionId: string) {
  const { turnId } = await f.client.request("session.send", { sessionId, input: text(count) });
  expect(turnId).toBeTruthy();
  expect(await f.client.request("session.send", { sessionId, input: text(queued), mode: "queue" })).toEqual({ turnId: null });
  const rows = await f.client.request("session.queue.list", { sessionId });
  expect(rows).toMatchObject([{ input: text(queued), held: false }]);
  // Wait for the CLI to receive the prompt. Terret can acknowledge a send before the CLI reads it.
  await f.until(sessionId, "Waiting to interrupt the count in progress", v => {
    const partial = reply(v, turnId);
    if (partial.endsWith("END")) throw new Error("The count finished before the restart");
    return v.activeTurnId === turnId && v.status === "working" && /\d/.test(partial);
  });
  await f.restart();
  return rows[0]!.id;
}

async function recovery(f: LiveRun, cli: Cli) {
  await f.client.request("settings.set", { server: { continueAfterRestart: true } });
  const session = await f.create(cli), sessionId = session.id;
  await interruptByRestart(f, sessionId);
  const complete = await f.until(sessionId, "Waiting for the queued reply after recovery", v => {
    const last = prompts(v).at(-1);
    return v.status === "idle" && !v.activeTurnId && last?.text === queued && !!reply(v, last.turnId);
  });
  const turns = prompts(complete);
  expect(turns.map(t => t.text)).toEqual([count, continuation, queued]);
  expect(new Set(turns.map(t => t.turnId)).size).toBe(3);
  // The continuation ran once and was answered. What the model says depends on how far it got before the restart
  // (Haiku once replied that the count had already finished), so only its presence is checked.
  expect(reply(complete, turns[1]!.turnId)?.trim()).toBeTruthy();
  f.report.continuationReply = reply(complete, turns[1]!.turnId);
  expect(reply(complete, turns[2]!.turnId)).toBe("TWO");
  expect(await f.client.request("session.queue.list", { sessionId })).toEqual([]);
  expect((await f.read(sessionId)).summary.nativeId).toBe(session.nativeId);
  f.report.recoveredTurns = turns;

  await f.restart();
  // Join the startup queue before asserting absence. A new client can connect while a dispatch is pending.
  await f.server!.sessions.turnQueue.drainBeforeRemoval(sessionId);
  const restored = (await f.read(sessionId)).view;
  expect(restored.activeTurnId).toBeNull();
  expect(prompts(restored)).toEqual(turns);

  await f.client.request("settings.set", { server: { continueAfterRestart: false } });
  const held = await f.create(cli);
  const queuedId = await interruptByRestart(f, held.id);
  await f.server!.sessions.turnQueue.drainBeforeRemoval(held.id);
  const snapshot = await f.read(held.id);
  expect(snapshot.view.activeTurnId).toBeNull();
  expect(prompts(snapshot.view).map(t => t.text)).toEqual([count]);
  const rows = await f.client.request("session.queue.list", { sessionId: held.id });
  expect(rows).toMatchObject([{ id: queuedId, input: text(queued), held: true }]);
  f.report.held = rows;
}

async function composerShell(f: LiveRun, cli: Cli) {
  const { id: sessionId } = await f.create(cli);
  const command = `node -e "console.log('recovery-shell-ok')"`;
  // The composer strips the leading ! before issuing this RPC.
  // A discarded output must never reach the model.
  const secret = `node -e "console.log('recovery-discarded')"`;
  await f.client.request("terminal.command.run", { sessionId, command: secret });
  const discarded = await vi.waitUntil(async () => {
    const { running, pending } = await f.client.request("terminal.command.state", { sessionId });
    return !running && pending.length === 1 && pending[0];
  }, terminalTimeout);
  await f.client.request("terminal.command.discard", { sessionId, id: discarded.id });
  expect((await f.client.request("terminal.command.state", { sessionId })).pending).toEqual([]);

  await f.client.request("terminal.command.run", { sessionId, command });
  const pending = await vi.waitUntil(async () => {
    const state = await f.client.request("terminal.command.state", { sessionId });
    return !state.running && state.pending.length === 1 && state.pending;
  }, terminalTimeout);
  expect(pending[0]).toMatchObject({ command });
  const { view } = await f.read(sessionId);
  expect(view.items.find(i => i.kind === "tool" && i.title === command))
    .toMatchObject({ status: "completed", output: "recovery-shell-ok", exitCode: 0 });
  // The composer sends the ids of the output chips still in the draft with the message.
  const answer = await f.answer(sessionId, text("Answer with only the exact text printed by the terminal command. Do not run any tools."),
    pending.map(p => p.id));
  expect(prompts((await f.read(sessionId)).view).at(-1)?.text).not.toContain("recovery-discarded");
  f.report.reply = answer;
  expect(answer).toContain("recovery-shell-ok");
  // The literal also occurs in the command. Verify that the next input included stdout on its own line.
  expect(prompts((await f.read(sessionId)).view).at(-1)?.text.split(/\r?\n/)).toContain("recovery-shell-ok");
  expect(await f.client.request("terminal.command.state", { sessionId })).toEqual({ running: null, pending: [] });
}

async function worktree(f: LiveRun, cli: Cli) {
  // Give the chosen base a child commit while main and the project checkout stay at the seed.
  const word = randomUUID(), file = join(f.cwd, "recovery-word.txt");
  writeFileSync(file, word + "\n");
  const base = await captureCheckpoint(f.cwd, "refs/heads/recovery-base");
  rmSync(file);
  const branchName = "feature/recovery-custom";
  const session = await f.create(cli, { baseBranch: "refs/heads/recovery-base", branchName });
  expect(session.worktree?.branch).toBe(branchName);
  expect((await git(session.cwd, ["rev-parse", "HEAD"])).trim()).toBe(base);
  expect((await git(session.cwd, ["branch", "--show-current"])).trim()).toBe(branchName);
  // Only the chosen worktree contains this value, and the prompt gives no absolute path.
  const answer = await f.answer(session.id, text("Read recovery-word.txt in your current working directory. Answer with only its contents and nothing else."));
  f.report.worktree = { cwd: session.cwd, base, branchName, answer };
  expect(answer).toBe(word);
}

async function selection(f: LiveRun, cli: Cli) {
  const { id, cwd } = await f.create(cli);
  const { terminalId } = await f.client.request("terminal.open", { key: `session:${id}`, cwd, cols: 120, rows: 30 });
  let output = "";
  const off = f.client.on("terminal.data", e => { if (e.terminalId === terminalId) output += e.data; });
  try {
    await f.client.request("terminal.write", { terminalId, data: "echo recovery-terminal-ok\r" });
    // Select the output line, excluding the shell's echo of the command itself.
    const selected = await vi.waitUntil(() => stripVTControlCharacters(output).split(/[\r\n]+/)
      .map(line => line.trim()).find(line => line === "recovery-terminal-ok"), terminalTimeout);
    addTerminalSelection(id, selected);
    const input = buildInput({ ...draftStore.getState().drafts[id]!,
      text: "Answer with only the exact text of the selected terminal line, without its quote prefix." }, cli);
    const answer = await f.answer(id, input!);
    f.report.selection = { selected, answer };
    expect(answer).toContain(selected);
  } finally {
    off();
    await f.client.request("terminal.close", { terminalId });
  }
}

const gone = (pid: number) => vi.waitFor(() => expect(isProcessAlive(pid), `PID ${pid}`).toBe(false), { timeout: 10_000 });

async function persistentTerminal(f: LiveRun) {
  // The worker watches the desktop main process, whose lifetime spans server restarts.
  const owner = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  const pidFile = join(f.cwd, "terminal-pids.json");
  const program = [
    // TerminalProcesses wraps commands in PowerShell on Windows and execs them directly on POSIX.
    "require('node:fs').writeFileSync('terminal-pids.json', JSON.stringify(process.platform === 'win32' ? [process.pid, process.ppid] : [process.pid]))",
    "setInterval(()=>console.log(Date.now()),500)",
    "process.stdin.on('data', s => console.log('reply-' + s.toString().trim().toUpperCase()))",
  ].join("; ");
  const tab = { key: "recovery-clock", launchId: "clock", cwd: f.cwd, cols: 100, rows: 30 };
  const timestamps = (data: string) => stripVTControlCharacters(data).match(/\b\d{13}\b/g) ?? [];
  const programPids = (): number[] => existsSync(pidFile) ? JSON.parse(readFileSync(pidFile, "utf8")) : [];
  let workerPid: number | undefined;
  try {
    await f.connect(owner.pid);
    const { terminalId } = await f.client.request("terminal.open", { ...tab, command: [process.execPath, "-e", program] });
    workerPid = readWorker(f.dataDir)?.pid;
    if (!workerPid) throw new Error("Expected a separate terminal worker");
    let before = "";
    f.client.on("terminal.data", e => { if (e.terminalId === terminalId) before += e.data; });
    const earlier = await vi.waitUntil(() => timestamps(before)[1], terminalTimeout);
    const pids = [workerPid, ...programPids()];
    expect(pids).toHaveLength(process.platform === "win32" ? 3 : 2);
    f.report.terminal = { terminalId, pids, earlier };

    await f.restart(owner.pid);
    expect(readWorker(f.dataDir)?.pid).toBe(workerPid);
    let live = "";
    f.client.on("terminal.data", e => { if (e.terminalId === terminalId) live += e.data; });
    const restored = await f.client.request("terminal.open", { ...tab, attachId: terminalId });
    expect(restored).toMatchObject({ terminalId, exitCode: null });
    const replay = timestamps(restored.buffer);
    expect(replay).toContain(earlier);
    const latest = Number(replay.at(-1));
    await vi.waitUntil(() => timestamps(live).filter(t => Number(t) > latest).length >= 2, terminalTimeout);
    await f.client.request("terminal.write", { terminalId, data: "reattached\r" });
    await vi.waitFor(() => expect(live).toContain("reply-REATTACHED"), terminalTimeout);

    await f.stop();
    expect(pids.every(isProcessAlive)).toBe(true);
    owner.stdin.end();
    await Promise.all(pids.map(gone));
    expect(readWorker(f.dataDir)).toBeUndefined();
  } finally {
    if (!owner.stdin.writableEnded) owner.stdin.end();
    // Preserve a shutdown failure and reap any survivors before the fixture removes their cwd.
    const worker = workerPid ?? readWorker(f.dataDir)?.pid;
    const errors: unknown[] = [];
    for (const pid of [owner.pid, worker, ...programPids()]) {
      if (!pid || !isProcessAlive(pid)) continue;
      try { await gone(pid); } catch (err) {
        errors.push(err);
        killProcessTree(pid);
        try { await gone(pid); } catch (killError) { errors.push(killError); }
      }
    }
    if (errors.length) throw new AggregateError(errors, "Terminal processes survived app quit");
  }
}

describe.skipIf(process.env.TERRET_LIVE !== "1")("Worktree recovery and terminals", { timeout: 1_800_000 }, () => {
  it.each(clis)("%s continues once before its queue and holds it when disabled", cli => fixture(`${cli}-restart`, f => recovery(f, cli)));
  it.each(clis)("%s receives composer shell output on the next turn", cli => fixture(`${cli}-shell`, f => composerShell(f, cli)));
  it.each(clis)("%s runs in a named worktree at the chosen base", cli => fixture(`${cli}-worktree`, f => worktree(f, cli)));
  it.each(clis)("%s quotes a selection from a terminal tab", cli => fixture(`${cli}-selection`, f => selection(f, cli)));
  it("reattaches a running terminal after restart and reaps its processes on quit", () => fixture("terminal-restart-and-quit", persistentTerminal));
});
