import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { WebSocket } from "ws";
import { TerretClient } from "@terret/client-sdk";
import { ErrorCode, PROTOCOL_VERSION, RpcError, type ClientKind, type Settings } from "@terret/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readDiscovery } from "../src/discovery.ts";
import { FakeHarness } from "./fake-harness.ts";
import { Schedules } from "../src/schedules.ts";
import { Lifecycle } from "../src/lifecycle.ts";
import { AlreadyRunningError, TerretServer } from "../src/server.ts";

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "terret-server-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

async function startServer(opts: Partial<ConstructorParameters<typeof TerretServer>[0]> = {}) {
  const server = new TerretServer({ dataDir: opts.dataDir ?? tempDir(), ephemeral: !opts.dataDir, ...opts });
  await server.start();
  cleanups.push(() => server.stop("test cleanup"));
  return server;
}

async function connect(server: TerretServer, token = server.token, kind: ClientKind = "test") {
  const client = new TerretClient({
    url: `ws://127.0.0.1:${server.port}`,
    token,
    client: { kind, name: "vitest" },
  });
  cleanups.push(() => client.close());
  const hello = await client.connect();
  return { client, hello };
}

describe("TerretServer", () => {
  it("sweeps checkpoints on startup and daily until the server stops", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const server = new TerretServer({ dataDir: tempDir(), ephemeral: true });
    const sweep = vi.spyOn(server.sessions.retention, "sweep");
    try {
      await server.start();
      server.teams.stopClock();
      expect(sweep).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(86_400_000);
      expect(sweep).toHaveBeenCalledTimes(2);
      await server.stop("test");
      await vi.advanceTimersByTimeAsync(86_400_000);
      expect(sweep).toHaveBeenCalledTimes(2);
    } finally {
      await server.stop("test");
      vi.useRealTimers();
    }
  });

  it("rejects hello on a socket accepted before shutdown", async () => {
    const server = await startServer();
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}`);
    await once(socket, "open");
    const entered = gate(), release = gate();
    vi.spyOn(Schedules.prototype, "stop").mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
    });
    const stopped = server.stop("test");
    try {
      await entered.promise;
      const response = once(socket, "message");
      socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hello",
        params: { token: server.token, protocolVersion: PROTOCOL_VERSION, client: { kind: "test", name: "late hello" } } }));
      const [data] = await response;
      expect(JSON.parse(String(data))).toMatchObject({ id: 1, error: { code: ErrorCode.Conflict, message: "The server is stopping" } });
    } finally {
      socket.close();
      release.resolve();
      await stopped;
    }
  });

  it("authenticates with hello and serves settings", async () => {
    const server = await startServer();
    const { client, hello } = await connect(server);
    expect(hello.server.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(hello.settings.server.onLastClientDisconnect).toBe("keep-running");

    const changed = new Promise<Settings>((r) => client.on("settings.changed", r));
    const updated = await client.request("settings.set", { server: { onLastClientDisconnect: "stop-when-idle" } });
    expect(updated.server.onLastClientDisconnect).toBe("stop-when-idle");
    expect(updated.appearance.theme).toBe("system");
    expect((await changed).server.onLastClientDisconnect).toBe("stop-when-idle");
    expect((await connect(server)).hello.settings.server.onLastClientDisconnect).toBe("stop-when-idle");
  });

  it("searches files only in an added folder", async () => {
    const { client } = await connect(await startServer());
    const cwd = tempDir();
    writeFileSync(join(cwd, "example.txt"), "example");
    const search = { cwd, query: "example", limit: 5 };
    await expect(client.request("files.search", search)).rejects.toMatchObject({ code: ErrorCode.Conflict });
    await client.request("project.add", { path: cwd });
    await expect(client.request("files.search", search)).resolves.toMatchObject([{ relative: "example.txt" }]);
  });

  it("rejects a wrong token", async () => {
    const server = await startServer();
    await expect(connect(server, "nope")).rejects.toMatchObject({ code: ErrorCode.Unauthorized });
  });

  it("rejects invalid params", async () => {
    const server = await startServer();
    const { client } = await connect(server);
    const err = await client
      .request("settings.set", { server: { onLastClientDisconnect: "sometimes" as never } })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RpcError);
    expect((err as RpcError).code).toBe(ErrorCode.InvalidParams);
  });

  it("writes discovery, refuses a second server on the same data dir, and cleans up", async () => {
    const dataDir = tempDir();
    const server = new TerretServer({ dataDir });
    await server.start();
    const disc = readDiscovery(dataDir);
    expect(disc).toMatchObject({ pid: process.pid, port: server.port, token: server.token });

    // Both instances share a PID here. Only the exclusive lock distinguishes them.
    rmSync(join(dataDir, "terret-server.json"));
    const second = new TerretServer({ dataDir });
    await expect(second.start()).rejects.toBeInstanceOf(AlreadyRunningError);

    expect(existsSync(join(dataDir, "backups"))).toBe(false);
    await server.stop("done");
    expect(readDiscovery(dataDir)).toBeUndefined();
  });

  it("stops after the last client leaves when policy is 'stop'", async () => {
    const onStopped = vi.fn();
    const server = await startServer({ lastClientGraceMs: 20, onStopped });
    const { client } = await connect(server);
    await client.request("settings.set", { server: { onLastClientDisconnect: "stop" } });
    client.close();
    await vi.waitFor(() => expect(onStopped).toHaveBeenCalled(), { timeout: 2000 });
  });

  it("lets the tray observe a last-window shutdown without keeping the server alive", async () => {
    const server = await startServer({ lastClientGraceMs: 20 });
    const { client } = await connect(server);
    const { client: tray } = await connect(server, server.token, "tray");
    await client.request("settings.set", { server: { onLastClientDisconnect: "stop" } });
    const stopped = new Promise(resolve => tray.on("server.stopping", resolve));
    client.close();
    await expect(stopped).resolves.toEqual({});
  });

  it("waits for a real window close if only the tray has attached during startup", async () => {
    const onStopped = vi.fn();
    const dataDir = tempDir();
    const next = await startServer({ dataDir });
    // Persist the last-window policy before opening the server that the tray will observe.
    const setup = await connect(next);
    await setup.client.request("settings.set", { server: { onLastClientDisconnect: "stop" } });
    await next.stop();
    const restarted = await startServer({ dataDir, lastClientGraceMs: 15, onStopped });
    const { client: tray } = await connect(restarted, restarted.token, "tray");
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(onStopped).not.toHaveBeenCalled();
    await tray.request("desktop.windowClosed");
    await vi.waitFor(() => expect(onStopped).toHaveBeenCalledOnce());
  });

  it("keeps running after the last client leaves by default", async () => {
    const onStopped = vi.fn();
    const server = await startServer({ lastClientGraceMs: 20, onStopped });
    const { client } = await connect(server);
    client.close();
    await new Promise((r) => setTimeout(r, 100));
    expect(onStopped).not.toHaveBeenCalled();
    await connect(server);
  });
});

describe("Lifecycle", () => {
  it("waits for idle under stop-when-idle", async () => {
    let idle = false;
    const shutdown = vi.fn();
    const lc = new Lifecycle({ policy: () => "stop-when-idle", isIdle: () => idle, shutdown, graceMs: 5 });
    lc.clientConnected();
    lc.clientDisconnected();
    await new Promise((r) => setTimeout(r, 30));
    expect(shutdown).not.toHaveBeenCalled();
    idle = true;
    lc.evaluate();
    await vi.waitFor(() => expect(shutdown).toHaveBeenCalledOnce());
  });

  it("cancels a pending stop when a client reconnects within the grace period", async () => {
    const shutdown = vi.fn();
    const lc = new Lifecycle({ policy: () => "stop", isIdle: () => true, shutdown, graceMs: 30 });
    lc.clientConnected();
    lc.clientDisconnected();
    lc.clientConnected();
    await new Promise((r) => setTimeout(r, 60));
    expect(shutdown).not.toHaveBeenCalled();
  });
});

it("rejects new requests once shutdown begins and releases the data lock after a failed step", async () => {
  const dataDir = tempDir();
  const error = vi.fn();
  const server = await startServer({ dataDir, logger: { info() {}, warn() {}, error } });
  const { client } = await connect(server);
  const entered = gate(), release = gate();
  vi.spyOn(server.terminals, "disconnect").mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
    throw new Error("terminal cleanup failed");
  });
  const stopping = server.stop();
  try {
    await entered.promise;
    const rejected = expect(client.request("settings.set", { conversations: { autoTitle: false } })).rejects.toThrow();
    release.resolve();
    await rejected;
  } finally { release.resolve(); await stopping; }
  expect(error).toHaveBeenCalledWith("server shutdown step failed", expect.objectContaining({ step: "terminals" }));
  expect(readDiscovery(dataDir)).toBeUndefined();
  const replacement = await startServer({ dataDir });
  expect((await connect(replacement)).hello.settings.conversations.autoTitle).toBe(true);
});

it("continues shutdown when an adapter rejects close and leaves its stream open", async () => {
  const harness = new FakeHarness();
  const error = vi.fn();
  const server = await startServer({ harnesses: [harness], logger: { info() {}, warn() {}, error } });
  const { client } = await connect(server);
  await client.request("session.create", { harness: "fake", draft: {} });
  const live = harness.sessions[0]!;
  vi.spyOn(live, "close").mockRejectedValueOnce(new Error("adapter close failed"));
  await server.stop();
  expect(error).toHaveBeenCalledWith("session shutdown step failed", { err: "Error: adapter close failed" });
  await live.close();
});

it("waits for an accepted slow launch before stopping when idle", async () => {
  const harness = new FakeHarness();
  const start = harness.createSession.bind(harness);
  const dispatch = gate(), release = gate();
  vi.spyOn(harness, "createSession").mockImplementationOnce(async config => {
    dispatch.resolve();
    await release.promise;
    return start(config);
  });
  const onStopped = vi.fn();
  const server = await startServer({ lastClientGraceMs: 20, harnesses: [harness], onStopped });
  const { client } = await connect(server);
  await client.request("settings.set", { server: { onLastClientDisconnect: "stop-when-idle" } });
  const creating = client.request("session.create", { harness: "fake", draft: {} }).catch(() => undefined);
  await dispatch.promise;
  try {
    client.close();
    await vi.waitFor(() => expect(server["lifecycle"].clientCount).toBe(0));
    expect(server.sessions.lifecycle.isIdle()).toBe(false);
    expect(onStopped).not.toHaveBeenCalled();
  } finally { release.resolve(); }
  await creating;
  await vi.waitFor(() => expect(onStopped).toHaveBeenCalledOnce());
});
