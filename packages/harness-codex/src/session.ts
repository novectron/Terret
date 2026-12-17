import { activeStatus, StatusEvents } from "@terret/harness-api";
import { randomUUID } from "node:crypto";
import { BusyError, EventChannel, RequestNotPendingError, type DispatchOptions, type HarnessEvent, type HarnessSession, type PersistenceHandle, type SessionConfig, type SteerOptions } from "@terret/harness-api";
import type { CodeReview, ForkPoint, GoalPatch, HookChange, HookReveal, Item,
  McpServer, MemoryAction, QuestionAnswers, QuestionItem, RequestResponse, SessionSettings, SessionStatus, UserInput } from "@terret/protocol";
import { readCodexConfig } from "./codex-config.ts";
import { SessionConnection, type CodexConnection } from "./connection.ts";
import { CodexChildren } from "./child-work.ts";
import { findClientTurn } from "./history.ts";
import { approvedGuardianWarning, runtimeNotice } from "./runtime-notices.ts";
import { prepareTurn, steerTurn } from "./turn-dispatch.ts";
import { CodexMcp } from "./mcp.ts";
import { ThreadGoals } from "./goals.ts";
import { codexMemory } from "./memory.ts";
import { reviewTargets, type ReviewTarget } from "./code-review.ts";
import type { ServerNotification, ThreadItem, Turn } from "./generated/protocol.ts";
import { changeCodexHook, HookRuns, revealCodexHook } from "./hooks.ts";
import { mapRateLimits, toCodexInput } from "./mapping.ts";
import { planPart } from "./plans.ts";
import { GuardianRetries } from "./guardian-retry.ts";
import { CodexRpcError, compacting, staleSteer } from "./rpc.ts";
import { NativeThread, sessionMcpDefaults, sessionMcpOverrides, sessionRole } from "./thread-launch.ts";
import { CodexSessionSettings } from "./session-settings.ts";
import { TeamInputs } from "./team-inputs.ts";
import { LiveItems } from "./live-items.ts";
import { ServerRequests } from "./server-requests.ts";
import { sampleTitle, setThreadName } from "./thread-title.ts";
import { TurnController } from "./turn-controller.ts";

type Notifications = { [N in ServerNotification as N["method"]]: N };
type RoutedNotification<M extends keyof Notifications> = { [K in M]: { method: K } & Notifications[K] }[M];
type NotificationHandlers = {
  [M in keyof Notifications]?: (session: CodexSession, n: Notifications[M], turnId: string | null) => void;
};

type CodexSessionDeps = {
  warnGoals?: (err: unknown) => void;
  connect: (config: SessionConfig) => Promise<CodexConnection>;
  log: (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;
};

/**
 * One Codex thread, backed by its own `codex app-server` process. If the process
 * dies, the next `send` starts a new one and resumes the thread.
 */
export class CodexSession implements HarnessSession {
  readonly harness = "codex";
  private readonly channel = new EventChannel<HarnessEvent>();
  private readonly deps: CodexSessionDeps;
  private readonly native: NativeThread;
  private mcp = new CodexMcp();
  private hasTurn = false;
  private goals?: ThreadGoals;
  private mayContinueGoal = false;
  private readonly guardian = new GuardianRetries();
  private children?: CodexChildren;
  private config: SessionConfig;
  private role: ReturnType<typeof sessionRole>;
  private readonly teamInputs = new TeamInputs();
  private get isTeam() { return this.role === "teamMember"; }
  private get teamReceipts() { return this.isTeam ? this.teamInputs : undefined; }
  private readonly selected: CodexSessionSettings;
  private readonly liveItems = new LiveItems(event => this.emit(event), () => this.role === "teamMember", () => this.supportsAsyncQuestions());
  private readonly requests = new ServerRequests(this.liveItems, event => this.emit(event), () => this.refreshStatus());
  private readonly hookRuns = new HookRuns();
  private readonly statusEvents = new StatusEvents(event => this.emit(event));
  private readonly connection = new SessionConnection({
    attach: () => this.onAttach(),
    notify: frame => this.onNotification(frame),
    request: (method, params, id) => this.onRequest(method, params, String(id)),
    disconnect: () => this.onDisconnect(),
  });
  private readonly turns = new TurnController({
    thread: () => {
      const children = this.children;
      return { connection: this.conn, threadId: this.threadId,
        stopTerminals: (turnId: string) => children?.stopRootTerminals(turnId, error => this.deps.log("warn", "codex terminate failed", { err: String(error) })),
      };
    },
    team: () => this.teamReceipts,
    notify: frame => this.onNotification(frame),
    ready: id => this.liveItems.startTurn(id),
    changed: () => this.refreshStatus(),
    warn: (message, error) => this.deps.log("warn", message, { err: String(error) }),
  });

  private get threadId() { return this.native.id; }
  private get cwd() { return this.native.cwd; }
  private get conn() { return this.connection.current; }
  private get closed() { return this.connection.closed; }

  private constructor(deps: CodexSessionDeps, config: SessionConfig, cwd = config.cwd) {
    this.deps = deps;
    this.native = new NativeThread(cwd);
    this.config = config;
    this.role = sessionRole(config);
    this.selected = new CodexSessionSettings(config, {
      config: () => this.config, role: () => this.role, connection: () => this.conn, cwd: () => this.cwd,
      threadId: () => this.threadId, closed: () => this.closed, assertOpen: () => this.assertOpen(), busy: () => this.turns.busy,
      updated: settings => this.emit({ type: "settings.updated", settings }),
    });
  }

  static async start(deps: CodexSessionDeps, config: SessionConfig): Promise<CodexSession> {
    const s = new CodexSession(deps, config);
    await s.connectThread();
    return s;
  }

  static async resume(deps: CodexSessionDeps, handle: PersistenceHandle, config: SessionConfig): Promise<CodexSession> {
    const s = new CodexSession(deps, config, config.folders?.cwd ?? handle.cwd);
    await s.connectThread(handle.nativeId);
    return s;
  }

  events(): AsyncIterable<HarnessEvent> {
    return this.channel;
  }

  handle(): PersistenceHandle {
    return { harness: "codex", nativeId: this.threadId, cwd: this.cwd };
  }

  async readWorkspace() { return this.native.workspace(this.selected.extraRoots); }

  async readPermission() { return this.selected.permissionReport(); }

  async retryGuardianDenial(actionId: string, consume?: () => void) {
    this.selected.assertPermission();
    await this.guardian.retry(this.rpc(), this.threadId, actionId, consume);
  }

  readSettingsLayers() { return this.selected.readSettingsLayers(); }
  settings() { return this.selected.settings(); }
  refreshEffort() { return this.selected.refreshEffort(); }

  get needsRestart(): boolean {
    return !this.conn || this.conn.rpc.closed;
  }

  async refreshGoal() {
    await this.goals?.refresh();
  }

  instructionHome() { return this.conn?.init.codexHome; }

  async memory(action: MemoryAction) {
    return codexMemory(this.rpc(), this.threadId, action);
  }

  readonly firstPromptGoal: NonNullable<HarnessSession["firstPromptGoal"]> = {
    findTurn: clientMessageId => findClientTurn(this.rpc(), this.threadId, clientMessageId),
    read: () => this.readInitialGoal(),
    write: patch => this.writeInitialGoal(patch),
  };

  private async readInitialGoal() {
    const goals = this.goals;
    if (!goals || !await goals.refresh() || this.goals !== goals || goals.goal === undefined)
      throw new Error("Codex could not read the thread goal.");
    return goals.goal;
  }

  private async writeInitialGoal(patch: GoalPatch) {
    const goals = this.goals;
    if (!goals) throw new Error("Codex could not change the thread goal.");
    return goals.update(patch);
  }

  async updateGoal(patch: GoalPatch | null, options?: DispatchOptions) {
    this.assertOpen();
    await this.ensureConnected();
    const goals = this.goals;
    if (!goals) throw new Error("Codex goals are unavailable for this session.");
    if (options?.beforeDispatch) (await options.beforeDispatch())();
    await goals.update(patch);
  }

  async send(input: UserInput, options?: DispatchOptions): Promise<{ turnId: string | null }> {
    return this.sendTurn(input, options);
  }

  async review(review: CodeReview, options?: DispatchOptions) {
    if (!reviewTargets.some(type => type === review.target.type)) throw new Error("Choose a supported review target.");
    return this.sendTurn([], options, review.target as ReviewTarget);
  }

  private async sendTurn(input: UserInput, options?: DispatchOptions, review?: ReviewTarget) {
    this.assertOpen();
    if (!this.connection.ready) {
      await this.ensureConnected();
      this.assertOpen();
    }
    const sandboxCheck = this.selected.checkActiveSandbox();
    if (sandboxCheck) await sandboxCheck;
    if (review && this.isTeam) throw new Error("Code review is unavailable in a team session.");
    if (this.turns.busy || this.teamReceipts?.busy) throw new BusyError();
    if (!this.selected.teamPermissionCurrent) await this.selected.refreshTeamPermission();
    return { turnId: await this.startTurn(input, options, review) };
  }

  async steer(input: UserInput, options?: SteerOptions): Promise<string | void> {
    this.assertOpen();
    const expected = options?.expectedTurnId ?? this.turns.id;
    if (!expected || this.turns.id !== expected || (!this.isTeam && planPart(input))) throw new BusyError();
    return steerTurn(this.inputContext(), input, options?.clientMessageId ?? randomUUID(), expected,
      () => this.turns.id === expected, this.teamReceipts, options);
  }

  async interrupt(byUser = false, expectedTurnId?: string, onAcknowledged?: () => void) {
    return this.turns.interrupt(byUser, expectedTurnId, onAcknowledged);
  }

  async respond(requestId: string, response: RequestResponse) {
    const req = this.requests.get(requestId);
    if (!req || req.question) throw new RequestNotPendingError(requestId);
    req.answer(response);
    this.requests.resolved(requestId);
  }

  async answerQuestion(item: QuestionItem, answers: QuestionAnswers, input: UserInput, beforeDispatch?: () => void): Promise<boolean> {
    const receipt = this.turns.pendingReceipt;
    if (receipt) await receipt;
    const pending = item.requestId && this.requests.get(item.requestId);
    if (this.turns.id !== item.turnId) {
      if (item.requestId && pending && pending.question?.id === item.id) {
        pending.cancel();
        this.requests.delete(item.requestId);
      }
      return false;
    }
    beforeDispatch?.();
    if (item.requestId) {
      if (!pending || pending.question?.id !== item.id) return false;
      pending.answer({ kind: "answers", answers });
      this.requests.delete(item.requestId);
    } else {
      // A message question has no RPC handle. Never steer a later turn in a completion race.
      try {
        this.selected.assertPermission();
        await this.rpc().call("turn/steer", { threadId: this.threadId, expectedTurnId: item.turnId, input: toCodexInput(input), clientUserMessageId: randomUUID() });
      } catch (err) {
        if (staleSteer(err)) return false;
        throw err;
      }
    }
    return true;
  }

  updateSettings(patch: Partial<SessionSettings>) { return this.selected.update(patch); }

  async stopChild(id: string, stopId: string) {
    if (!this.children) throw new Error("Codex is disconnected");
    await this.children.stop(id, stopId);
  }

  async fork(point?: ForkPoint, _prompts?: unknown, childId?: string): Promise<PersistenceHandle> {
    this.assertOpen();
    await this.ensureConnected();
    return this.native.fork(this.rpc(), point, childId);
  }

  async rewind(turnId: string, _prompts: unknown, droppedTurns?: string[]): Promise<void> {
    this.assertOpen();
    if (this.turns.busy) throw new Error("Stop the running turn before rewinding");
    await this.ensureConnected();
    const dropped = new Set(droppedTurns ?? [turnId]);
    const children = this.children;
    const rpc = this.rpc();
    await children?.stopTurns(turn => dropped.has(turn));
    await this.native.rewind(rpc, turnId, () => {
      children?.removeTurns(turn => dropped.has(turn));
      this.liveItems.reset();
      this.emit({ type: "history.reset", reason: "rewind" });
    });
  }

  async compact(options?: DispatchOptions): Promise<void> {
    this.assertOpen();
    await this.ensureConnected();
    if (!this.selected.teamPermissionCurrent) await this.selected.refreshTeamPermission();
    if (options?.beforeDispatch) (await options.beforeDispatch())();
    this.selected.assertPermission();
    if (this.isTeam) {
      if (this.turns.busy || this.teamInputs.busy) throw new BusyError();
      this.teamInputs.compaction = { id: options?.clientMessageId ?? randomUUID() };
    }
    try {
      this.mayContinueGoal = false;
      await this.rpc().call("thread/compact/start", { threadId: this.threadId });
    } catch (err) {
      if (this.isTeam) this.teamInputs.compaction = undefined;
      if (err instanceof CodexRpcError) {
        this.emit({ type: "item.completed", item: {
          id: randomUUID(), turnId: null, kind: "compaction", status: "failed", error: err.message, startedAt: null, completedAt: Date.now(),
        } });
      }
      throw err;
    }
  }

  async close(reason?: "server-restart"): Promise<void> {
    await this.connection.close(() => {
      this.children?.close(reason === "server-restart");
      this.releaseGoals();
      this.turns.reset();
      this.teamReceipts?.clear();
      this.requests.clear();
    });
    this.setStatus("closed");
    this.channel.close();
  }

  private rpc() {
    if (!this.conn) throw new Error("Not connected");
    return this.conn.rpc;
  }

  private onAttach() {
    this.selected.reset();
    this.liveItems.reset();
    this.mcp = new CodexMcp();
  }

  private onDisconnect(): void {
    this.releaseGoals();
    this.guardian.clear();
    this.children?.close();
    this.children = undefined;
    this.deps.log("warn", "codex app-server exited", { threadId: this.threadId });
    this.requests.clear(true);
    const failedTurnId = this.turns.reset();
    if (failedTurnId) {
      this.emit({ type: "turn.completed", turnId: failedTurnId, outcome: "failed", activeRoot: true, failure: "exit",
        error: "Codex stopped unexpectedly.", durationMs: null, ...this.teamReceipts?.fields(failedTurnId) });
    }
    this.teamReceipts?.clear();
    this.setStatus("error", "Codex stopped. It will restart with your next message.", failedTurnId);
  }

  private async ensureConnected() {
    await this.connectThread(this.threadId, true);
  }

  private connectThread(threadId?: string, restart = false) {
    return this.connection.ensure(async () => {
      if (restart && this.config.onRestart) {
        this.config = await this.config.onRestart(this.threadId);
        this.role = sessionRole(this.config);
        this.selected.applyRole();
      }
      return this.deps.connect({ ...this.config, cwd: this.cwd });
    }, conn => this.openThread(conn, threadId));
  }

  private async openThread(conn: CodexConnection, threadId?: string) {
    const { selected, permissions } = this.selected.launchArguments();
    return this.native.open(conn, this.config, selected, permissions, threadId, async launched => {
      this.assertOpen();
      const { response, resumed } = launched;
      const { thread, cwd } = response;
      this.hasTurn = resumed;
      this.mayContinueGoal = resumed;
      this.children = new CodexChildren(conn.rpc, thread.id, event => this.emit(event), this.config.recordSubagentEdit);
      await this.selected.adopt(launched);
      this.assertOpen();
      if (conn.rpc.closed) throw new Error("Codex disconnected while opening the thread.");
      this.emit({ type: "session.ready", nativeId: thread.id, settings: this.settings(), cwd });
      if (thread.name?.trim()) this.emit({ type: "title.updated", title: thread.name.trim() });
      this.setStatus("idle");
      if (this.role === "solo") {
        const goals: ThreadGoals = new ThreadGoals(conn.rpc, thread.id, goal => {
          if (this.goals === goals) this.emit({ type: "goal.updated", goal });
        }, this.deps.warnGoals ?? (err => this.deps.log("warn", "Codex thread goals unavailable", { err: String(err) })));
        this.goals = goals;
        await goals.refresh();
      }
    });
  }

  private async mcpOverrides() {
    if (!this.config.mcpChoices || this.role === "teamMember") return;
    return sessionMcpOverrides(this.config, this.role, await readCodexConfig(this.rpc(), this.cwd).catch(() => undefined));
  }

  readonly configuration = {
    mcpStatus: async (): Promise<McpServer[]> => {
      this.assertOpen();
      await this.ensureConnected();
      return this.mcp.status(this.rpc(), this.threadId);
    },
    mcpDefaults: async (): Promise<Map<string, boolean> | undefined> => {
      try {
        return sessionMcpDefaults(this.config, await readCodexConfig(this.rpc(), this.cwd));
      } catch {
        // An unreadable config must not retire a saved choice.
        return undefined;
      }
    },
    mcpDetails: async (name: string) => {
      await this.ensureConnected();
      return this.mcp.details(this.rpc(), this.threadId, name);
    },
    mcpReconnect: async () => {
      this.assertOpen();
      await this.ensureConnected();
      await this.mcp.reload(this.rpc());
    },
    hooks: async () => {
      await this.ensureConnected();
      return this.hookRuns.inventory(this.rpc(), this.cwd);
    },
    revealHook: async (reveal: HookReveal) => {
      await this.ensureConnected();
      return revealCodexHook(this.rpc(), this.cwd, reveal);
    },
    changeHook: async (change: HookChange) => {
      await this.ensureConnected();
      return changeCodexHook(this.rpc(), this.cwd, change);
    },
  };

  async instructionSources() {
    await this.ensureConnected();
    return this.native.instructionSources();
  }

  private releaseGoals() {
    if (this.goals?.goal !== undefined) this.emit({ type: "goal.updated" });
    this.goals = undefined;
    this.mayContinueGoal = false;
  }

  private inputContext() {
    if (!this.conn) throw new Error("Not connected");
    return { conn: this.conn, threadId: this.threadId, cwd: this.cwd, config: this.config, selected: this.selected,
      previews: this.liveItems.attachmentPreviews, log: this.deps.log };
  }

  private async startTurn(input: UserInput, options?: DispatchOptions, review?: ReviewTarget) {
    const clientId = options?.clientMessageId ?? randomUUID();
    const fabric = !!this.isTeam && options?.origin === "fabric";
    const origin = options?.origin ?? (fabric ? "fabric" : "private");
    try {
      return await this.turns.start(clientId, origin, !!review, () => prepareTurn(this.inputContext(), input, clientId,
        fabric, this.hasTurn, !this.isTeam, () => this.assertOpen(), turn => {
          this.hasTurn = true;
          if (this.turns.id === turn.id) this.observeInputs(turn.id, turn.items);
        }, options, review && { target: review, mcpOverrides: () => this.mcpOverrides() }));
    } catch (error) {
      // The team queue can retry after a native compaction clears.
      if (this.isTeam && compacting(error)) throw new BusyError();
      throw error;
    }
  }

  private onTurnStarted(native: Turn): void {
    const { turn, local } = this.turns.started(native);
    this.hasTurn = true;
    // The goal update can follow turn/started, particularly when a paused goal resumes.
    const followUp = this.goals && this.mayContinueGoal && !local
      && !turn.items.some(i => i.type === "userMessage" || i.type === "contextCompaction");
    this.mayContinueGoal = false;
    for (const item of turn.items) this.children?.observe(this.threadId, turn.id, item);
    this.teamReceipts?.observeTurn(turn);
    this.emit({ type: "turn.started", turnId: turn.id, ...(followUp && { nativeFollowUp: true }), ...this.teamReceipts?.fields(turn.id) });
    this.setStatus("working");
    this.turns.startedPublished();
  }

  private observeInputs(turnId: string, items: ThreadItem[]): void {
    if (!this.isTeam || !items.some(i => i.type === "userMessage" || i.type === "contextCompaction")) return;
    const before = this.teamInputs.fields(turnId);
    for (const item of items) this.teamInputs.observe(turnId, item);
    const { kind, dispatchId } = this.teamInputs.fields(turnId);
    if ((before.kind !== kind || before.dispatchId !== dispatchId) && this.turns.id === turnId) {
      this.emit({ type: "turn.kind", turnId, kind, ...(dispatchId && { dispatchId }) });
    }
  }

  private onTurnCompleted(frame: Notifications["turn/completed"]): void {
    this.hasTurn = true;
    const completion = this.turns.completed(frame);
    if (!completion) return;
    const { turn, active, stoppedByUser } = completion;
    this.mayContinueGoal = turn.status === "completed";
    for (const item of turn.items) this.children?.observe(this.threadId, turn.id, item, "turn");
    this.liveItems.settleTurn(turn);
    this.emit({
      type: "turn.completed",
      turnId: turn.id,
      ...(!this.isTeam && turn.items.length > 1 && { itemOrder: turn.items.map(item => item.id) }),
      outcome: turn.status === "inProgress" ? "completed" : turn.status,
      activeRoot: active && turn.status !== "inProgress",
      ...(turn.status === "interrupted" && stoppedByUser && { stoppedByUser: true }),
      error: turn.error?.message ?? null,
      ...(turn.error?.codexErrorInfo === "unauthorized" && { failure: "auth" as const }),
      ...(turn.status === "failed" &&
        (turn.error?.codexErrorInfo === "rateLimitExceeded" || turn.error?.codexErrorInfo === "usageLimitExceeded") && { rateLimitResetAt: null }),
      durationMs: turn.durationMs,
      ...this.teamReceipts?.completion(turn.id),
    });
    this.teamReceipts?.finish(turn);
    this.children?.finish(turn.id);
    this.refreshStatus();
  }

  suggestTitle(turnId: string) {
    return sampleTitle(this.rpc(), this.threadId, turnId);
  }

  setSuggestedTitle(title: string) {
    return setThreadName(this.rpc(), this.threadId, title);
  }

  // ── Notifications ─────────────────────────────────────────────────

  private threadOwner(threadId: string | null) {
    if (threadId && threadId === this.threadId) return "root";
    if (threadId && this.children?.ownsThread(threadId)) return "child";
  }

  private async onRequest(method: string, raw: unknown, id: string) {
    if (!raw || typeof raw !== "object" || !("threadId" in raw) || typeof raw.threadId !== "string")
      throw new Error("Codex request has no thread owner.");
    const threadId = raw.threadId;
    const owner = this.threadOwner(threadId);
    if (!owner) throw new Error("Codex request belongs to an unrelated thread.");
    const nativeTurn = "turnId" in raw && typeof raw.turnId === "string" ? raw.turnId : null;
    const open = (turnId: string | null) => this.requests.open(method, { ...raw, turnId }, id, threadId, {
      root: owner === "root", teamMember: this.isTeam, asyncQuestions: this.supportsAsyncQuestions(),
      started: () => { this.hasTurn = true; },
      changes: itemId => owner === "root" ? this.liveItems.changes(itemId) : this.children?.changes(threadId, itemId),
      notice: item => owner === "root" ? this.emit({ type: "item.completed", item }) : this.children?.notice(threadId, item),
    });
    return owner === "root" ? this.turns.routeRequest(nativeTurn, open) : open(nativeTurn);
  }

  private onNotification(n: ServerNotification): void {
    if (n.method === "deprecationNotice" || n.method === "guardianWarning" && approvedGuardianWarning(n.params.message)) return;
    // MCP startup can report progress before thread/start returns the thread id.
    if (n.method === "mcpServer/startupStatus/updated" &&
        (!this.threadId || !n.params.threadId || n.params.threadId === this.threadId)) {
      return this.mcp.updated(n.params);
    }
    if (n.method === "account/rateLimits/updated") {
      const readAt = Date.now();
      const windows = mapRateLimits(n.params.rateLimits).map(window => ({ ...window, reportedAt: readAt }));
      this.emit({ type: "rateLimits.updated", windows, reading: { readAt, windows } });
      return;
    }
    if (n.method === "windows/worldWritableWarning") {
      const { samplePaths, extraCount, failedScan } = n.params;
      const paths = [...samplePaths, ...(extraCount ? [extraCount + " more"] : [])].join(", ");
      this.emitItem({ kind: "notice", level: "warning", text: failedScan ? "Codex could not check which folders anyone on this PC can write to."
        : "Anyone on this PC can write to folders Codex may use: " + paths + ". The Windows sandbox cannot protect them." }, this.turns.id);
      return;
    }
    if (n.method === "thread/started") {
      this.children?.notify(n, this.turns.id);
      this.turns.defer(n);
      return;
    }
    const p = n.params;
    const owner = "threadId" in p && p.threadId ? this.threadOwner(p.threadId) : "root";
    if (owner === "root" && this.turns.defer(n)) return;
    this.children?.notify(n, this.turns.id);
    if (n.method === "serverRequest/resolved") {
      this.requests.resolved(String(n.params.requestId), n.params.threadId);
      return;
    }
    if (owner !== "root") return;
    const turnId = this.turns.translate("turnId" in p ? p.turnId : null);
    if (this.publishRuntimeNotice(n, turnId)) return;

    this.dispatchNotification(n, turnId);
  }

  private dispatchNotification<M extends keyof Notifications>(n: RoutedNotification<M>, turnId: string | null) {
    const handlers = CodexSession.notifications;
    const handler = Object.hasOwn(handlers, n.method) ? handlers[n.method] : undefined;
    if (handler) handler(this, n, turnId);
    else this.liveItems.notify(n, turnId);
  }

  private static readonly notifications: NotificationHandlers = {
    "thread/goal/updated": (session, n) => session.goals?.notify(n),
    "thread/goal/cleared": (session, n) => session.goals?.notify(n),
    "turn/started": (session, n) => session.onTurnStarted(n.params.turn),
    "turn/completed": (session, n) => session.onTurnCompleted(n),
    "item/started": (session, n, turnId) => session.onItem(n, turnId),
    "item/completed": (session, n, turnId) => session.onItem(n, turnId),
    error(session, { params }, turnId) {
      if (params.willRetry) session.emitItem({ kind: "notice", level: "warning", text: params.error.message + " Retrying…" }, turnId);
      else session.emitItem({ kind: "error", message: params.error.message }, turnId);
    },
    warning: (session, n, turnId) => session.emitItem({ kind: "notice", level: "warning", text: n.params.message }, turnId),
    guardianWarning: (session, n, turnId) => session.emitItem({ kind: "notice", level: "warning", text: n.params.message }, turnId),
    configWarning: (session, n, turnId) => session.emitItem({ kind: "notice", level: "warning", text: n.params.summary }, turnId),
    "model/rerouted": (session, n, turnId) => session.emitItem({ kind: "notice", level: "info", text: "Switched to " + n.params.toModel + "." }, turnId),
    "thread/settings/updated": (session, n) => session.selected.updated(n.params.threadSettings),
    "thread/status/changed"(session, n) {
      if (n.params.status.type === "systemError") session.setStatus("error", "Codex reported a system error.");
    },
    "thread/closed": session => session.setStatus("closed"),
    "thread/name/updated"(session, n) {
      const title = n.params.threadName?.trim();
      if (!title) return;
      session.emit({ type: "title.updated", title });
    },
  };

  private onItem(n: Notifications["item/started" | "item/completed"], turnId: string | null) {
    const { item } = n.params;
    this.children?.observe(this.threadId, turnId, item);
    if (turnId) this.observeInputs(turnId, [item]);
    this.liveItems.item(n, turnId);
  }

  private publishRuntimeNotice(n: ServerNotification, turnId: string | null) {
    const notice = runtimeNotice(n, turnId);
    if (n.method === "hook/completed" && !this.isTeam && n.params.threadId === this.threadId) this.hookRuns.completed(n.params);
    if (!notice) return false;
    if (n.method === "item/autoApprovalReview/completed" && this.role === "solo" && !this.guardian.decorate(n.params, notice)) return true;
    this.emit({ type: "item.completed", item: notice });
    return true;
  }

  private emitItem(partial: { kind: "notice"; level: "info" | "warning"; text: string } | { kind: "error"; message: string }, turnId: string | null): void {
    const now = Date.now();
    const item = { id: `local-${randomUUID()}`, turnId, status: "completed", startedAt: now, completedAt: now, ...partial } as Item;
    this.emit({ type: "item.completed", item });
  }

  private supportsAsyncQuestions(): boolean {
    return this.role === "solo";
  }

  private refreshStatus(): void {
    if (this.closed) return;
    this.setStatus(activeStatus(this.requests.blocking, this.turns.busy));
  }

  private setStatus(status: SessionStatus, message?: string, failedTurnId?: string): void {
    if (status === "closed" || status === "error") this.liveItems.abortCompactions(status === "error" ? "failed" : "interrupted");
    this.statusEvents.set(status, message, failedTurnId);
  }

  private emit(event: HarnessEvent): void {
    this.channel.push(event);
  }

  private assertOpen(): void {
    this.connection.assertOpen();
  }
}
