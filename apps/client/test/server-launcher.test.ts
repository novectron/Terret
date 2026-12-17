import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { APP_VERSION, PROTOCOL_VERSION, STARTUP_STATUS_FILE, type DiscoveryFile } from "@terret/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { ensureServer, liveServer, prepareServerUpdate, stopServer } from "../src/main/server-launcher.ts";
import { forceExit, isAlive, launchDetached, processStart } from "../src/main/detached-launch.ts";

vi.mock("../src/main/detached-launch.ts", () => ({ forceExit: vi.fn(), isAlive: vi.fn(), launchDetached: vi.fn(), processStart: vi.fn() }));

function directory() {
  const dir = mkdtempSync(join(tmpdir(), "terret-launch-"));
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); vi.resetAllMocks(); });
  return dir;
}

async function daemon() {
  const dir = directory();
  const ws = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(ws, "listening");
  onTestFinished(() => new Promise<void>(resolve => ws.close(() => resolve())));
  const address = ws.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP address");
  const old: DiscoveryFile = { pid: 111, startedAt: "old", version: "prior", port: address.port, protocolVersion: PROTOCOL_VERSION, token: "secret" };
  const next = { ...old, version: APP_VERSION, protocolVersion: PROTOCOL_VERSION, pid: 222 };
  let current = old;
  const publish = (d: DiscoveryFile) => {
    current = d;
    writeFileSync(join(dir, "terret-server.json"), JSON.stringify(d));
  };
  const alive = new Set([old.pid, next.pid]);
  vi.mocked(isAlive).mockImplementation(pid => alive.has(pid));
  vi.mocked(launchDetached).mockImplementation(async () => { publish(next); return { pid: next.pid, startedAt: "next-instance" }; });
  vi.mocked(processStart).mockResolvedValue("old-instance");
  const requests: { method: string; params?: { protocolVersion: number; token: string } }[] = [];
  let refuseExit = false;
  ws.on("connection", socket => socket.on("message", data => {
    const call = JSON.parse(data.toString());
    requests.push(call);
    if (call.method === "server.prepareUpdate") {
      const result = call.params.stopWork ? { accepted: true } : { accepted: false, turns: 1, terminals: 2, teams: 0 };
      socket.send(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
      if (result.accepted && !refuseExit) {
        alive.delete(current.pid);
        unlinkSync(join(dir, "terret-server.json"));
      }
      return;
    }
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: call.id, result: call.method === "hello" ? { server: { ...current, dataDir: dir } } : { ok: true } }));
    if (call.method === "server.shutdown" && !refuseExit) alive.delete(current.pid);
  }));
  return { dir, old, next, publish, requests, hold: () => { refuseExit = true; }, exit: () => { alive.delete(current.pid); } };
}

it("checks active work before an update and waits for verified server exit", async () => {
  const d = await daemon();
  d.publish(d.next);
  const endpoint = await ensureServer(d.dir, "server", vi.fn());
  expect(await prepareServerUpdate(d.dir, endpoint, false)).toEqual({ accepted: false, turns: 1, teams: 0, terminals: 2 });
  expect(await prepareServerUpdate(d.dir, endpoint, true)).toEqual({ accepted: true });
  expect(forceExit).not.toHaveBeenCalled();
});

it("refuses stale update targets and never force-stops a stalled server", async () => {
  const d = await daemon();
  d.publish(d.next);
  const endpoint = await ensureServer(d.dir, "server", vi.fn());
  await expect(prepareServerUpdate(d.dir, { ...endpoint, token: "stale" }, true)).rejects.toThrow("changed");
  expect(d.requests.map(r => r.method)).toEqual(["hello"]);
  d.hold();
  let clock = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => clock += 31_000);
  await expect(prepareServerUpdate(d.dir, endpoint, true)).rejects.toThrow("still running");
  expect(forceExit).not.toHaveBeenCalled();
});

it.each([PROTOCOL_VERSION, PROTOCOL_VERSION + 2])("replaces a different build using its advertised protocol %i", async protocol => {
  const d = await daemon(), notice = vi.fn();
  d.old.protocolVersion = protocol;
  d.publish(d.old);
  expect(await ensureServer(d.dir, "server", notice)).toMatchObject({ pid: d.next.pid });
  expect(d.requests.map(request => request.method)).toEqual(["hello", "hello", "server.shutdown", "hello"]);
  expect(d.requests[0]?.params).toMatchObject({ protocolVersion: protocol, token: d.old.token });
  expect(notice).toHaveBeenCalledWith("prior", "clean");
});

it("attaches directly to the same build", async () => {
  const d = await daemon();
  d.publish(d.next);
  expect(await ensureServer(d.dir, "server", vi.fn())).toMatchObject({ pid: d.next.pid });
  expect(launchDetached).not.toHaveBeenCalled();
});

it.each([
  { version: APP_VERSION + "-other", protocolVersion: PROTOCOL_VERSION },
  { version: APP_VERSION, protocolVersion: PROTOCOL_VERSION + 1 },
])("shuts down its authenticated child when the build differs (%j)", async mismatch => {
  const d = await daemon();
  d.exit();
  Object.assign(d.next, mismatch);
  await expect(ensureServer(d.dir, "server", vi.fn())).rejects.toThrow(
    `Terret desktop ${APP_VERSION} (protocol ${PROTOCOL_VERSION}) cannot connect to server ${mismatch.version} (protocol ${mismatch.protocolVersion}).`);
  expect(d.requests.map(request => request.method)).toEqual(["hello", "hello", "server.shutdown"]);
  expect(forceExit).not.toHaveBeenCalled();
});

it("names the launched build and its migration failure when its version differs", async () => {
  const dir = directory(), version = APP_VERSION + "-migration-test";
  vi.mocked(isAlive).mockReturnValue(false);
  vi.mocked(launchDetached).mockResolvedValue({ pid: 222 });
  writeFileSync(join(dir, STARTUP_STATUS_FILE), JSON.stringify({ pid: 222, version, code: 5, error: "Injected migration failure" }));
  await expect(ensureServer(dir, "server", vi.fn())).rejects.toThrow(version + ": Injected migration failure");
});

it("only observes in tray mode, even across a version or protocol mismatch", async () => {
  const d = await daemon(), notice = vi.fn();
  await expect(ensureServer(d.dir, "server", notice, true)).rejects.toThrow("no longer running");
  d.old.protocolVersion++;
  d.publish(d.old);
  expect(await ensureServer(d.dir, "server", notice, true)).toMatchObject({
    pid: d.old.pid, protocolVersion: d.old.protocolVersion,
  });
  expect(d.requests.map(request => request.method)).toEqual(["hello"]);
  expect(launchDetached).not.toHaveBeenCalled();
  expect(notice).not.toHaveBeenCalled();
});

it("ends the authenticated PID if shutdown stalls and waits for exit", async () => {
  const d = await daemon();
  d.hold();
  vi.mocked(forceExit).mockImplementation(async () => { d.exit(); return true; });
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now += 5000);
  expect(await stopServer(d.old, d.dir)).toBe("forced");
  expect(forceExit).toHaveBeenCalledExactlyOnceWith({ pid: d.old.pid, startedAt: "old-instance" });
});

it("refuses to signal a process when discovery and hello disagree", async () => {
  const d = await daemon();
  await expect(stopServer({ ...d.old, startedAt: "stale" }, d.dir)).rejects.toThrow("server changed");
  expect(forceExit).not.toHaveBeenCalled();
  expect(d.requests.map(request => request.method)).toEqual(["hello"]);
});

it("surfaces the error from this launch after the process exits", async () => {
  const dir = directory();
  vi.mocked(isAlive).mockReturnValue(false);
  vi.mocked(launchDetached).mockResolvedValue({ pid: 111 });
  writeFileSync(join(dir, STARTUP_STATUS_FILE), JSON.stringify({ pid: 111, version: APP_VERSION, code: 1, error: "EADDRINUSE" }));
  await expect(ensureServer(dir, "server", vi.fn())).rejects.toThrow(/^EADDRINUSE$/);
});

it("reports a crash without picking up the status from a previous launch", async () => {
  const dir = directory();
  vi.mocked(isAlive).mockReturnValue(false);
  vi.mocked(launchDetached).mockResolvedValue({ pid: 222 });
  writeFileSync(join(dir, STARTUP_STATUS_FILE), JSON.stringify({ pid: 111, version: APP_VERSION, code: 4, error: "stale refusal" }));
  await expect(ensureServer(dir, "server", vi.fn())).rejects.toThrow("exited during startup");
});

it("ends the child it launched if readiness times out", async () => {
  const dir = directory();
  let clock = 0;
  vi.mocked(isAlive).mockReturnValue(true);
  vi.mocked(launchDetached).mockResolvedValue({ pid: 222, startedAt: "next-instance" });
  vi.spyOn(Date, "now").mockImplementation(() => clock += 200_000);
  vi.mocked(forceExit).mockResolvedValue(true);
  await expect(ensureServer(dir, "server", vi.fn())).rejects.toThrow("Timed out");
  expect(forceExit).toHaveBeenCalledExactlyOnceWith({ pid: 222, startedAt: "next-instance" });
});

it("does not force an unverified PID to exit after a startup timeout", async () => {
  const dir = directory();
  vi.mocked(isAlive).mockReturnValue(true);
  vi.mocked(launchDetached).mockResolvedValue({ pid: 222 });
  let clock = 0;
  vi.spyOn(Date, "now").mockImplementation(() => clock += 200_000);
  await expect(ensureServer(dir, "server", vi.fn())).rejects.toThrow("Timed out");
  expect(forceExit).not.toHaveBeenCalled();
});

it("treats discovery copied from another data folder as stale before attaching or stopping", async () => {
  const a = await daemon(), b = directory();
  a.publish(a.next);
  writeFileSync(join(b, "terret-server.json"), JSON.stringify(a.next));
  expect(await liveServer(b)).toBeUndefined();
  await expect(ensureServer(b, "server", vi.fn(), true)).rejects.toThrow("no longer running");
  await expect(stopServer(a.next, b)).rejects.toThrow();
  expect(a.requests.every(request => request.method === "hello")).toBe(true);
});
