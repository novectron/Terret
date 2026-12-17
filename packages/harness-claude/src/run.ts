import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import type { Options, SDKUserMessage, SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { BusyError, jobChanged, EventChannel, type DispatchOptions, type HarnessEvent, type PushedInput, type SessionConfig } from "@terret/harness-api";
import { killProcessTree, trackCli } from "@terret/platform";
import { sentDocumentUsage, type CompactionItem, type DocumentUsage, type HookInventory, type InstructionSource,
  type Item, type NativeActiveWork, type NativeSchedule, type TurnKind, type UserInput, type UserInputOptions } from "@terret/protocol";
import type { EffortScope } from "./effort.ts";
import type { ClaudeGoals } from "./goals.ts";
import type { ClaudeSettings } from "./live-settings.ts";
import { toSdkUserMessage, type changesFromInput } from "./mapping.ts";
import type { ClaudePreamble } from "./preamble.ts";
import type { ClaudeSessionDeps, QueryLike } from "./query-types.ts";
import type { ClaudeRequests } from "./requests.ts";
import type { ResumeRecovery } from "./resume-recovery.ts";
import { echoedUuids, TurnBinding, type TurnFrame } from "./team-ledger.ts";
import { ClaudeStreamBlocks } from "./tool-input.ts";
import type { ClaudeMessages } from "./translate.ts";

export class ClaudeRun {
  readonly id = randomUUID();
  private readonly controller = new AbortController();
  private readonly processes = new Map<ChildProcess, { exited: Promise<void>; kill(): void }>();
  private exiting?: Promise<void>;
  readonly signal = this.controller.signal;
  readonly input = new EventChannel<SDKUserMessage>();
  q!: QueryLike;
  goals?: ClaudeGoals;
  goalReady?: Promise<boolean>;
  recovery?: ResumeRecovery;
  replay?: Promise<void>;
  schedules: NativeSchedule[] = [];
  backgroundTasks: NativeActiveWork[] = [];
  readonly loadedInstructions = new Map<string, InstructionSource>();
  hookRuns: HookInventory["runs"] = [];
  effortScope: EffortScope = {};
  effortReset = false;
  teamReadiness?: Promise<string | undefined>;

  async assertTeamReady() {
    const reason = await this.teamReadiness;
    this.signal.throwIfAborted();
    if (reason) throw new Error(reason);
  }
  readonly expected = new Map<string, PushedInput>();
  requests!: ClaudeRequests;
  readonly items = new Map<string, Item>();
  preamble!: ClaudePreamble;
  compaction?: { item: CompactionItem; boundaryId?: string; statusConfirmed: boolean };
  readonly agentTurns = new Map<string, string>();
  readonly childEdits = new Map<string, { turnId: string; name: string; changes: ReturnType<typeof changesFromInput> }>();
  readonly stream = new ClaudeStreamBlocks();
  contextWindow: number | null = null;
  contextReadAt?: number;
  contextTokens: number | null = null;

  submit(message: SDKUserMessage, config: SessionConfig, sessionId: string, beforeDispatch?: DispatchOptions["beforeDispatch"]) {
    this.preamble.prepend(config, sessionId, message);
    this.recovery?.inputs.push({ message, beforeDispatch });
    if (!this.recovery?.ending) this.input.push(message);
  }

  /** Own stderr and process exit separately from the SDK iterator. */
  spawn(o: SpawnOptions, stderr: Options["stderr"], log: ClaudeSessionDeps["log"]): SpawnedProcess {
    // Let the SDK request graceful stdin shutdown before the abort or timeout kills the tree.
    const child = spawn(o.command, o.args, { cwd: o.cwd, env: o.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    trackCli(child);
    const kill = () => { if (child.exitCode === null && child.signalCode === null) killProcessTree(child.pid); };
    const exited = new Promise<void>(resolve => {
      // Missing-resume diagnostics may arrive after exit but before stderr closes.
      child.once(stderr ? "close" : "exit", resolve);
      child.once("error", () => resolve());
    });
    this.processes.set(child, { exited, kill });
    o.signal.addEventListener("abort", kill, { once: true });
    void exited.then(() => {
      this.processes.delete(child);
      o.signal.removeEventListener("abort", kill);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (data: string) => stderr?.(data));
    child.once("error", (error: NodeJS.ErrnoException) => log("warn", "Claude Code process failed", { code: error.code }));
    child.once("exit", (code, signal) => {
      if (code !== null && code !== 0) log("warn", "Claude Code process exited unsuccessfully", { code, signal });
    });
    return child;
  }

  get hasRunningProcesses() { return this.processes.size > 0; }

  private async waitForExit() {
    if (!this.processes.size) return;
    const kill = setTimeout(() => {
      for (const process of this.processes.values()) process.kill();
    }, 4000);
    let deadline: NodeJS.Timeout | undefined;
    try {
      await Promise.race([Promise.all([...this.processes.values()].map(process => process.exited)),
        new Promise<void>(resolve => { deadline = setTimeout(resolve, 6000); })]);
    } finally {
      clearTimeout(kill);
      clearTimeout(deadline);
    }
  }

  closeQuery() {
    if (!this.exiting) {
      this.input.close();
      this.q.close();
      this.exiting = this.waitForExit();
    }
    return this.exiting;
  }

  abort() {
    this.controller.abort(new Error("The Claude Code session restarted."));
    this.goals?.close();
    this.input.close();
  }
}

type TurnHost = {
  config(): SessionConfig;
  nativeId(): string;
  emit(event: HarnessEvent): void;
  turnStarted(): void;
  refreshStatus(): void;
  readTitle(): void;
};

export type ActiveTurn = { id: string; interrupted: boolean; stoppedByUser?: boolean; binding?: TurnBinding; kind?: TurnKind;
  rateLimitResetAt?: number | null; failure?: "auth" | "exit"; hasAnswer?: boolean };

export type TurnOutcome = "completed" | "interrupted" | "failed";

export class ClaudeTurns {
  active: ActiveTurn | null = null;
  private interruptsPending = 0;
  private readonly documentPrompts = new Map<string, DocumentUsage>();
  private documentRevision?: number;

  private readonly live: ClaudeSettings;
  private get isTeam() { return this.host.config().role === "teamMember"; }

  private readonly host: TurnHost;

  constructor(live: ClaudeSettings, host: TurnHost) {
    this.live = live;
    this.host = host;
  }

  get busy() { return !!this.active || this.interruptsPending > 0; }

  retainDocuments(kept?: ReadonlySet<string>) {
    if (!kept) this.documentPrompts.clear();
    else for (const id of this.documentPrompts.keys()) if (!kept.has(id)) this.documentPrompts.delete(id);
  }

  async interrupt(run: ClaudeRun | undefined, byUser = false, expectedTurnId?: string, onAcknowledged?: () => void): Promise<{ stillQueued: string[] } | void> {
    if (expectedTurnId && (!run || this.active?.id !== expectedTurnId))
      throw jobChanged();
    if (!run || (!this.active && !run.expected.size)) return;
    const turn = this.active;
    if (turn && !onAcknowledged) {
      turn.interrupted = true;
      if (byUser) turn.stoppedByUser = true;
    }
    if (!this.isTeam) {
      await run.q.interrupt();
      if (onAcknowledged && turn) {
        turn.interrupted = true;
        if (byUser) turn.stoppedByUser = true;
        onAcknowledged();
      }
      return;
    }
    // A result (and even the survivors' first echo) can arrive before the receipt.
    const pending = new Set(run.expected.keys());
    const pushed = this.active?.binding?.pushed ?? pending;
    this.interruptsPending++;
    try {
      const receipt = await run.q.interrupt();
      if (!receipt?.still_queued) throw new Error("Claude Code did not confirm which messages are still queued after stopping.");
      if (run.signal.aborted) return;
      const survivors = new Set(receipt.still_queued.filter((id) => pushed.has(id) || run.expected.has(id)));
      for (const id of pending) {
        if (survivors.has(id)) continue;
        run.expected.delete(id);
        run.preamble.prune(id);
      }
      return { stillQueued: [...survivors] };
    } finally {
      this.interruptsPending--;
    }
  }

  async start(run: ClaudeRun, input: UserInput, options?: DispatchOptions, compact = false): Promise<string> {
    if (run.replay) await run.replay;
    await this.live.work;
    await run.assertTeamReady();
    if (options?.beforeDispatch) (await options.beforeDispatch())();
    run.signal.throwIfAborted();
    if (this.busy || run.expected.size) throw new BusyError();
    // The transcript must retain the delegation receipt even if the host loses the send acknowledgment.
    const turnId = (this.isTeam || options?.beforeDispatch ? options?.clientMessageId : undefined) ?? randomUUID();
    const binding = this.isTeam ? new TurnBinding(run.expected, compact ? turnId : undefined) : undefined;
    const prepared = this.prepareInput(input, turnId, binding && options);
    this.pushInput(run, prepared.message, options?.beforeDispatch);
    if (compact && run.compaction?.item.status === "completed") run.compaction = undefined;
    binding?.expectInput(turnId, options);
    const kind = binding?.pushed.get(turnId)?.kind;
    this.active = { id: turnId, interrupted: false, binding, kind };
    this.host.emit({ type: "turn.started", turnId, ...(binding && { dispatchId: turnId, ...(!compact && { dispatchPending: true as const }), kind, echoed: [], folded: [] }) });
    this.emitUserMessage(turnId, turnId, prepared.input, options?.clientMessageId);
    this.host.turnStarted();
    return turnId;
  }

  steer(run: ClaudeRun, turn: ActiveTurn, input: UserInput, options?: DispatchOptions) {
    // "next" joins the running turn after the current step. "now" would cancel the
    // tool calls in flight and report them to the model as a user refusal.
    const binding = turn.binding;
    const uuid = (binding || options?.beforeDispatch ? options?.clientMessageId : undefined) ?? randomUUID();
    const prepared = this.prepareInput(input, uuid, binding && options, "next");
    this.pushInput(run, prepared.message, options?.beforeDispatch);
    binding?.expectInput(uuid, options, "next");
    this.emitUserMessage(uuid, turn.id, prepared.input, options?.clientMessageId);
    return binding ? uuid : undefined;
  }

  pushGoalCommand(run: ClaudeRun, command: string) {
    const { message } = this.prepareInput([{ type: "text", text: command }], randomUUID());
    this.pushInput(run, message);
  }

  private pushInput(run: ClaudeRun, message: SDKUserMessage, beforeDispatch?: DispatchOptions["beforeDispatch"]) {
    this.live.assertPermission();
    run.submit(message, this.host.config(), this.host.nativeId(), beforeDispatch);
  }

  async replay(run: ClaudeRun, retiring: ClaudeRun, messages: ClaudeMessages) {
    const inputs = retiring.recovery!.inputs;
    let sent = 0;
    try {
      await this.live.work;
      await run.assertTeamReady();
      for (const { message, beforeDispatch } of inputs) {
        if (run.signal.aborted || this.active?.interrupted) break;
        const check = beforeDispatch && await beforeDispatch();
        if (run.signal.aborted || this.active?.interrupted) break;
        check?.();
        this.live.assertPermission();
        run.input.push(message);
        const id = message.uuid!;
        const receipt = retiring.expected.get(id);
        if (receipt) run.expected.set(id, receipt);
        sent++;
      }
    } catch (err) {
      if (!run.signal.aborted) {
        const text = err instanceof Error ? err.message : String(err);
        messages.emitItem({ kind: "notice", level: "warning", text }, this.active?.id ?? null);
        this.finish(run, messages, "failed", text, null);
      }
    } finally {
      for (const { message } of inputs.slice(sent)) run.preamble.prune(message.uuid!);
    }
    if (!sent && !run.signal.aborted && this.active?.interrupted) this.finish(run, messages, "interrupted", null, null);
  }

  observe(run: ClaudeRun, frame: TurnFrame): void {
    if (this.active) {
      const turn = this.active;
      const previousDispatch = turn.binding?.dispatchId;
      turn.binding?.observe(frame);
      const kind = turn.binding?.observedKind;
      const dispatchId = turn.binding?.dispatchId;
      if (kind && (kind !== turn.kind || dispatchId !== previousDispatch)) {
        turn.kind = kind;
        this.host.emit({ type: "turn.kind", turnId: turn.id, kind, ...(dispatchId && { dispatchId }) });
      }
      return;
    }
    // A queued command or an early failure can have a result as its only frame.
    if (frame.type === "result") {
      const expected = run.expected;
      if (!echoedUuids(frame).some(id => expected.has(id) || id === run.preamble.inputId)) return;
    }
    const turnId = randomUUID();
    const binding = this.isTeam ? new TurnBinding(run.expected) : undefined;
    binding?.observe(frame);
    this.active = { id: turnId, interrupted: false, binding, kind: binding?.observedKind };
    this.host.emit({ type: "turn.started", turnId, ...binding?.fields() });
    this.host.turnStarted();
  }

  private prepareInput(input: UserInput, id: string, options?: UserInputOptions, priority?: "next") {
    const saved = this.host.config().documents?.usage?.();
    if (saved) {
      if (this.documentRevision !== undefined && this.documentRevision !== saved.revision) this.documentPrompts.clear();
      this.documentRevision = saved.revision;
      // Events can still be in flight when a steer arrives. Count each accepted prompt once.
      for (const promptId of this.documentPrompts.keys()) {
        if (saved.hasPrompt(promptId)) this.documentPrompts.delete(promptId);
      }
    }
    const previous = { bytes: saved?.usage.bytes ?? 0, pages: saved?.usage.pages ?? 0 };
    for (const usage of this.documentPrompts.values()) {
      previous.bytes += usage.bytes;
      previous.pages += usage.pages;
    }
    return toSdkUserMessage(input, id, this.host.nativeId(), priority, options?.origin, previous);
  }

  private emitUserMessage(id: string, turnId: string, input: UserInput, clientMessageId?: string): void {
    const now = Date.now();
    const item: Item = { id, turnId, kind: "user_message", status: "completed", startedAt: now, completedAt: now, input };
    if (input.some(p => p.type === "document")) this.documentPrompts.set(id, sentDocumentUsage([item]));
    this.host.emit({ type: "item.completed", item, ...(clientMessageId && { clientMessageId }) });
  }

  finish(run: ClaudeRun, messages: ClaudeMessages, outcome: TurnOutcome, error: string | null, durationMs: number | null, resultText?: string): void {
    messages.endOpenCompaction(run, outcome === "failed" ? "failed" : "interrupted");
    const turn = this.active;
    if (!turn) return;
    messages.finishItems(run, turn, outcome, resultText);
    this.active = null;
    run.preamble.finish(turn.id, outcome === "completed", turn.binding ? run.expected : undefined);
    this.host.emit({
      type: "turn.completed", turnId: turn.id, outcome, error, durationMs, ...turn.binding?.fields(),
      // The CLI can take the first turn and echo the requested dispatch in a later turn.
      ...(outcome === "completed" && turn.binding?.pushed.get(turn.id)?.dispatch && turn.binding.dispatchId !== turn.id && { dispatchPending: true as const }),
      ...(outcome === "interrupted" && turn.stoppedByUser && { stoppedByUser: true }),
      ...(outcome === "failed" && turn.failure && { failure: turn.failure }),
      ...(outcome === "failed" && turn.rateLimitResetAt !== undefined && { rateLimitResetAt: turn.rateLimitResetAt }),
    });
    this.host.refreshStatus();
    this.host.readTitle();
  }
}
