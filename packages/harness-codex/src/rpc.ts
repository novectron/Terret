import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { ServerNotification, ClientNotification, ClientRequest, RequestId } from "./generated/protocol.ts";
import { killProcessTree, trackCli } from "@terret/platform";
import type { RpcResponses } from "./rpc-responses.ts";

/** A bidirectional newline-delimited text channel. */
export interface LineTransport {
  send(line: string): void;
  onLine(listener: (line: string) => void): void;
  onClose(listener: (reason: string) => void): void;
  /** Resolves once the other end is gone (for a process: it has exited). */
  close(): void | Promise<void>;
}

type Pending = { method: string; resolve: (v: unknown) => void; reject: (e: Error) => void };
type Method = keyof RpcResponses;
type Params<M extends Method> = Extract<ClientRequest, { method: M }>["params"];
type RequestOptions<M extends Method> = undefined extends Params<M>
  ? [params?: Params<M>, signal?: AbortSignal] : [params: Params<M>, signal?: AbortSignal];

export class CodexRpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  readonly method: string;
  constructor(method: string, code: number, message: string, data?: unknown) {
    super(`${method}: ${message}`);
    this.name = "CodexRpcError";
    this.method = method;
    this.code = code;
    this.data = data;
  }
}

/** Missing rollouts share an error code with unrelated failures. Each method reports them differently. */
export const MISSING_THREAD = {
  "thread/read": "thread not loaded:",
  "thread/resume": "no rollout found for thread id",
  "thread/delete": "thread not found:",
} as const;

export function missingThread(err: unknown, method: keyof typeof MISSING_THREAD, id: string): boolean {
  return err instanceof CodexRpcError && err.code === -32600 && err.method === method && err.message === `${method}: ${MISSING_THREAD[method]} ${id}`;
}

// Codex uses generic JSON-RPC errors for these runtime conditions.
const runtimeErrors = {
  "turn/start": /compact/i,
  "thread/resume": /active writer/i,
} as const;

function runtimeError(err: unknown, method: keyof typeof runtimeErrors) {
  return err instanceof CodexRpcError && err.method === method && runtimeErrors[method].test(err.message);
}

export function staleSteer(err: unknown) {
  if (!(err instanceof CodexRpcError) || err.method !== "turn/steer" || err.code !== -32600) return false;
  const data = err.data;
  if (data && typeof data === "object" && "codexErrorInfo" in data) {
    const info = data.codexErrorInfo;
    if (info && typeof info === "object" && "activeTurnNotSteerable" in info) {
      const blocked = info.activeTurnNotSteerable;
      return !!(blocked && typeof blocked === "object" && "turnKind" in blocked && typeof blocked.turnKind === "string");
    }
  }
  return /^turn\/steer: (?:no active turn to steer\.?|expected active turn id \S+ but found \S+)$/i.test(err.message);
}
export const compacting = (err: unknown) => err instanceof CodexRpcError && err.code === -32603 && runtimeError(err, "turn/start");
export const threadWriterBusy = (err: unknown) => runtimeError(err, "thread/resume");

export function emptyThread(err: unknown, id: string) {
  return err instanceof CodexRpcError && err.code === -32600 && err.method === "thread/turns/list" &&
    err.message === "thread/turns/list: thread " + id + " is not materialized yet; thread/turns/list is unavailable before first user message";
}

export type ServerRequestHandler = (method: string, params: unknown, id: RequestId) => Promise<unknown>;
type NotificationHandler = (method: string, params: unknown) => void;

/**
 * JSON-RPC peer for `codex app-server`. The server omits `"jsonrpc"` on its
 * frames; we send it for spec compliance and accept either.
 * Handles both directions: our requests, and the server's requests to us
 * (approvals, user input) which are answered via `onRequest`.
 */
export class CodexRpc {
  private nextId = 1;
  private readonly pending = new Map<RequestId, Pending>();
  private readonly notificationHandlers = new Set<NotificationHandler>();
  private requestHandler: ServerRequestHandler | undefined;
  private closedReason: string | undefined;
  private readonly transport: LineTransport;
  private readonly onProtocolError: (msg: string) => void;

  constructor(transport: LineTransport, onProtocolError: (msg: string) => void = () => {}) {
    this.transport = transport;
    this.onProtocolError = onProtocolError;
    transport.onLine((line) => this.receive(line));
    transport.onClose((reason) => {
      this.closedReason = reason;
      for (const [, p] of this.pending) p.reject(new Error(`codex app-server closed (${reason}) during ${p.method}`));
      this.pending.clear();
      for (const l of this.closeListeners) l(reason);
    });
  }

  private readonly closeListeners: ((reason: string) => void)[] = [];

  onClose(listener: (reason: string) => void): void {
    if (this.closedReason !== undefined) listener(this.closedReason);
    else this.closeListeners.push(listener);
  }

  get closed() {
    return this.closedReason !== undefined;
  }

  call<M extends Method>(method: M, ...options: RequestOptions<NoInfer<M>>): Promise<RpcResponses[M]> {
    return this.request<RpcResponses[M]>(method, ...options);
  }

  /** Raw transport used by protocol probes to send arbitrary frames. */
  request<T = unknown>(method: string, params?: unknown, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.closedReason) return Promise.reject(new Error(`codex app-server closed (${this.closedReason})`));
    const id = this.nextId++;
    const abort = () => {
      this.pending.get(id)?.reject(signal!.reason);
      this.pending.delete(id);
    };
    const response = new Promise<T>((resolve, reject) => {
      this.pending.set(id, { method, resolve: resolve as (v: unknown) => void, reject });
      signal?.addEventListener("abort", abort, { once: true });
      try { this.write({ jsonrpc: "2.0", id, method, params }); }
      catch (error) { this.pending.delete(id); reject(error); }
    });
    return signal ? response.finally(() => signal.removeEventListener("abort", abort)) : response;
  }

  notify(method: ClientNotification["method"]): void {
    this.write({ jsonrpc: "2.0", method });
  }

  onNotification(handler: NotificationHandler): () => void {
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }

  onServerNotification(handler: (notification: ServerNotification) => void): () => void {
    return this.onNotification((method, params) => handler({ method, params } as ServerNotification));
  }

  onRequest(handler: ServerRequestHandler): void {
    this.requestHandler = handler;
  }

  async close(): Promise<void> {
    await this.transport.close();
  }

  private write(frame: unknown): void {
    if (this.closedReason) return;
    this.transport.send(JSON.stringify(frame));
  }

  private receive(line: string): void {
    if (!line.trim()) return;
    let msg: { id?: RequestId | null; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string; data?: unknown } };
    try {
      msg = JSON.parse(line);
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) throw new Error();
    } catch {
      this.onProtocolError("Unparseable Codex RPC frame");
      return;
    }
    const hasId = msg.id !== undefined && msg.id !== null;
    if (typeof msg.method === "string" && hasId) {
      void this.answer(msg.id as RequestId, msg.method, msg.params);
    } else if (typeof msg.method === "string") {
      for (const h of this.notificationHandlers) {
        try {
          h(msg.method, msg.params);
        } catch (err) {
          this.onProtocolError(`notification handler for ${msg.method} threw: ${String(err)}`);
        }
      }
    } else if (hasId) {
      const p = this.pending.get(msg.id as RequestId);
      if (!p) return;
      this.pending.delete(msg.id as RequestId);
      if (msg.error) p.reject(new CodexRpcError(p.method, msg.error.code, msg.error.message, msg.error.data));
      else p.resolve(msg.result);
    }
  }

  private async answer(id: RequestId, method: string, params: unknown): Promise<void> {
    if (!this.requestHandler) {
      this.write({ jsonrpc: "2.0", id, error: { code: -32601, message: `No handler for ${method}` } });
      return;
    }
    try {
      const result = await this.requestHandler(method, params, id);
      this.write({ jsonrpc: "2.0", id, result });
    } catch (err) {
      this.write({ jsonrpc: "2.0", id, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } });
    }
  }
}

/** Spawns `codex app-server` and exposes its stdio as a LineTransport. */
export class ProcessTransport implements LineTransport {
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer = "";
  private readonly lineListeners: ((line: string) => void)[] = [];
  private readonly closeListeners: ((reason: string) => void)[] = [];
  private closed = false;
  private spawnFailed = false;

  constructor(file: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv }) {
    this.child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    trackCli(this.child);
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.onData(chunk));
    this.child.stderr.resume();
    this.child.on("error", () => { this.spawnFailed = true; });
    this.child.on("close", (code, signal) => {
      if (this.buffer) this.onData("\n");
      this.finish(this.spawnFailed ? "spawn failed" : "exited with " + (signal ?? "code " + code));
    });
    this.child.stdin.on("error", () => {});
  }

  get pid() {
    return this.child.pid;
  }

  send(line: string): void {
    if (!this.closed) this.child.stdin.write(line + "\n");
  }

  onLine(listener: (line: string) => void): void {
    this.lineListeners.push(listener);
  }

  onClose(listener: (reason: string) => void): void {
    this.closeListeners.push(listener);
  }

  /** Ends stdin (app-server exits on EOF); kills the process tree if it lingers. */
  close(): Promise<void> {
    if (this.closed || this.spawnFailed || this.child.exitCode !== null || this.child.signalCode !== null) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        this.child.off("exit", done);
        this.child.off("close", done);
        clearTimeout(kill);
        clearTimeout(giveUp);
        resolve();
      };
      this.child.once("exit", done);
      this.child.once("close", done);
      const kill = setTimeout(() => killProcessTree(this.child.pid), 1500);
      const giveUp = setTimeout(done, 5000);
      this.child.stdin.end();
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl).replace(/\r$/, "");
      this.buffer = this.buffer.slice(nl + 1);
      for (const l of this.lineListeners) l(line);
    }
  }

  private finish(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const l of this.closeListeners) l(reason);
  }
}
