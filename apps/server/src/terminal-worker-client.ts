import { spawn } from "node:child_process";
import { connect } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { RpcError, WorkerMessage, type WorkerCommand, type WorkerEndpoint, type WorkerEvent } from "@terret/protocol";
import { isProcessAlive, readWorker } from "./discovery.ts";

export const workerScript = fileURLToPath(new URL(
  import.meta.url.endsWith(".ts") ? "./terminal-worker.ts" : "./terminal-worker.mjs", import.meta.url,
));

/** A competing launcher can win the lock before it has published its pipe. */
async function startWorker(dataDir: string, script: string, terretPid?: number, stale?: WorkerEndpoint): Promise<void> {
  const args = [script, dataDir];
  if (terretPid) args.push(String(terretPid));
  if (script.endsWith(".ts")) args.unshift("--experimental-strip-types");
  const child = spawn(process.execPath, args, {
    detached: true, stdio: "ignore", windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  let error: Error | undefined;
  child.once("error", err => { error = err; });
  child.unref();
  const deadline = Date.now() + 6000;
  do {
    if (error) throw error;
    if (child.exitCode === 3) return; // The lock holder may still be retiring. Let the next attempt rediscover it.
    const endpoint = readWorker(dataDir);
    if (endpoint && endpoint.token !== stale?.token && isProcessAlive(endpoint.pid)) return;
    if (child.exitCode !== null) throw new Error(`Terminal worker exited with code ${child.exitCode}`);
    if (child.signalCode) throw new Error(`Terminal worker exited on ${child.signalCode}`);
    await delay(50);
  } while (Date.now() < deadline);
  child.kill();
  throw new Error("Timed out starting the terminal worker");
}

type Pending = { resolve: (id: string | null) => void; reject: (err: Error) => void };

export class WorkerConnection {
  private readonly ws: WebSocket;
  readonly endpoint: WorkerEndpoint;
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;

  private constructor(ws: WebSocket, endpoint: WorkerEndpoint) {
    this.ws = ws;
    this.endpoint = endpoint;
  }

  matches(endpoint?: WorkerEndpoint) {
    return this.ws.readyState === WebSocket.OPEN && endpoint?.pid === this.endpoint.pid &&
      endpoint.pipe === this.endpoint.pipe && endpoint.token === this.endpoint.token;
  }

  static async acquire(dataDir: string, script: string, terretPid: number | undefined, event: (e: WorkerEvent) => void,
    disconnected: (worker: WorkerConnection) => void, replayed?: (events: WorkerEvent[]) => void) {
    const backoff = [100, 250, 500];
    let failed: WorkerEndpoint | undefined, failure: unknown;
    for (let attempt = 0; attempt <= backoff.length; attempt++) {
      if (attempt) await delay(backoff[attempt - 1]!);
      let endpoint = readWorker(dataDir);
      // Give a busy or retiring worker time to answer or publish a replacement.
      // A final launcher distinguishes an abandoned endpoint from a worker that still owns the lock.
      if (!endpoint || !isProcessAlive(endpoint.pid) || (attempt === backoff.length && endpoint.token === failed?.token)) {
        await startWorker(dataDir, script, terretPid, endpoint);
        endpoint = readWorker(dataDir);
        if (!endpoint || !isProcessAlive(endpoint.pid)) continue;
      }
      try {
        return await this.connect(endpoint, event, disconnected, replayed);
      } catch (err) {
        failed = endpoint;
        failure = err;
        // A replacement published during this handshake deserves its own attempts.
        const latest = readWorker(dataDir);
        if (latest && latest.token !== failed.token) attempt = 0;
      }
    }
    throw failure ?? new Error("Terminal worker did not publish a live endpoint");
  }

  static connect(endpoint: WorkerEndpoint, event: (event: WorkerEvent) => void, disconnected: (worker: WorkerConnection) => void, replayed?: (events: WorkerEvent[]) => void): Promise<WorkerConnection> {
    const ws = new WebSocket("ws://localhost", {
      createConnection: () => connect(endpoint.pipe), headers: { Authorization: `Bearer ${endpoint.token}` },
      handshakeTimeout: 3000, perMessageDeflate: false, allowSynchronousEvents: false,
    });
    const worker = new WorkerConnection(ws, endpoint);
    return new Promise((resolve, reject) => {
      let ready = false;
      const replay: WorkerEvent[] = [];
      const startup = setTimeout(() => { reject(new Error("Terminal worker did not become ready")); ws.terminate(); }, 6000);
      ws.on("error", reject);
      ws.on("close", () => {
        clearTimeout(startup);
        const err = new Error("Terminal worker disconnected");
        for (const p of worker.pending.values()) p.reject(err);
        worker.pending.clear();
        if (ready) disconnected(worker);
        reject(err);
      });
      ws.on("message", data => {
        try {
          const frame = WorkerMessage.parse(JSON.parse(data.toString()));
          if ("ready" in frame) {
            clearTimeout(startup);
            ready = true;
            if (replayed) replayed(replay);
            else for (const e of replay) event(e);
            return resolve(worker);
          }
          if ("event" in frame) {
            if (ready) event(frame.event);
            else replay.push(frame.event);
            return;
          }
          const p = worker.pending.get(frame.id);
          worker.pending.delete(frame.id);
          if ("result" in frame) p?.resolve(frame.result);
          else p?.reject(new RpcError(frame.error.code, frame.error.message));
        } catch (err) {
          reject(err);
          ws.terminate();
        }
      });
    });
  }

  execute(command: WorkerCommand): Promise<string | null> {
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("Terminal worker disconnected"));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, command }), err => {
        if (err) this.ws.terminate();
      });
    });
  }

  disconnect(): void { this.ws.terminate(); }
}
