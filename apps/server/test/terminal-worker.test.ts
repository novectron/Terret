import { fork, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Item } from "@terret/protocol";
import { TerretClient } from "@terret/client-sdk";
import { killProcessTree } from "@terret/platform";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { isProcessAlive, readDiscovery, readWorker, workerLockPath, workerPath } from "../src/discovery.ts";
import { shutdownTerminalsForUpdate } from "../src/update-shutdown.ts";
import { silentLogger } from "../src/log.ts";
import { TerretServer } from "../src/server.ts";
import { WorkerConnection, workerScript } from "../src/terminal-worker-client.ts";
import { FakeHarness } from "./fake-harness.ts";

const gone = (pid: number) => vi.waitFor(() => expect(isProcessAlive(pid)).toBe(false), { timeout: 10_000 });

function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), "mgr-worker-"));
  const log = { ...silentLogger, warn: vi.fn() };
  const clients: TerretClient[] = [], servers: TerretServer[] = [], children: ChildProcess[] = [];
  const workers = new Set<number>();
  // The worker watches this process exactly as it watches the Electron main process in the app.
  const owner = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  const processFile = join(dataDir, "program.json");
  const program = [
    "const fs = require('node:fs');",
    "fs.writeFileSync('program.json', JSON.stringify(process.platform === 'win32' ? [process.pid, process.ppid] : [process.pid]));",
    "console.log('program ready');",
    "const timer = setInterval(() => { if (fs.existsSync('release')) {",
    "  clearInterval(timer); console.log('output while disconnected'); fs.writeFileSync('printed', 'yes');",
    "} }, 25);",
    "process.stdin.on('data', data => console.log('reply ' + data.toString().trim().toUpperCase()));",
  ].join(" ");
  const tab = { key: "tab", launchId: "launch", cols: 100, rows: 30, cwd: dataDir };
  const programPids = () => existsSync(processFile) ? JSON.parse(readFileSync(processFile, "utf8")) as number[] : [];
  function worker() {
    const endpoint = readWorker(dataDir);
    if (!endpoint) throw new Error("Worker did not publish its pipe");
    workers.add(endpoint.pid);
    return endpoint;
  }
  async function connect(port: number, token: string) {
    const client = new TerretClient({ url: `ws://127.0.0.1:${port}`, token,
      client: { kind: "desktop", name: "terminal test", terretPid: owner.pid } });
    clients.push(client);
    await client.connect();
    return client;
  }
  async function server(script?: string, persistedHarness?: FakeHarness) {
    const server = new TerretServer({ dataDir, ephemeral: !persistedHarness, terminalWorkerScript: script, logger: log, harnesses: [persistedHarness ?? new FakeHarness()] });
    servers.push(server);
    await server.start();
    return { server, client: await connect(server.port, server.token) };
  }
  async function daemon() {
    const child = fork(join(import.meta.dirname, "fixtures/terminal-server.ts"), [dataDir], {
      execArgv: ["--experimental-strip-types"], stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,
    });
    children.push(child);
    await vi.waitFor(() => expect(readDiscovery(dataDir)?.pid).toBe(child.pid), { timeout: 10_000 });
    const { port, token } = readDiscovery(dataDir)!;
    return { child, client: await connect(port, token) };
  }
  async function openProgram(client: TerretClient) {
    const params = { ...tab, command: [process.execPath, "-e", program] };
    const result = await client.request("terminal.open", params);
    await vi.waitFor(() => expect(existsSync(processFile)).toBe(true), { timeout: 15_000 });
    return result;
  }
  onTestFinished(async () => {
    const endpoint = readWorker(dataDir);
    if (endpoint) workers.add(endpoint.pid);
    for (const client of clients) client.close();
    owner.stdin.end();
    for (const child of children) if (child.connected) child.disconnect();
    await Promise.all(servers.map(server => server.stop("test finished")));
    // Reap even a failed test's processes before removing its data folder.
    const pids = [...workers, ...children.map(c => c.pid!), owner.pid!, ...programPids()];
    await Promise.all([...new Set(pids)].map(async pid => {
      try { await gone(pid); }
      catch (err) { killProcessTree(pid); await gone(pid); throw err; }
    }));
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { dataDir, log, owner, children, worker, tab, server, daemon, programPids, openProgram };
}

describe("terminal worker", { timeout: 35_000 }, () => {
  it("blocks installation until confirmed and waits for the worker, shell, child and server to exit", async () => {
    const f = fixture(), { child, client } = await f.daemon();
    await f.openProgram(client);
    const worker = f.worker();
    const pids = [worker.pid, ...f.programPids()];
    expect(await client.request("server.prepareUpdate", { stopWork: false }))
      .toEqual({ accepted: false, turns: 0, teams: 0, terminals: 1 });
    for (const pid of pids) expect(isProcessAlive(pid)).toBe(true);
    expect(await client.request("server.prepareUpdate", { stopWork: true })).toEqual({ accepted: true });
    expect(isProcessAlive(worker.pid)).toBe(false);
    await Promise.all([child.pid!, ...pids].map(gone));
    expect(readDiscovery(f.dataDir)).toBeUndefined();
    expect(existsSync(workerPath(f.dataDir))).toBe(false);
    expect(existsSync(workerLockPath(f.dataDir))).toBe(false);
    expect(isProcessAlive(f.owner.pid!)).toBe(true);
  });

  it.each(["empty", "retained"])("stops a worker with an %s tab inventory without prompting", async mode => {
    const f = fixture(), { client, child } = await f.daemon();
    const exited = vi.fn();
    client.on("terminal.exit", exited);
    const { terminalId } = await client.request("terminal.open", { ...f.tab, command: [process.execPath, "-e", "process.exit(0)"] });
    const worker = f.worker();
    await vi.waitFor(() => expect(exited).toHaveBeenCalled(), { timeout: 10000 });
    if (mode === "empty") await client.request("terminal.close", { terminalId });
    expect(await client.request("server.prepareUpdate", { stopWork: false })).toEqual({ accepted: true });
    expect(isProcessAlive(worker.pid)).toBe(false);
    expect(existsSync(workerLockPath(f.dataDir))).toBe(false);
    await gone(child.pid!);
  });

  it("refuses stale discovery and a shutdown that misses active terminals", async () => {
    const f = fixture(), { client, server } = await f.server();
    await f.openProgram(client);
    const worker = f.worker();
    const other = await WorkerConnection.connect(worker, () => {}, () => {});
    try {
      await expect(other.execute({ op: "shutdown", active: [], pid: worker.pid })).rejects.toThrow("inventory changed");
      writeFileSync(workerPath(f.dataDir), JSON.stringify({ ...worker, token: "stale" }));
      await expect(shutdownTerminalsForUpdate(server.terminals)).rejects.toThrow("reconnect");
      for (const pid of [worker.pid, ...f.programPids()]) expect(isProcessAlive(pid)).toBe(true);
    } finally {
      writeFileSync(workerPath(f.dataDir), JSON.stringify(worker));
      other.disconnect();
    }
  });

  it.each(["shutdown", "crash"])("reattaches to a running program after server %s, including output produced with no server", async mode => {
    const f = fixture(), first = await f.daemon();
    expect(readWorker(f.dataDir)).toBeUndefined();
    const tab = await f.openProgram(first.client), worker = f.worker();
    if (mode === "crash") first.child.kill("SIGKILL");
    else await first.client.request("server.shutdown");
    await gone(first.child.pid!);
    writeFileSync(join(f.dataDir, "release"), "");
    await vi.waitFor(() => expect(existsSync(join(f.dataDir, "printed"))).toBe(true));
    const next = await f.daemon();
    let live = "";
    next.client.on("terminal.data", e => { if (e.terminalId === tab.terminalId) live += e.data; });
    const restored = await next.client.request("terminal.open", { ...f.tab, attachId: tab.terminalId });
    expect(restored).toMatchObject({ terminalId: tab.terminalId, exitCode: null });
    expect(restored.buffer).toContain("program ready");
    expect(restored.buffer).toContain("output while disconnected");
    expect(f.worker()).toEqual(worker);
    await next.client.request("terminal.write", { terminalId: tab.terminalId, data: "reattached\r" });
    await vi.waitFor(() => expect(live).toContain("reply REATTACHED"));
  });

  it.each([true, false])("catches up a resumed CLI with the server online at exit: %s", async online => {
    const goalHarness = () => Object.assign(new FakeHarness("codex"), {
      readNativeGoal: vi.fn(async () => null),
      resumeCommand: () => ({ executable: process.execPath, argv: ["codex", "-e",
        "if (!process.execArgv.includes('--no-warnings')) process.exit(17);" +
        "setInterval(() => { if (require('fs').existsSync('release')) process.exit(7) }, 25)"], differences: [] }),
    });
    const f = fixture(), harness = goalHarness();
    const first = await f.server(undefined, harness);
    const session = await first.client.request("session.create", { harness: "codex", draft: { mode: "ask" },
      input: [{ type: "text", text: "first" }] });
    const ref = { sessionId: session.id, nativeId: harness.sessions[0]!.nativeId };
    const params = { ...f.tab, key: "resume:" + session.id };
    const preview = () => first.client.request("session.cliResumeCommand", ref);
    const { policyVersion: stale, cwd } = await preview();
    await first.client.request("settings.set", { agents: { codex: { extraArgs: "--no-warnings" } } });
    const open = (policyVersion: string, extra?: { command?: string[] }) => first.client.request("terminal.open", { ...params, cwd,
      launch: { purpose: "conversation", owner: { sessionId: ref.sessionId }, nativeId: ref.nativeId, policyVersion },
      ...extra });
    await expect(open(stale, { command: [process.execPath, "-e", "process.exit(19)"] })).rejects.toThrow("Invalid params");
    await expect(open(stale)).rejects.toThrow("permissions changed");
    const { terminalId } = await open((await preview()).policyVersion);
    expect(harness.sessions[0]!.closed).toBe(true);
    await first.server.stop();
    const reply: Item = { kind: "assistant_message", id: "cli-reply", turnId: "cli-turn", text: "from CLI",
      status: "completed", startedAt: 1, completedAt: 2 };
    const nextHarness = goalHarness();
    const read = vi.spyOn(nextHarness.history, "read").mockResolvedValue({ items: [reply] });
    const release = () => writeFileSync(join(cwd, "release"), "");
    if (!online) {
      const exited = vi.fn();
      const worker = await WorkerConnection.connect(f.worker(), e => { if (e.type === "exit") exited(e); }, () => {});
      try {
        release();
        await vi.waitFor(() => expect(exited).toHaveBeenCalledWith({ type: "exit", terminalId, exitCode: 7 }), { timeout: 10000 });
      } finally { worker.disconnect(); }
    }
    const next = await f.server(undefined, nextHarness);
    if (online) {
      expect(await next.client.request("terminal.open", { ...params, attachOnly: true, attachId: terminalId })).toMatchObject({ terminalId, exitCode: null });
      await expect(next.client.request("session.updateGoal", { sessionId: session.id, patch: null })).rejects.toThrow("Close the CLI");
      await next.client.request("terminal.detach", { key: params.key });
      const endpoint = f.worker();
      const connection = vi.spyOn(WorkerConnection, "acquire");
      try {
        // Cut the manager's transport while the worker still owns the conversation.
        vi.spyOn(WorkerConnection.prototype, "execute").mockImplementationOnce(function (this: WorkerConnection) {
          this.disconnect();
          return Promise.reject(new Error("disconnected for test"));
        });
        await expect(next.client.request("terminal.resize", { terminalId, cols: 90, rows: 30 })).rejects.toThrow("disconnected");
        await vi.waitFor(() => expect(f.log.warn).toHaveBeenCalledWith("terminal worker disconnected"));
        expect((await next.client.request("session.subscribe", { sessionId: session.id })).view.cliAttached).toBe(true);
        await expect(next.client.request("session.updateGoal", { sessionId: session.id, patch: null })).rejects.toThrow("Close the CLI");
        await vi.waitFor(() => expect(connection).toHaveBeenCalled());
        expect(f.worker()).toEqual(endpoint);
      } finally {
        connection.mockRestore();
        vi.mocked(WorkerConnection.prototype.execute).mockRestore();
      }
      release();
    }
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce(), { timeout: 10000 });
    const final = await next.client.request("terminal.open", { ...params, attachId: terminalId });
    expect(final).toMatchObject({ terminalId, exitCode: 7 });
    const snapshot = await next.client.request("session.subscribe", { sessionId: session.id });
    expect(snapshot.view.items.filter(item => item.id === reply.id)).toEqual([reply]);
    expect(snapshot.view.cliAttached).toBeUndefined();
    expect(nextHarness.resumed).toEqual([]);
  });

  it("ends the worker, shell and child program when the Terret quits with its server down", async () => {
    const f = fixture(), { server, client } = await f.server();
    await f.openProgram(client);
    const { pid } = f.worker(), pids = f.programPids();
    await server.stop("server restart");
    expect(isProcessAlive(pid)).toBe(true);
    f.owner.stdin.end();
    await Promise.all([pid, ...pids].map(gone));
    expect(readWorker(f.dataDir)).toBeUndefined();
  });

  it("retains the final screen when a program exits while its server is down", async () => {
    const f = fixture(), { server, client } = await f.server();
    const program = "const fs = require('node:fs'); setInterval(() => { if (fs.existsSync('release')) {" +
      "console.log('finished offline'); fs.writeFileSync('printed', 'yes'); process.exit(7); } }, 25)";
    const params = { ...f.tab, command: [process.execPath, "-e", program] };
    const tab = await client.request("terminal.open", params);
    await server.stop();
    writeFileSync(join(f.dataDir, "release"), "");
    await vi.waitFor(() => expect(existsSync(join(f.dataDir, "printed"))).toBe(true), { timeout: 8000 });
    await delay(3200);
    const next = await f.server();
    expect(await next.client.request("terminal.open", { ...params, attachId: tab.terminalId })).toMatchObject({
      terminalId: tab.terminalId, exitCode: 7, buffer: expect.stringContaining("finished offline"),
    });
  });

  it("resolves simultaneous opens from two servers to one worker and one shell per key", async () => {
    const f = fixture(), a = await f.server(), b = await f.server();
    const [first, second] = await Promise.all([a.client.request("terminal.open", f.tab), b.client.request("terminal.open", f.tab)]);
    expect(first.terminalId).toBe(second.terminalId);
    const endpoint = f.worker();
    const contender = spawn(process.execPath, ["--experimental-strip-types", workerScript, f.dataDir], { stdio: "ignore", windowsHide: true });
    f.children.push(contender);
    await vi.waitFor(() => expect(contender.exitCode).toBe(3), { timeout: 6000 });
    expect(f.worker()).toEqual(endpoint);
  });

  it("rejects an invalid token before disclosing any terminal state", async () => {
    const f = fixture(), { client } = await f.server();
    const original = await client.request("terminal.open", f.tab), event = vi.fn();
    await expect(WorkerConnection.connect({ ...f.worker(), token: "invalid" }, event, () => {})).rejects.toThrow("401");
    expect(event).not.toHaveBeenCalled();
    expect((await client.request("terminal.open", f.tab)).terminalId).toBe(original.terminalId);
  });

  it.each(["timeout", "401"])("re-reads discovery after a handshake %s and recovers the live shell", async failure => {
    const f = fixture(), first = await f.server();
    const tab = await f.openProgram(first.client), endpoint = f.worker();
    await first.server.stop();
    const pipe = endpoint.pipe + "-retry";
    const retiring = createServer((_req, res) => {
      writeFileSync(workerPath(f.dataDir), JSON.stringify(endpoint));
      if (failure === "401") res.writeHead(401).end();
    });
    await new Promise<void>((resolve, reject) => retiring.once("error", reject).listen(pipe, resolve));
    try {
      writeFileSync(workerPath(f.dataDir), JSON.stringify({ ...endpoint, pipe, token: "retiring" }));
      const next = await f.server();
      const restored = await next.client.request("terminal.open", { ...f.tab, attachId: tab.terminalId });
      expect(restored).toMatchObject({ terminalId: tab.terminalId, exitCode: null, buffer: expect.stringContaining("program ready") });
      expect(f.worker()).toEqual(endpoint);
    } finally {
      retiring.closeAllConnections();
      await new Promise<void>(resolve => retiring.close(() => resolve()));
    }
  });

  it("leaves an unreachable lock holder and its shells running", async () => {
    const f = fixture(), first = await f.server(undefined, new FakeHarness());
    const { id } = await first.client.request("session.create", { harness: "fake", draft: {}, input: [{ type: "text", text: "Saved chat" }] });
    const tab = await f.openProgram(first.client), endpoint = f.worker(), pids = f.programPids();
    await first.server.stop();
    const discovery = workerPath(f.dataDir);
    writeFileSync(discovery, JSON.stringify({ ...endpoint, pid: f.owner.pid, pipe: endpoint.pipe + "-gone" }));
    try {
      const next = await f.server(undefined, new FakeHarness());
      await expect(next.client.request("session.send", { sessionId: id, input: [{ type: "text", text: "Blocked" }] }))
        .rejects.toThrow("reconnect to the terminal worker");
      await expect(next.client.request("terminal.open", { ...f.tab, attachId: tab.terminalId })).rejects.toThrow("connect to the terminal worker");
      for (const pid of [endpoint.pid, f.owner.pid!, ...pids]) expect(isProcessAlive(pid)).toBe(true);
      writeFileSync(discovery, JSON.stringify(endpoint));
      expect(await next.client.request("terminal.open", { ...f.tab, attachId: tab.terminalId })).toMatchObject({
        terminalId: tab.terminalId, exitCode: null,
      });
    } finally { writeFileSync(discovery, JSON.stringify(endpoint)); }
  });

  it("rejects a missing worker without launching a shell and allows a retry", async () => {
    const f = fixture(), { client, server } = await f.server(join(f.dataDir, "missing-worker.mjs"));
    await expect(f.openProgram(client)).rejects.toThrow("connect to the terminal worker");
    expect(f.programPids()).toEqual([]);
    expect(server.terminals.active()).toEqual([]);
    expect(readWorker(f.dataDir)).toBeUndefined();
    await server.stop();
    const next = await f.server();
    expect((await f.openProgram(next.client)).exitCode).toBeNull();
  });

  it("reports lost shells to visible and hidden tabs after confirming the worker is gone", async () => {
    const f = fixture(), { client } = await f.server();
    const visible = await f.openProgram(client);
    const hidden = await client.request("terminal.open", { ...f.tab, key: "hidden" });
    await client.request("terminal.detach", { key: "hidden" });
    const exit = vi.fn();
    client.on("terminal.exit", exit);
    const old = f.worker();
    const tabIds: string[] = [];
    const observer = await WorkerConnection.connect(old, event => {
      if (event.type === "tab") tabIds.push(event.tab.terminalId);
    }, () => {});
    observer.disconnect();
    process.kill(old.pid, "SIGKILL");
    await gone(old.pid);
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith({ terminalId: visible.terminalId, exitCode: 1 }), { timeout: 10_000 });
    expect(exit).not.toHaveBeenCalledWith(expect.objectContaining({ terminalId: hidden.terminalId }));
    const lost = await client.request("terminal.open", { ...f.tab, key: "hidden" });
    expect(lost).toMatchObject({ terminalId: hidden.terminalId, exitCode: 1, buffer: expect.stringContaining("process has ended") });
    expect(f.worker().pid).not.toBe(old.pid);
    await client.request("terminal.closeTab", { key: "hidden" });
    const fresh = await client.request("terminal.open", { ...f.tab, key: "hidden" });
    expect(fresh.exitCode).toBeNull();
    expect(fresh.terminalId).not.toBe(hidden.terminalId);
    expect(tabIds).toHaveLength(2);
    await Promise.all(f.programPids().map(gone));
  });

  it("exits after its idle grace only once the last server disconnects", async () => {
    const f = fixture(), { server, client } = await f.server();
    // The tab can be closed before the worker has even finished launching.
    await Promise.all([client.request("terminal.open", f.tab), client.request("terminal.closeTab", { key: f.tab.key })]);
    expect(server.terminals.active()).toEqual([]);
    const worker = f.worker();
    await delay(3200);
    expect(isProcessAlive(worker.pid)).toBe(true);
    await server.stop();
    expect(isProcessAlive(worker.pid)).toBe(true);
    await gone(worker.pid);
  });
});
