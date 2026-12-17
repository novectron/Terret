import {
  PROTOCOL_VERSION,
  RpcError,
  RpcNotification,
  RpcResponse,
  type ClientKind,
  type MethodName,
  type NotificationName,
  type NotificationOf,
  type ParamsOf,
  type ResultOf,
} from "@terret/protocol";

export type ConnectionState = "connecting" | "open" | "closed";

export type TerretClientOptions = {
  url: string;
  token: string;
  client: { kind: ClientKind; name: string; terretPid?: number };
  requestTimeoutMs?: number;
  /** Shut down an older daemon using the protocol it advertised. */
  protocolVersion?: number;
};

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer?: ReturnType<typeof setTimeout> };
type Listener = (params: unknown) => void;

const DEFAULT_TIMEOUT = 30_000;

// The operation can still finish after a long hook, edit, or scan.
const WAIT_FOR_RECEIPT = new Set<MethodName>([
  "git.fetch", "git.push", "git.pull", "git.createPullRequest", "git.pullRequest",
  "diff.commitFiles", "editors.compose", "session.handoff", "session.handoffPreview", "nativeSessions.byPr", "cli.openNative",
]);

function requestTimeout(method: MethodName) {
  if (WAIT_FOR_RECEIPT.has(method)) return undefined;
  if (method === "extensions.change") return 300_000;
  if (method.startsWith("extensions.")) return 150_000;
  if (method === "session.recap" || method === "session.sideQuestion") return 75_000;
  // A refresh can wait for both a local installation probe and a remote lookup.
  if (method === "updates.check" || method === "harness.checkForUpdates") return 45_000;
  return DEFAULT_TIMEOUT;
}

/** Typed JSON-RPC client. Callers rediscover the server after a connection closes. */
export class TerretClient {
  private ws: WebSocket | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly stateListeners = new Set<(s: ConnectionState) => void>();
  private _state: ConnectionState = "closed";

  private readonly opts: TerretClientOptions;

  constructor(opts: TerretClientOptions) {
    this.opts = opts;
  }

  get state() {
    return this._state;
  }

  /** Connects and resolves once `hello` succeeds. */
  connect(): Promise<ResultOf<"hello">> {
    this.setState("connecting");
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.opts.url);
      this.ws = ws;
      let settled = false;
      // The socket upgrade can stall before hello has a request timer of its own.
      const opening = setTimeout(() => {
        settled = true;
        reject(new Error("Timed out connecting to the Terret server"));
        ws.close();
      }, this.opts.requestTimeoutMs ?? DEFAULT_TIMEOUT);
      ws.onopen = async () => {
        clearTimeout(opening);
        if (settled) return;
        try {
          const hello = await this.request("hello", {
            protocolVersion: this.opts.protocolVersion ?? PROTOCOL_VERSION,
            token: this.opts.token,
            client: this.opts.client,
          });
          this.setState("open");
          settled = true;
          resolve(hello);
        } catch (err) {
          settled = true;
          reject(err);
          ws.close();
        }
      };
      ws.onmessage = (ev) => this.receive(String(ev.data));
      ws.onclose = () => {
        clearTimeout(opening);
        this.failPending(new Error("Connection closed"));
        if (!settled) {
          settled = true;
          reject(new Error(`Could not connect to ${this.opts.url}`));
        }
        this.setState("closed");
      };
    });
  }

  close(): void {
    this.ws?.close(1000, "client closing");
    this.setState("closed");
  }

  async request<M extends MethodName>(method: M, ...args: undefined extends ParamsOf<M> ? [params?: ParamsOf<M>] : [params: ParamsOf<M>]): Promise<ResultOf<M>> {
    return (await this.rawRequest(method, args[0])) as ResultOf<M>;
  }

  on<N extends NotificationName>(method: N, listener: (params: NotificationOf<N>) => void): () => void {
    let set = this.listeners.get(method);
    if (!set) this.listeners.set(method, (set = new Set()));
    set.add(listener as Listener);
    return () => set.delete(listener as Listener);
  }

  onState(listener: (s: ConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  private rawRequest(method: MethodName, params: unknown): Promise<unknown> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("Not connected"));
    const id = this.nextId++;
    const timeout = this.opts.requestTimeoutMs ?? requestTimeout(method);
    return new Promise((resolve, reject) => {
      const timer = timeout === undefined ? undefined : setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Request timed out: ${method}`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  private receive(text: string): void {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof value !== "object" || value === null) return;
    if (!Object.hasOwn(value, "id")) {
      const notification = RpcNotification.safeParse(value);
      if (!notification.success) return;
      const { method, params } = notification.data;
      for (const listener of this.listeners.get(method) ?? []) listener(params);
      return;
    }
    if (Object.hasOwn(value, "method") || Object.hasOwn(value, "result") === Object.hasOwn(value, "error")) return;
    const response = RpcResponse.safeParse(value);
    if (!response.success) return;
    const msg = response.data;
    if (typeof msg.id !== "number") return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if ("error" in msg) p.reject(new RpcError(msg.error.code, msg.error.message, msg.error.data));
    else p.resolve(msg.result);
  }

  private failPending(err: Error): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
  }

  private setState(s: ConnectionState): void {
    if (this._state === s) return;
    this._state = s;
    for (const l of this.stateListeners) l(s);
  }
}
