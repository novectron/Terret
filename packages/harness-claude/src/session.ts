import { activeStatus, StatusEvents, type NativeFileRewind } from "@terret/harness-api";
import { randomUUID } from "node:crypto";
import { BusyError, jobChanged, EventChannel, RequestNotPendingError, type DispatchOptions, type ForkHandle,
  type HarnessEvent, type HarnessSession, type PersistenceHandle, type SessionConfig, type SteerOptions } from "@terret/harness-api";
import { type CodeReview, type ContextReading, type ForkPoint, type GoalPatch, type Item,
  type HookChange, type HookReveal, type McpServer, type RequestResponse, type SessionSettings, type SessionStatus,
  type UserInput, type UserInputOptions } from "@terret/protocol";
import { ClaudeChildren } from "./child-work.ts";
import { reviewCommand, supportsReview, reviewTargets, type ClaudeReview } from "./code-review.ts";
import { claudeCommand } from "./configuration.ts";
import { forkHistory, rewindClaudeFiles, rewindHistory } from "./history.ts";
import { changeClaudeHook, claudeHooks, revealClaudeHook } from "./hooks.ts";
import { mcpDetails, mcpServer } from "./mcp.ts";
import { ClaudeSettings } from "./live-settings.ts";
import { ClaudeQuery } from "./query.ts";
import type { ClaudeSessionDeps } from "./query-types.ts";
import { ClaudeTurns } from "./run.ts";
import { ClaudeMessages } from "./translate.ts";
import { claudeLiveLayers, claudeWorkspace } from "./workspace.ts";

/**
 * One Claude Code conversation: a long-lived Agent SDK query fed by an input
 * queue (streaming input mode). Turns are delimited by our own user messages
 * and the SDK's `result`. If the CLI process dies, the next send resumes the
 * conversation in a new query.
 */
export class ClaudeSession implements HarnessSession {
  readonly harness = "claude";
  private readonly channel = new EventChannel<HarnessEvent>();
  private readonly deps: ClaudeSessionDeps;
  private readonly cwd: string;
  private readonly live: ClaudeSettings;
  private readonly messages: ClaudeMessages;
  private readonly turns: ClaudeTurns;
  private readonly query: ClaudeQuery;
  private readonly children = new ClaudeChildren(event => this.emit(event.type === "child.updated" ? { ...event, child: { ...event.child, ownerNativeId: this.sessionId } } : event));
  private readonly statusEvents = new StatusEvents(event => this.emit(event));
  private closed = false;
  private nativeTitle?: string;

  private constructor(deps: ClaudeSessionDeps, config: SessionConfig, sessionId: string) {
    this.deps = deps;
    this.cwd = config.cwd;
    this.children.restore(config.savedChildren ?? []);
    this.live = new ClaudeSettings(config, deps, { config: () => this.query.config, emit: event => this.emit(event),
      warn: text => this.messages.emitItem({ kind: "notice", level: "warning", text }, null) });
    this.turns = new ClaudeTurns(this.live, { config: () => this.query.config, nativeId: () => this.sessionId,
      emit: event => this.emit(event), turnStarted: () => this.setStatus("working"),
      refreshStatus: () => this.refreshStatus(), readTitle: () => this.readTitle() });
    this.messages = new ClaudeMessages(this.turns, {
      cwd: this.cwd, children: this.children, live: this.live,
      config: () => this.query.config, nativeId: () => this.sessionId,
      reportIdentity: (id, reason) => this.query.reportIdentity(id, reason),
      emit: event => this.emit(event), logGoalError: err => this.logGoalError(err),
    });
    this.query = new ClaudeQuery(deps, this.live, this.turns, this.messages, this.children, config, sessionId, {
      cwd: this.cwd,
      assertOpen: () => this.assertOpen(), refreshStatus: () => this.refreshStatus(), refreshGoal: () => this.refreshGoal(),
      logGoalError: err => this.logGoalError(err), emit: event => this.emit(event),
      failed: (message, turnId) => this.setStatus("error", message + " It will restart with your next message.", turnId),
    });
  }

  static start(deps: ClaudeSessionDeps, config: SessionConfig): ClaudeSession {
    // Pre-assigning the id gives us a stable handle before the first turn.
    const s = new ClaudeSession(deps, config, randomUUID());
    s.query.open({ sessionId: s.sessionId });
    if (config.instructionState?.enabled) config.instructionState.saveSource("system");
    return s;
  }

  static resume(deps: ClaudeSessionDeps, handle: PersistenceHandle, config: SessionConfig): ClaudeSession {
    const s = new ClaudeSession(deps, { ...config, cwd: config.folders?.cwd ?? handle.cwd }, handle.nativeId);
    s.query.open({ resume: handle.nativeId });
    return s;
  }

  // ── HarnessSession ────────────────────────────────────────────────

  private get isTeam() { return this.query.isTeam; }
  private get sessionId() { return this.query.nativeId; }

  events(): AsyncIterable<HarnessEvent> {
    return this.channel;
  }

  handle(): PersistenceHandle {
    return { harness: "claude", nativeId: this.sessionId, cwd: this.cwd };
  }

  async readWorkspace() {
    await this.live.work;
    this.live.assertPermission();
    return claudeWorkspace(this.query.current?.q, this.cwd, this.live.current.extraRoots ?? []);
  }

  readSettingsLayers() { return claudeLiveLayers(this.query.current?.q); }

  async readPermission() {
    await this.live.work;
    return this.live.current.permissionReport;
  }

  settings(): SessionSettings {
    return this.live.snapshot();
  }

  get needsRestart(): boolean {
    return !this.query.current;
  }

  async send(input: UserInput, options?: DispatchOptions): Promise<{ turnId: string | null }> {
    this.assertOpen();
    return { turnId: await this.startTurn(input, options) };
  }

  private async recoverGoalChannel() {
    if (!this.query.current?.goals?.expired) return;
    if (this.turns.busy) throw new BusyError();
    await this.query.restart({ resume: this.sessionId });
  }

  async refreshGoal() {
    if (this.turns.active) return;
    await this.recoverGoalChannel();
    await this.live.work;
    const run = this.query.current;
    if (run && await run.goalReady && !run.signal.aborted && !this.turns.active) await run.goals?.refresh().catch(err => this.logGoalError(err));
  }

  async updateGoal(patch: GoalPatch | null, options?: DispatchOptions) {
    await this.recoverGoalChannel();
    const run = await this.query.ensure();
    await this.live.work;
    const goals = run.goals;
    if (!goals || !await run.goalReady || run.signal.aborted) throw new Error("Goal is unavailable in this Claude Code session.");
    await goals.update(patch, () => {
      if (this.turns.busy || run.signal.aborted) throw new BusyError();
    }, command => this.startTurn([{ type: "text", text: command }], options), options?.beforeDispatch);
  }

  private logGoalError(err: unknown) {
    if (!this.closed) this.deps.log("warn", "could not read Claude goal", { err: String(err) });
  }

  nativeSchedules() { return this.query.current?.schedules ?? []; }

  readonly tasks = {
    list: () => { return this.query.current?.backgroundTasks ?? []; },
    output: async (nativeId: string, actionId?: string) => {
      const run = this.query.current;
      if (!run || !run.backgroundTasks.some(task => task.nativeId === nativeId && task.logs &&
          (actionId === undefined || task.actionId === actionId)))
        throw jobChanged();
      const result = await run.q.getTaskOutput(nativeId);
      if (typeof result?.output !== "string") throw new Error("Claude Code did not return task output.");
      return result.output;
    },
    stop: async (nativeId: string, actionId?: string) => {
      const run = this.query.current;
      if (!run || !run.backgroundTasks.some(task => task.nativeId === nativeId && task.stop &&
          (actionId === undefined || task.actionId === actionId)))
        throw jobChanged();
      await run.q.stopTask(nativeId);
    },
  };

  async review(review: CodeReview, options?: DispatchOptions) {
    if (!review.effort || !reviewTargets.some(type => type === review.target.type)) throw new Error("Choose a supported review target and effort.");
    this.assertOpen();
    const run = await this.query.ensure();
    // The server has already validated the PR options, and the command carries a qualified target.
    if (this.isTeam ||
        review.target.type !== "pullRequest" && !await supportsReview(run.q) || run.signal.aborted) {
      throw new Error("Code review is unavailable in this Claude Code session.");
    }
    return { turnId: await this.startTurn([{ type: "text", text: reviewCommand(review as ClaudeReview) }], options) };
  }

  async steer(input: UserInput, options?: SteerOptions): Promise<string | void> {
    this.assertOpen();
    const turn = this.turns.active;
    const run = this.query.current;
    if (!run || !turn || (options?.expectedTurnId !== undefined && turn.id !== options.expectedTurnId)) throw new BusyError();
    if (run.replay) await run.replay;
    await this.live.work;
    await run.assertTeamReady();
    const check = await options?.beforeDispatch?.();
    if (this.turns.active !== turn || this.query.current !== run || turn.interrupted) throw new BusyError();
    check?.();
    return this.turns.steer(run, turn, input, options);
  }

  async stopChild(childId: string, taskId: string) {
    const q = this.query.current?.q;
    if (!q) throw new Error("This Claude task is no longer running");
    await this.children.stop(childId, taskId, id => q.stopTask(id));
  }

  interrupt(byUser = false, expectedTurnId?: string, onAcknowledged?: () => void) {
    return this.turns.interrupt(this.query.current, byUser, expectedTurnId, onAcknowledged);
  }

  async respond(requestId: string, response: RequestResponse): Promise<void> {
    if (!this.query.current) throw new RequestNotPendingError(requestId);
    await this.query.current.requests.respond(requestId, response);
  }

  async updateSettings(patch: Partial<SessionSettings>): Promise<SessionSettings> {
    const run = patch.adapterOptions?.outputStyle !== undefined ? await this.query.ensure() : this.query.current;
    return this.live.update(patch, run);
  }

  async refreshEffort(): Promise<void> {
    if (this.query.current) await this.live.refreshEffort(this.query.current);
  }

  async applyNativeConfig(edit: import("@terret/protocol").NativeEdit) {
    if (edit.key !== "outputStyle" || !edit.value || !this.settings().availableOutputStyles?.includes(edit.value)) return false;
    await this.updateSettings({ adapterOptions: { outputStyle: edit.value } });
    return true;
  }

  async reloadOutputStyles(): Promise<SessionSettings> {
    return this.live.reloadOutputStyles(await this.query.ensure());
  }

  async reloadExtensions(kind: "plugins" | "skills") {
    const run = this.query.current;
    const q = run?.q;
    if (!q) return false;
    if (kind === "plugins") {
      const result = await q.reloadPlugins({ refuseIfBusy: true });
      return result.error_count === 0 && !result.held;
    }
    return !!await q.reloadSkills();
  }

  async readContextUsage(): Promise<ContextReading> {
    const run = this.query.current;
    const q = run?.q;
    if (!run || !q) throw new Error("Open the session to read its context breakdown.");
    if (this.turns.active || run.expected.size) throw new BusyError();
    const usage = await q.getContextUsage({ detail: "full" });
    run?.signal.throwIfAborted();
    return {
      used: usage.totalTokens, window: usage.rawMaxTokens, percentage: usage.percentage, recordedAt: Date.now(),
      categories: usage.categories.map(row => ({
        name: row.name, tokens: row.tokens, deferred: row.kind === "deferred" || row.isDeferred === true,
      })),
    };
  }

  async fork(point?: ForkPoint, sourceItems: Item[] = []): Promise<ForkHandle> {
    this.assertOpen();
    return forkHistory(this.deps, this.handle(), this.transcriptCwd, point, sourceItems);
  }

  async rewindFiles(turnId: string, dryRun = false): Promise<NativeFileRewind> {
    this.assertOpen();
    if (this.turns.active) throw new Error("Stop the running turn before restoring files");
    const { q } = await this.query.ensure();
    return rewindClaudeFiles(q, turnId, dryRun);
  }

  async rewind(turnId: string, _prompts?: unknown, dropped: string[] = [turnId]): Promise<void> {
    this.assertOpen();
    if (this.turns.active) throw new Error("Stop the running turn before rewinding");
    const previousId = this.sessionId;
    const { anchor, retained } = await rewindHistory(this.deps, this.sessionId, this.transcriptCwd, turnId);
    await this.query.restart(anchor ? { resume: this.sessionId, resumeSessionAt: anchor } : { sessionId: randomUUID() });
    const state = this.query.config.instructionState;
    if (state) {
      state.invalidate(previousId, dropped);
      const source = state.source();
      if (source && dropped.includes(source)) state.saveSource(null);
      else if (this.sessionId !== previousId) state.saveSource(state.enabled ? "system" : null);
    }
    this.turns.retainDocuments(retained);
    this.emit({ type: "history.reset", reason: "rewind" });
  }

  async compact(options?: DispatchOptions & { instructions?: string }): Promise<void> {
    const input: UserInput = [{ type: "text", text: options?.instructions ? `/compact ${options.instructions}` : "/compact" }];
    this.assertOpen();
    await this.startTurn(input, this.isTeam ? { ...options, origin: "other" } : options, true);
  }

  readonly configuration = {
    mcpStatus: async (): Promise<McpServer[]> => {
      this.assertOpen();
      const run = await this.query.ensure();
      const list = await run.q.mcpServerStatus();
      return list.map(s => {
        const row = mcpServer(s);
        if (this.isTeam || this.query.config.toolServers?.some(tool => tool.name === s.name)) delete row.enabled;
        return row;
      });
    },
    mcpDetails: async (name: string) => {
      const run = await this.query.ensure();
      return mcpDetails(run.q, name);
    },
    mcpReconnect: async (name: string) => {
      this.assertOpen();
      const run = await this.query.ensure();
      await run.q.reconnectMcpServer(name);
    },
    hooks: () => {
      return claudeHooks(this.hookQuery(), this.cwd, this.query.current?.hookRuns ?? []);
    },
    revealHook: (reveal: HookReveal) => {
      return revealClaudeHook(this.hookQuery(), this.cwd, reveal);
    },
    changeHook: (change: HookChange) => {
      const run = claudeCommand(this.deps.launchOptions(), this.cwd);
      return this.live.queue(() => changeClaudeHook(this.hookQuery(), run, this.cwd, change));
    },
  };

  private hookQuery() {
    const run = this.query.current;
    if (!run) return;
    const { settingSources, executableArgs } = run.effortScope;
    // CLI overrides can change the sources the SDK requested.
    const allSettingSources = !executableArgs?.some(arg => /^--setting-sources(?:=|$)/.test(arg)) &&
      (["user", "project", "local"] as const).every(source => settingSources?.includes(source));
    return { getHooksListing: () => run.q.getHooksListing(), allSettingSources };
  }
  async instructionSources() {
    const run = await this.query.ensure();
    const usage = await run.q.getContextUsage({ detail: "summary" }).catch(() => undefined);
    run.signal.throwIfAborted();
    const files = new Map(run.loadedInstructions);
    for (const file of usage?.memoryFiles ?? []) {
      if (file.path && !files.has(file.path)) files.set(file.path, { path: file.path, scope: file.type });
    }
    return usage || files.size ? [...files.values()] : undefined;
  }

  async close(reason?: "server-restart"): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.query.close(reason === "server-restart");
    this.setStatus("closed");
    this.channel.close();
  }

  private async startTurn(input: UserInput, options?: DispatchOptions, compact = false): Promise<string> {
    const run = this.query.current ?? await this.query.ensure();
    return this.turns.start(run, input, options, compact);
  }

  private get transcriptCwd() { return this.live.current.transcriptCwd ?? this.cwd; }

  /** Claude Code writes its generated title into the transcript during a turn and reports no event for it. */
  private readTitle(): void {
    const id = this.sessionId;
    this.deps.sessionTitle(id, this.transcriptCwd).then(title => {
      title = title?.split(/\r?\n/, 1)[0]!.trim();
      if (!title || this.closed || id !== this.sessionId || title === this.nativeTitle) return;
      this.nativeTitle = title;
      this.emit({ type: "title.updated", title });
    }, () => {});
  }

  private refreshStatus(): void {
    if (this.closed) return;
    this.setStatus(activeStatus(!!this.query.current?.requests.waiting, !!this.turns.active));
  }

  private setStatus(status: SessionStatus, message?: string, failedTurnId?: string): void {
    this.statusEvents.set(status, message, failedTurnId);
  }

  private emit(event: HarnessEvent): void {
    this.channel.push(event);
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("Session is closed");
  }
}
