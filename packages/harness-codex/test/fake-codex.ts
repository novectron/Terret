import type { LineTransport } from "../src/rpc.ts";
import type { ThreadItem, TurnStartParams } from "../src/generated/protocol.ts";
import { sandboxPolicyFor } from "../src/modes.ts";

type Frame = { id?: number | string; method?: string; params?: any; result?: any; error?: any };
type Handler = (params: any) => unknown;

/**
 * In-memory stand-in for `codex app-server`. Tests register method handlers,
 * push notifications, and issue server→client requests.
 */
export class FakeCodex {
  readonly received: Frame[] = [];
  private readonly handlers = new Map<string, Handler>();
  private readonly awaiting = new Map<number | string, (frame: Frame) => void>();
  private nextServerId = 1000;
  private threads = new Map<string, ReturnType<typeof threadStartResponse>>();
  private transports: FakeTransport[] = [];
  connections = 0;

  constructor() {
    this.on("initialize", () => ({ userAgent: "fake", codexHome: "C:/fake", platformFamily: "windows", platformOs: "windows" }));
    this.on("config/read", ({ includeLayers }) => ({ config: {}, origins: {}, layers: includeLayers ? [] : null }));
    this.on("thread/goal/get", () => ({ goal: null }));
    this.on("windowsSandbox/readiness", () => ({ status: "ready" }));
    const open = ({ threadId = "thr_1", cwd, sandbox, approvalPolicy, approvalsReviewer, runtimeWorkspaceRoots, permissions, modelProvider, model }: any) => ({
      ...threadStartResponse(threadId, cwd),
      ...(sandbox && { sandbox: sandboxPolicyFor(sandbox) }),
      ...(approvalPolicy && { approvalPolicy }), ...(approvalsReviewer && { approvalsReviewer }),
      ...(modelProvider && { modelProvider }), ...(model && { model }),
      ...(runtimeWorkspaceRoots && { runtimeWorkspaceRoots }),
      activePermissionProfile: permissions ? { id: permissions, extends: null } : null,
    });
    this.on("thread/start", open);
    this.on("thread/read", ({ threadId }) => { throw Object.assign(new Error(`thread not loaded: ${threadId}`), { code: -32600 }); });
    this.on("thread/resume", params => ({ ...open({ ...params, runtimeWorkspaceRoots: params.cwd ? params.runtimeWorkspaceRoots : undefined }),
      collaborationMode: { mode: "default", settings: { model: "gpt-test", reasoning_effort: "medium", developer_instructions: null } } }));
    this.on("thread/settings/update", ({ threadId, sandboxPolicy, approvalPolicy, approvalsReviewer, permissions }) => {
      const thread = this.threads.get(threadId) ?? threadStartResponse(threadId);
      const { sandbox, ...rest } = thread;
      this.notify("thread/settings/updated", { threadId, threadSettings: {
        ...rest, cwd: thread.cwd, effort: thread.reasoningEffort, summary: null,
        collaborationMode: { mode: "default", settings: { model: thread.model, reasoning_effort: thread.reasoningEffort, developer_instructions: null } },
        sandboxPolicy: sandboxPolicy ?? sandbox,
        approvalPolicy: approvalPolicy ?? thread.approvalPolicy, approvalsReviewer: approvalsReviewer ?? thread.approvalsReviewer,
        activePermissionProfile: permissions ? { id: permissions, extends: null } : null,
      } });
    });
    this.on("thread/sample", ({ expectedTurnId }) => ({ sourceTurnId: expectedTurnId, responseId: "sample", text: null,
      inputTokens: null, cachedInputTokens: null, outputTokens: null }));
    this.on("thread/name/set", () => ({}));
    let turnSeq = 0;
    this.on("turn/start", () => ({ turn: turn(`turn_${++turnSeq}`) }));
  }

  /** A connector for CodexHarness/CodexSession: each call is a new "process". */
  connector = (): LineTransport => {
    this.connections++;
    const t = new FakeTransport((line) => this.receive(t, line));
    this.transports.push(t);
    return t;
  };

  on(method: string, handler: Handler): this {
    this.handlers.set(method, handler);
    return this;
  }

  /** Serve a saved rollout through the paged history API. */
  rollout(cwd: string, turns: () => Array<ReturnType<typeof turn>>): void {
    this.on("thread/read", ({ threadId }) => ({ thread: { ...thread(threadId, cwd), historyMode: "paginated" } }));
    this.on("thread/turns/list", ({ sortDirection }) => {
      const data = turns().map(turn => ({ ...turn, items: [], itemsView: "notLoaded" }));
      return { data: sortDirection === "desc" ? data.reverse() : data, nextCursor: null, backwardsCursor: null };
    });
    this.on("thread/items/list", ({ turnId, cursor }) => {
      const items = turns().find(turn => turn.id === turnId)!.items as ThreadItem[];
      const after = cursor?.type === "item" ? items.findIndex(item => item.id === cursor.itemId) : -1;
      return { data: items.slice(after + 1).map(item => ({ item, turnId, startedAtMs: null, completedAtMs: null })),
        nextCursor: null, backwardsCursor: null };
    });
  }

  notify(method: string, params: unknown): void {
    this.current().deliver({ method, params });
  }

  /** Echo a start or steer as the two notifications for one native user item. */
  echo(turnId: string, params: TurnStartParams): void {
    const item = userMessage(params);
    for (const method of ["item/started", "item/completed"]) {
      this.notify(method, { threadId: params.threadId, turnId, item });
    }
  }

  /** Sends a server→client request and resolves with the client's result. */
  request(method: string, params: unknown): Promise<any> {
    const id = this.nextServerId++;
    return new Promise((resolve, reject) => {
      this.awaiting.set(id, (f) => (f.error ? reject(f.error) : resolve(f.result)));
      this.current().deliver({ id, method, params });
    });
  }

  /** Simulates the process dying. */
  crash(): void {
    this.current().kill("exited with code 1");
  }

  calls(method: string): any[] {
    return this.received.filter((f) => f.method === method).map((f) => f.params);
  }

  private current(): FakeTransport {
    const t = this.transports.at(-1);
    if (!t) throw new Error("no connection");
    return t;
  }

  private receive(t: FakeTransport, line: string): void {
    const frame = JSON.parse(line) as Frame;
    if (frame.method) this.received.push(frame);
    if (frame.method && frame.id !== undefined) {
      const handler = this.handlers.get(frame.method);
      Promise.resolve()
        .then(() => {
          if (!handler) throw Object.assign(new Error(`fake: no handler for ${frame.method}`), { code: -32601 });
          return handler(frame.params);
        })
        .then(
          (result) => {
            const response = result as ReturnType<typeof threadStartResponse> | undefined;
            if ((frame.method === "thread/start" || frame.method === "thread/resume") && response?.thread?.id)
              this.threads.set(response.thread.id, response);
            t.deliver({ id: frame.id, result: result ?? {} });
          },
          (err: Error & { code?: number; data?: unknown }) => t.deliver({ id: frame.id, error: { code: err.code ?? -32000, message: err.message, data: err.data } }),
        );
    } else if (frame.id !== undefined && !frame.method) {
      this.awaiting.get(frame.id)?.(frame);
      this.awaiting.delete(frame.id);
    }
  }
}

class FakeTransport implements LineTransport {
  private lineListener: ((line: string) => void) | undefined;
  private closeListener: ((reason: string) => void) | undefined;
  private dead = false;
  private readonly toServer: (line: string) => void;

  constructor(toServer: (line: string) => void) {
    this.toServer = toServer;
  }

  send(line: string): void {
    if (!this.dead) queueMicrotask(() => this.toServer(line));
  }
  onLine(l: (line: string) => void): void {
    this.lineListener = l;
  }
  onClose(l: (reason: string) => void): void {
    this.closeListener = l;
  }
  close(): void {
    this.kill("closed");
  }
  deliver(frame: Frame): void {
    if (!this.dead) queueMicrotask(() => this.lineListener?.(JSON.stringify(frame)));
  }
  kill(reason: string): void {
    if (this.dead) return;
    this.dead = true;
    this.closeListener?.(reason);
  }
}

// ── Fixtures ──────────────────────────────────────────────────────────

export const thread = (id = "thr_1", cwd = "C:/work") => ({
  id,
  sessionId: id,
  forkedFromId: null,
  parentThreadId: null,
  preview: "",
  ephemeral: false,
  status: { type: "idle" },
  cwd,
  turns: [],
});

export const threadStartResponse = (id = "thr_1", cwd = "C:/work") => ({
  thread: thread(id, cwd),
  model: "gpt-test",
  modelProvider: "openai",
  serviceTier: null,
  disabledPluginIds: [],
  cwd,
  instructionSources: [],
  runtimeWorkspaceRoots: [cwd],
  approvalPolicy: "on-request",
  approvalsReviewer: "user",
  sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
  reasoningEffort: "medium",
});

export const turn = (id: string, status = "inProgress", extra: Record<string, unknown> = {}) => ({
  id,
  rootTurnId: null,
  items: [],
  itemsView: "full",
  status,
  error: null,
  startedAt: 1,
  completedAt: null,
  durationMs: status === "inProgress" ? null : 1234,
  ...extra,
});

/** Recomputed context can have a total without an input/output breakdown. */
export const tokenUsage = (totalTokens: number, modelContextWindow: number | null = null) => {
  const last = { totalTokens, inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 };
  return { last, total: { ...last, inputTokens: 900_000, totalTokens: 900_000 }, modelContextWindow };
};

export const userMessage = ({ clientUserMessageId, input }: Pick<TurnStartParams, "clientUserMessageId" | "input">, id = `native-${clientUserMessageId}`): ThreadItem => ({
  type: "userMessage", id, clientId: clientUserMessageId ?? null, content: input,
});
