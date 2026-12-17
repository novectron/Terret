import { existsSync, readFileSync, realpathSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { TerretClient } from "@terret/client-sdk";
import { join, relative } from "node:path";
import { APP_VERSION, DISCOVERY_FILE_NAME, DiscoveryFile, Methods, PROTOCOL_VERSION, StartupStatus, STARTUP_STATUS_FILE } from "@terret/protocol";
import { forceExit, isAlive, launchDetached, processStart } from "./detached-launch.ts";
import type { Endpoint } from "../shared/bridge.ts";

function readDiscovery(dataDir: string): DiscoveryFile | undefined {
  const file = join(dataDir, DISCOVERY_FILE_NAME);
  if (!existsSync(file)) return undefined;
  try {
    return DiscoveryFile.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return undefined;
  }
}

export async function liveServer(dataDir: string): Promise<DiscoveryFile | undefined> {
  const d = readDiscovery(dataDir);
  if (!d || !isAlive(d.pid)) return undefined;
  const client = await connectOwner(d, dataDir).catch(() => undefined);
  if (!client) return undefined;
  client.close();
  return d;
}

type ServerEndpoint = Endpoint & Pick<DiscoveryFile, "version" | "protocolVersion">;
const toEndpoint = (d: DiscoveryFile): ServerEndpoint => ({
  url: `ws://127.0.0.1:${d.port}`,
  token: d.token,
  pid: d.pid,
  version: d.version,
  protocolVersion: d.protocolVersion,
  terretPid: process.pid,
});

async function waitForExit(pid: number, timeout: number): Promise<boolean> {
  const end = Date.now() + timeout;
  while (isAlive(pid) && Date.now() < end) await delay(100);
  return !isAlive(pid);
}

async function connectOwner(d: DiscoveryFile, dataDir: string, requestTimeoutMs = 3000) {
  const client = new TerretClient({
    url: toEndpoint(d).url, token: d.token, protocolVersion: d.protocolVersion,
    client: { kind: "tray", name: "Terret discovery" }, requestTimeoutMs,
  });
  // A listening port alone cannot identify the process to signal.
  try {
    const { server } = await client.connect();
    if (server.pid !== d.pid || server.startedAt !== d.startedAt || server.version !== d.version ||
        server.protocolVersion !== d.protocolVersion || relative(realpathSync.native(dataDir), realpathSync.native(server.dataDir)) !== "")
      throw new Error("The running server changed. Try again.");
    return client;
  } catch (err) {
    client.close();
    throw err;
  }
}

export async function prepareServerUpdate(dir: string, endpoint: Endpoint, stopWork: boolean) {
  const d = readDiscovery(dir);
  if (!d || !matchesBuild(d) || d.pid !== endpoint.pid || d.token !== endpoint.token || toEndpoint(d).url !== endpoint.url)
    throw new Error("The running server changed. Try again.");
  const client = await connectOwner(d, dir, 30_000);
  try {
    const result = Methods["server.prepareUpdate"].result.parse(await client.request("server.prepareUpdate", { stopWork }));
    if (!result.accepted) return result;
    if (!await waitForExit(d.pid, 30_000)) throw new Error("The server is still running. Try again after it closes.");
    if (readDiscovery(dir)) throw new Error("Server discovery is still active. Reconnect and try again.");
    return result;
  } finally {
    client.close();
  }
}

export async function stopServer(d: DiscoveryFile, dataDir: string): Promise<"clean" | "forced"> {
  const startedAt = await processStart(d.pid).catch(() => undefined);
  const client = await connectOwner(d, dataDir);
  const deadline = Date.now() + 5000;
  try {
    await client.request("server.shutdown").catch(() => {});
  } finally {
    client.close();
  }
  if (await waitForExit(d.pid, deadline - Date.now())) return "clean";
  return await forceExit({ pid: d.pid, startedAt }) ? "forced" : "clean";
}

export const matchesBuild = (d: Pick<DiscoveryFile, "version" | "protocolVersion">) =>
  d.version === APP_VERSION && d.protocolVersion === PROTOCOL_VERSION;

function startupError(dir: string, pid: number, includeBusy = false): string | undefined {
  try {
    const status = StartupStatus.parse(JSON.parse(readFileSync(join(dir, STARTUP_STATUS_FILE), "utf8")));
    if (status.pid === pid && (includeBusy || status.code !== 3))
      return status.version === APP_VERSION ? status.error : `Terret ${status.version}: ${status.error}`;
  } catch { /* A crash can happen before the process writes its status. */ }
  return undefined;
}

/**
 * Attaches to the server that owns `dataDir`, or starts one. The server is a
 * detached process running on Electron's bundled Node, so it can outlive the
 * window (subject to the user's lifecycle setting).
 */
export async function ensureServer(dataDir: string, script: string, onStopped: (version: string, mode: "clean" | "forced") => void,
  attachOnly = false): Promise<ServerEndpoint> {
  const existing = await liveServer(dataDir);
  // The tray only observes: it attaches to whatever server runs and never stops or starts one.
  if (existing && (attachOnly || matchesBuild(existing))) return toEndpoint(existing);
  if (attachOnly) throw new Error("The server is no longer running");
  if (existing) {
    const mode = await stopServer(existing, dataDir);
    onStopped(existing.version, mode);
  }

  const child = await launchDetached(process.execPath, [script, "--data-dir", dataDir], {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
  });
  const { pid } = child;

  const deadline = Date.now() + 180_000;
  let exitedAt: number | undefined;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    const d = await liveServer(dataDir);
    if (d?.pid === pid) {
      if (matchesBuild(d)) return toEndpoint(d);
      await stopServer(d, dataDir);
      throw new Error(`Terret desktop ${APP_VERSION} (protocol ${PROTOCOL_VERSION}) cannot connect to server ${d.version} (protocol ${d.protocolVersion}).`);
    }
    if (d && matchesBuild(d)) return toEndpoint(d);
    // If our process died, another server may have won a startup race (it exits with
    // code 3), so keep polling briefly for that server's discovery file before failing.
    if (!isAlive(pid)) {
      const error = startupError(dataDir, pid);
      if (error) throw new Error(error);
      exitedAt ??= Date.now();
      if (Date.now() - exitedAt > 2_000) {
        throw new Error(startupError(dataDir, pid, true) ?? "The server exited during startup. Open the logs folder and check terret-server.log.");
      }
    }
  }
  if (isAlive(pid) && child.startedAt) await forceExit(child);
  throw new Error("Timed out waiting for the server to start");
}
