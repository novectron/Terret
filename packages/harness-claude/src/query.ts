import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { BusyError, EventChannel, type HarnessEvent, type SessionConfig } from "@terret/harness-api";
import type { ClaudeChildren } from "./child-work.ts";
import { watchClaudeProjectSettings } from "./effort.ts";
import { ClaudeGoals, supportsGoal } from "./goals.ts";
import { buildOptions } from "./launch-options.ts";
import type { ClaudeSettings } from "./live-settings.ts";
import { ClaudePreamble } from "./preamble.ts";
import type { ClaudeSessionDeps, QueryFactory, QueryLike } from "./query-types.ts";
import { ClaudeRequests } from "./requests.ts";
import { ResumeRecovery } from "./resume-recovery.ts";
import { ClaudeRun, type ClaudeTurns } from "./run.ts";
import { startsActivity, type ClaudeMessages } from "./translate.ts";

export function openQuery(makeQuery: QueryFactory, options: Options) {
  const input = new EventChannel<SDKUserMessage>();
  const controller = new AbortController();
  try {
    const query = makeQuery({ prompt: input, options: {
      persistSession: false, tools: [], strictMcpConfig: true, ...options, abortController: controller,
    } });
    return { query, input, signal: controller.signal, close() {
      input.close();
      query.close();
      controller.abort();
    } };
  } catch (err) {
    input.close();
    throw err;
  }
}

export function untilAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

export function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(message)), ms);
  return untilAbort(work, controller.signal).finally(() => clearTimeout(timer));
}

export async function withQuery<T>(factory: QueryFactory, options: Options, ms: number, message: string,
  work: (query: QueryLike, input: EventChannel<SDKUserMessage>) => Promise<T>): Promise<T> {
  const { query, input, close } = openQuery(factory, options);
  try {
    return await withTimeout(work(query, input), ms, message);
  } finally {
    close();
  }
}

type QueryHost = {
  cwd: string;
  assertOpen(): void;
  refreshStatus(): void;
  refreshGoal(): Promise<void>;
  logGoalError(err: unknown): void;
  failed(message: string, turnId?: string): void;
  emit(event: HarnessEvent): void;
};

export class ClaudeQuery {
  private run?: ClaudeRun;
  private launchConfig: SessionConfig;
  private id: string;
  private reopening?: Promise<void>;
  private retiring?: Promise<void>;
  private stoppedMessage = "Claude Code stopped.";

  private readonly deps: ClaudeSessionDeps;
  private readonly live: ClaudeSettings;
  private readonly turns: ClaudeTurns;
  private readonly messages: ClaudeMessages;
  private readonly children: ClaudeChildren;
  private readonly host: QueryHost;

  constructor(deps: ClaudeSessionDeps, live: ClaudeSettings, turns: ClaudeTurns, messages: ClaudeMessages,
    children: ClaudeChildren, config: SessionConfig, nativeId: string, host: QueryHost) {
    this.launchConfig = config;
    this.id = nativeId;
    this.deps = deps;
    this.live = live;
    this.turns = turns;
    this.messages = messages;
    this.children = children;
    this.host = host;
  }

  get current() { return this.run; }
  get config() { return this.launchConfig; }
  get nativeId() { return this.id; }
  get isTeam() { return this.config.role === "teamMember"; }

  reportIdentity(id: string, resetReason?: string) {
    this.id = id;
    if (resetReason === undefined) return;
    this.turns.retainDocuments();
    this.host.emit({ type: "session.ready", nativeId: id, settings: this.live.snapshot(), cwd: this.host.cwd });
    this.host.emit({ type: "history.reset", reason: resetReason });
  }

  async ensure(): Promise<ClaudeRun> {
    this.host.assertOpen();
    if (!this.run) {
      this.reopening ??= this.reopenAfter(this.retiring, { resume: this.nativeId });
      await this.reopening;
    }
    this.host.assertOpen();
    if (!this.run) throw new Error(this.stoppedMessage);
    return this.run;
  }

  restart(extra: Partial<Options>): Promise<void> {
    if (this.reopening) throw new BusyError();
    return this.reopening = this.reopenAfter(this.close(), extra);
  }

  private async reopenAfter(retiring: Promise<void> | undefined, extra: Partial<Options>) {
    try {
      await retiring;
      await this.reopen(extra);
    } finally {
      this.reopening = undefined;
    }
  }

  private async reopen(extra: Partial<Options>, replacing?: ClaudeRun) {
    const previous = this.config;
    const config = previous.onRestart ? await previous.onRestart(extra.resume) : previous;
    this.host.assertOpen();
    replacing?.signal.throwIfAborted();
    this.open(extra, replacing, config);
  }

  async close(detaching = false): Promise<void> {
    if (this.run) this.releaseRun(this.run, "interrupted", detaching);
    await this.retiring;
  }

  private releaseRun(run: ClaudeRun, status: "failed" | "interrupted", detaching = false) {
    this.messages.endOpenCompaction(run, status);
    this.children.clear(detaching);
    this.run = undefined;
    run.abort();
    run.expected.clear();
    run.preamble.discard();
    this.retiring = run.closeQuery();
  }

  open(extra: Partial<Options>, replacing?: ClaudeRun, config = this.config): void {
    const isTeam = config.role === "teamMember";
    const { cwd } = this.host;
    const resumeId = config.mayStartFresh && !extra.resumeSessionAt ? extra.resume : undefined;
    const run = new ClaudeRun();
    if (resumeId) run.recovery = new ResumeRecovery(resumeId);
    run.requests = new ClaudeRequests(run, {
      config: () => config, turnId: () => this.turns.active?.id ?? null, emit: event => this.host.emit(event),
      refreshStatus: () => this.host.refreshStatus(), log: this.deps.log, messages: this.messages, live: this.live,
    });
    const settings = this.live.launchSettings(config);
    const { options, nativeSolo, rulebookAppend } = buildOptions(cwd, isTeam, config, settings, this.deps.launchOptions(), extra, run, {
      canUseTool: run.requests.canUseTool,
      onElicitation: run.requests.onElicitation,
      spawnClaudeCodeProcess: o => run.spawn(o, options.stderr, this.deps.log),
      ...(run.recovery && { stderr: chunk => { if (!run.signal.aborted) run.recovery?.stderr(chunk); } }),
    });
    run.preamble = new ClaudePreamble(nativeSolo, rulebookAppend, replacing?.preamble);
    try {
      run.q = this.deps.query({ prompt: run.input, options });
    } catch (err) {
      run.abort();
      throw err;
    }
    // A fresh start after a missing resume still belongs to the submitted turn.
    if (replacing) {
      replacing.abort();
      this.turns.active?.binding?.replaceQueue(run.expected);
    }
    this.launchConfig = config;
    this.id = extra.sessionId ?? extra.resume ?? this.id;
    this.live.current = settings;
    this.run = run;
    // A resumed transcript can include spend from turns outside Terret.
    this.messages.beginRun(extra.resumeSessionAt ? undefined : extra.resume ? config.previousCostUsd : 0);
    if (!isTeam) {
      const stop = watchClaudeProjectSettings(cwd, () => void this.live.refreshEffort(run).catch(err =>
        this.deps.log("warn", "could not update Claude effort", { err: String(err) })));
      run.signal.addEventListener("abort", stop, { once: true });
    }
    const { pathToClaudeCodeExecutable, executableArgs, settingSources, managedSettings } = options;
    run.effortScope = { pathToClaudeCodeExecutable, executableArgs, settingSources, managedSettings, env: { ...options.env ?? process.env } };
    if ((config.role ?? "solo") === "solo") {
      const goals = new ClaudeGoals(command => this.turns.pushGoalCommand(run, command),
        goal => { if (!run.signal.aborted) this.host.emit({ type: "goal.updated", goal }); });
      run.goals = goals;
      run.goalReady = run.q.supportedCommands().then(supportsGoal).catch(err => {
        this.host.logGoalError(err);
        return false;
      }).then(available => {
        if (run.signal.aborted) return false;
        if (!available) this.host.emit({ type: "goal.updated" });
        else if (!extra.resume || resumeId) this.host.emit({ type: "goal.updated", goal: goals.goal });
        return available;
      });
    }
    if (isTeam) run.teamReadiness = this.probeTeam(run);
    this.live.initialize(run);
    if (replacing) run.replay = this.turns.replay(run, replacing, this.messages);
    if (extra.resume && !resumeId && run.goals) void this.host.refreshGoal();
    void this.pump(run);
    this.host.emit({ type: "session.ready", nativeId: this.nativeId, settings: this.live.snapshot(), cwd });
    this.host.refreshStatus();
  }

  private async probeTeam(run: ClaudeRun) {
    // The system init frame can arrive after the first prompt. Probe the idle query directly.
    const receipt = await run.q.interrupt().catch(() => undefined);
    if (run.signal.aborted || receipt?.still_queued) return;
    const reason = "Claude Code could not confirm interrupt receipt support. Restart the session with a supported version before resuming team work.";
    this.host.emit({ type: "session.teamUnavailable", reason });
    return reason;
  }

  private async pump(run: ClaudeRun): Promise<void> {
    let failure: unknown;
    try {
      for await (const msg of run.q) {
        if (run.signal.aborted) return;
        const activity = startsActivity(msg) || msg.type === "result" || msg.type === "conversation_reset";
        const frames = run.recovery?.frames(msg, activity) ?? [msg];
        if (!frames.length) continue;
        for (const deferred of frames.slice(0, -1)) this.messages.onMessage(run, deferred);
        if (activity) run.recovery = undefined;
        if (msg.type === "system" && msg.subtype === "task_started" && msg.tool_use_id &&
          (msg.task_type === "local_agent" || msg.subagent_type) && !this.children.knowsTask(msg.task_id, msg.tool_use_id)) {
          // A resumed agent can name SendMessage after that tool row has already settled.
          const launch = await this.deps.launchToolId(this.nativeId, msg.task_id, this.host.cwd).catch(() => undefined);
          if (run.signal.aborted) return;
          this.children.task(msg, this.nativeId, this.turns.active?.id ?? null, launch);
          continue;
        }
        this.messages.onMessage(run, msg);
      }
    } catch (err) {
      failure = err;
    }
    if (run.signal.aborted) return;
    const attempt = run.recovery;
    if (attempt) {
      try {
        attempt.ending = true;
        // The previous writer can still be flushing its transcript when the SDK iterator ends.
        await run.closeQuery();
        const missing = !run.hasRunningProcesses && await attempt.isMissing(failure);
        if (run.signal.aborted) return;
        if (missing) {
          await this.reopen({ sessionId: attempt.id }, run);
          return;
        }
      } catch (err) {
        if (run.signal.aborted) return;
        failure = err;
        attempt.drain();
      }
      for (const frame of attempt.drain()) this.messages.onMessage(run, frame);
    }
    // The query ended without us closing it: the CLI exited or crashed.
    this.releaseRun(run, "failed");
    const message = failure instanceof Error ? failure.message : "Claude Code stopped.";
    this.stoppedMessage = message;
    this.deps.log("warn", "claude query ended", { message });
    const turn = this.turns.active;
    if (turn) {
      turn.failure ??= "exit";
      this.turns.finish(run, this.messages, "failed", message, null);
    }
    this.host.failed(message, turn?.id);
  }
}
