import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { joinInstructions, toolServerBinding, BusyError, EventChannel, StatusEvents, activeStatus, type DispatchOptions, type HarnessEvent,
  type HarnessSession, type SessionConfig, type SteerOptions } from "@terret/harness-api";
import type { ForkPoint, RequestResponse, SessionSettingsPatch, TurnOutcome, Usage, UserInput } from "@terret/protocol";
import { Catalog, type ConfigHooks } from "./catalog.ts";
import { AcpError, Connection, SignInRequired, type Client } from "./connection.ts";
import { Turn, type EventHooks } from "./events.ts";
import { Permissions } from "./permissions.ts";
import { promptParts } from "./input.ts";

export type SessionHooks = ConfigHooks & EventHooks & {
  id: string;
  steer: boolean;
  connect(config: SessionConfig, client: Client): Promise<Connection>;
  release(session: AcpSession): void;
  invalidate(cwd: string): void;
  diagnose(error: unknown): Error;
  instructions(init: acp.InitializeResponse, text: string): Pick<acp.NewSessionRequest, "systemPrompt" | "_meta"> | undefined;
  replayQuietMs: number;
  deferCompletion(calls: readonly acp.ToolCallUpdate[]): number;
  completionError(response: acp.PromptResponse, lastMessage: string): string | undefined;
  titleWaitMs: number;
  namesConversations(): boolean;
  nativeTitle(): void;
  suggestTitle(cwd: string, prompt: string, reply: string): Promise<string | undefined>;
};

export class AcpSession implements HarnessSession {
  readonly harness: string;
  private readonly agent: SessionHooks;
  private config: SessionConfig;
  private nativeId: string;
  private connection?: Connection;
  private closed = false;
  private busy = false;
  private catalogState!: Catalog;
  private readonly channel = new EventChannel<HarnessEvent>();
  private readonly emit = (event: HarnessEvent) => this.channel.push(event);
  private readonly status = new StatusEvents(this.emit);
  private readonly permissions = new Permissions(event => {
    this.emit(event);
    this.status.set(activeStatus(this.permissions.waiting, !!this.turn));
  });
  private turn?: Turn;
  private previousCostUsd?: number;
  /** The last completed turn's prompt and reply, the source for a suggested title. */
  private exchange?: { turnId: string; prompt: string; reply: string };
  private titled = false;
  private titleArrived?: () => void;
  readonly steer?: (input: UserInput, options?: SteerOptions) => Promise<string>;
  private cancellation?: { byUser: boolean; acknowledged?: () => void; resolve(): void; timer: NodeJS.Timeout };
  private deferred?: { response: acp.PromptResponse; timer: NodeJS.Timeout };
  private usage: Usage = { totalTokens: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0,
    reasoningTokens: 0, contextTokens: null, contextWindow: null };

  constructor(agent: SessionHooks, config: SessionConfig, nativeId = "") {
    this.agent = agent;
    this.harness = agent.id;
    this.config = config;
    this.nativeId = nativeId;
    this.previousCostUsd = nativeId ? config.previousCostUsd : 0;
    if (agent.steer) this.steer = this.steerPrompt;
  }

  events() { return this.channel; }
  settings() { return this.catalogState.settings; }
  async catalog() { return this.catalogState.value; }
  handle() { return { harness: this.harness, nativeId: this.nativeId, cwd: this.config.cwd }; }
  get needsRestart() { return !this.connection || this.connection.disconnected; }

  private publish() {
    this.agent.invalidate(this.config.cwd);
    this.emit({ type: "catalog.updated", catalog: this.catalogState.value });
    this.emit({ type: "settings.updated", settings: this.settings() });
  }

  private update(update: acp.SessionUpdate) {
    if (this.catalogState.update(update)) return this.publish();
    if (update.sessionUpdate === "session_info_update" && update.title) {
      this.titled = true;
      this.agent.nativeTitle();
      this.titleArrived?.();
      // The agent's own titles follow the automatic naming setting.
      if (this.config.autoTitle?.() !== false) this.emit({ type: "title.updated", title: update.title });
    }
    if (update.sessionUpdate === "usage_update") {
      const { used, size, cost } = update;
      this.usage = { ...this.usage, contextTokens: used, contextWindow: size,
        ...(cost && { cost: { amount: cost.amount, currency: cost.currency } }) };
      let turn;
      if (cost?.currency === "USD" && this.turn) {
        const turnId = this.turn.id;
        this.usage.costBaseline = { turnId, totalUsd: cost.amount };
        if (this.previousCostUsd !== undefined && cost.amount >= this.previousCostUsd)
          turn = { turnId, costUsd: cost.amount - this.previousCostUsd };
      }
      this.emit({ type: "usage.updated", usage: this.usage, turn });
    }
    this.turn?.update(update);
    if (this.deferred && this.turn && !this.agent.deferCompletion([...this.turn.calls.values()]))
      this.complete(this.deferred.response);
  }

  async activate() {
    const config = this.config;
    const binding = toolServerBinding(config);
    let connection: Connection | undefined;
    let opening = true;
    let lastUpdate = Date.now();
    const pending: acp.SessionNotification[] = [];
    try {
      connection = await this.agent.connect(config, {
        update: notification => {
          if (opening) {
            lastUpdate = Date.now();
            const kind = notification.update.sessionUpdate;
            if (kind === "available_commands_update" || kind === "current_mode_update" || kind === "config_option_update")
              pending.push(notification);
          } else if (connection === this.connection && notification.sessionId === this.nativeId) {
            this.update(notification.update);
          }
        },
        permission: async (req, signal) => !opening && connection === this.connection &&
            req.sessionId === this.nativeId && this.turn && !this.cancellation
          ? this.permissions.request(this.turn, req, signal) : { outcome: { outcome: "cancelled" } },
      });
      if (this.closed) throw new AcpError("This conversation is closed.");
      const caps = connection.capabilities;
      if (binding.servers.length && !caps.mcpCapabilities?.http)
        throw new AcpError("The agent no longer accepts HTTP tools. Try reconnecting.");
      // The agent approves per action, so a stricter or looser team permission cannot be honored.
      if (config.role === "teamMember" && config.mode !== "ask")
        throw new AcpError("This agent only supports the Ask permission in a team.");
      const text = joinInstructions(config.instructions, ...config.teamInstructions ?? [], config.soloInstructions?.());
      const instructions = text ? this.agent.instructions(connection.init, text) : undefined;
      if (config.teamInstructions?.length && !instructions)
        throw new AcpError("The agent no longer accepts team instructions. Try reconnecting.");
      const params = { cwd: config.cwd, mcpServers: binding.servers.map(({ name, url, token }) => ({
        name, url, type: "http" as const, headers: [{ name: "Authorization", value: "Bearer " + token }],
      })),
        ...instructions };
      const catalog = new Catalog(caps, this.agent);
      this.connection = connection;
      connection.signal.addEventListener("abort", binding.revoke, { once: true });
      void connection.closed.then(() => {
        binding.revoke();
        if (this.connection !== connection) return;
        this.connection = undefined;
        if (this.turn) {
          this.turn.failure = "exit";
          this.finish("failed", "The ACP agent disconnected.");
        }
        if (!this.closed) this.status.set("error", "The ACP agent disconnected.");
      });
      if (!this.nativeId) {
        const response = await connection.request("session/new", params);
        if (!response.sessionId) throw new AcpError("The agent returned no conversation ID.");
        this.nativeId = response.sessionId;
        catalog.replace(response);
      } else if (caps.sessionCapabilities?.resume) {
        catalog.replace(await connection.request("session/resume", { ...params, sessionId: this.nativeId }));
      } else if (caps.loadSession) {
        catalog.replace(await connection.request("session/load", { ...params, sessionId: this.nativeId }) ?? {});
        const quiet = this.agent.replayQuietMs;
        const deadline = Date.now() + 2000;
        lastUpdate = Date.now();
        while (Date.now() - lastUpdate < quiet && Date.now() < deadline) await delay(quiet);
      } else {
        throw new AcpError("This agent cannot resume a saved conversation. Start a new conversation.");
      }
      // ACP replay lacks stable turn identities. Preserve the stored Terret transcript
      // and take only authoritative configuration and command updates from replay.
      for (const event of pending) if (event.sessionId === this.nativeId) catalog.update(event.update);
      pending.length = 0;
      this.catalogState = catalog;
      opening = false;
      await catalog.apply(connection, this.nativeId, {
        model: config.model, effort: config.effort, adapterOptions: config.options?.adapterOptions,
      });
      if (this.closed || connection.disconnected) throw new AcpError("The ACP agent disconnected.");
      this.emit({ type: "session.ready", nativeId: this.nativeId, cwd: config.cwd, settings: this.settings() });
      this.emit({ type: "catalog.updated", catalog: catalog.value });
      this.status.set("idle");
    } catch (error) {
      binding.revoke();
      connection?.close();
      this.connection = undefined;
      throw this.agent.diagnose(error);
    }
  }

  private async ready() {
    if (this.closed) throw new AcpError("This conversation is closed.");
    if (this.needsRestart) {
      if (!this.catalogState.value.availability?.nativeResume)
        throw new AcpError("This agent cannot resume. Start a new conversation.");
      if (this.config.onRestart) this.config = await this.config.onRestart(this.nativeId);
      else if (this.config.toolServers?.length) throw new AcpError("Reconnect to obtain fresh tool access.");
      await this.activate();
    }
    return this.connection!;
  }

  async fork(point?: ForkPoint) {
    if (point) throw new AcpError("This agent can only fork the full conversation.");
    const connection = await this.ready();
    if (!this.catalogState.value.availability?.fork) throw new AcpError("This agent cannot fork conversations.");
    const { sessionId } = await connection.request("session/fork", {
      sessionId: this.nativeId, cwd: this.config.cwd, mcpServers: [],
    }).catch(error => { throw this.agent.diagnose(error); });
    if (!sessionId || sessionId === this.nativeId) throw new AcpError("The agent did not create a separate conversation.");
    if (connection.capabilities.sessionCapabilities?.close)
      await connection.request("session/close", { sessionId }, 1000).catch(() => {});
    return { ...this.handle(), nativeId: sessionId };
  }

  async send(input: UserInput, options?: DispatchOptions) {
    if (this.busy || this.turn) throw new BusyError();
    this.busy = true;
    try {
      const connection = await this.ready();
      if (options?.expectedNativeId && options.expectedNativeId !== this.nativeId)
        throw new AcpError("The native conversation has changed.");
      const prompt = await promptParts(input, this.catalogState.value.availability!);
      const turn = new Turn(this.emit, this.agent);
      const check = await options?.beforeDispatch?.();
      if (this.closed || connection.disconnected) throw new AcpError("The ACP agent disconnected.");
      check?.();
      this.turn = turn;
      this.dispatch(turn, prompt, input, options);
      this.status.set("working");
      return { turnId: turn.id };
    } finally { this.busy = false; }
  }

  private async steerPrompt(input: UserInput, options?: SteerOptions) {
    const turn = this.turn;
    if (!turn || options?.expectedTurnId && options.expectedTurnId !== turn.id) throw new BusyError();
    const prompt = await promptParts(input, this.catalogState.value.availability!);
    const check = await options?.beforeDispatch?.();
    if (this.turn !== turn || this.cancellation || this.deferred) throw new BusyError();
    check?.();
    turn.completeMessage();
    return this.dispatch(turn, prompt, input, options);
  }

  private dispatch(turn: Turn, prompt: acp.ContentBlock[], input: UserInput, options?: DispatchOptions) {
    const result = this.connection!.prompt({ sessionId: this.nativeId, prompt });
    const id = randomUUID();
    turn.accept(id, input, options);
    void result.then(response => {
      if (this.turn !== turn) return;
      // A steer and the original prompt may settle in either order.
      turn.prompts--;
      if (turn.prompts && response.stopReason === "end_turn") return;
      const ms = response.stopReason === "end_turn" && this.agent.deferCompletion([...turn.calls.values()]);
      if (ms) this.deferred = { response, timer: setTimeout(() => this.complete(response), ms) };
      else this.complete(response);
    }).catch(error => {
      if (this.turn !== turn) return;
      const problem = this.agent.diagnose(error);
      if (problem instanceof SignInRequired) turn.failure = "auth";
      else if (this.connection?.disconnected) turn.failure = "exit";
      this.finish("failed", problem.message);
    });
    return id;
  }

  private complete(response: acp.PromptResponse) {
    if (!this.turn) return;
    const { stopReason, usage } = response;
    if (usage) {
      this.usage = { ...this.usage, totalTokens: usage.totalTokens, inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens, reasoningTokens: usage.thoughtTokens ?? 0, cachedInputTokens: usage.cachedReadTokens ?? 0 };
      this.emit({ type: "usage.updated", usage: this.usage });
    }
    if (stopReason === "cancelled") return this.finish("interrupted", null, true);
    const error = this.agent.completionError(response, this.turn.lastAssistantMessage)
      ?? (stopReason === "end_turn" ? null : "Agent stopped: " + stopReason);
    this.finish(error ? "failed" : "completed", error);
  }

  private finish(outcome: TurnOutcome, error: string | null, acknowledged = false) {
    const turn = this.turn;
    if (!turn) return;
    const cancel = this.cancellation;
    this.cancellation = undefined;
    clearTimeout(cancel?.timer);
    clearTimeout(this.deferred?.timer);
    this.deferred = undefined;
    this.turn = undefined;
    this.previousCostUsd = this.usage.costBaseline?.turnId === turn.id ? this.usage.costBaseline.totalUsd : undefined;
    if (outcome === "completed") this.exchange = { turnId: turn.id, prompt: turn.prompt, reply: turn.lastAssistantMessage };
    if (acknowledged) cancel?.acknowledged?.();
    this.permissions.cancel();
    turn.finish(outcome, error, outcome !== "completed" && cancel?.byUser);
    this.status.set("idle");
    cancel?.resolve();
  }

  async interrupt(byUser = true, expectedTurnId?: string, acknowledged?: () => void) {
    if (!this.turn || expectedTurnId && this.turn.id !== expectedTurnId) return;
    if (this.cancellation) throw new BusyError();
    const connection = this.connection!;
    await new Promise<void>(resolve => {
      this.cancellation = { byUser, acknowledged, resolve, timer: setTimeout(() => {
        connection.close();
        this.finish("failed", "The agent did not acknowledge cancellation and was stopped.");
      }, 3000) };
      this.permissions.cancel();
      void connection.cancel(this.nativeId).catch(() => connection.close());
    });
  }

  /** Asks only agents that have not named a conversation themselves, after giving this one a moment to do so. */
  async suggestTitle(turnId: string) {
    const exchange = this.exchange;
    if (exchange?.turnId !== turnId || !exchange.prompt.trim() || !exchange.reply.trim()) return;
    if (!this.titled && !this.agent.namesConversations()) await new Promise<void>(resolve => {
      const timer = setTimeout(done, this.agent.titleWaitMs);
      function done() { clearTimeout(timer); resolve(); }
      this.titleArrived = done;
    }).finally(() => { this.titleArrived = undefined; });
    if (this.titled || this.agent.namesConversations() || this.closed) return;
    return this.agent.suggestTitle(this.config.cwd, exchange.prompt, exchange.reply);
  }

  /** ACP has no rename request. The title stays in Terret. */
  async setSuggestedTitle(_title: string) {}

  async respond(id: string, response: RequestResponse) { this.permissions.respond(id, response); }

  async updateSettings(patch: SessionSettingsPatch) {
    if (this.busy || this.turn) throw new BusyError();
    this.busy = true;
    try {
      const connection = await this.ready();
      try { await this.catalogState.apply(connection, this.nativeId, patch); }
      catch (error) { throw this.agent.diagnose(error); }
      finally { this.publish(); }
      return this.settings();
    } finally { this.busy = false; }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    const connection = this.connection;
    this.finish("interrupted", null);
    if (connection) {
      if (this.nativeId && connection.capabilities.sessionCapabilities?.close && !connection.disconnected)
        await connection.request("session/close", { sessionId: this.nativeId }, 1000).catch(() => {});
      connection.close();
      await connection.closed;
    }
    this.agent.release(this);
    this.channel.close();
  }
}
