import { randomUUID } from "node:crypto";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { HarnessEvent, SessionConfig } from "@terret/harness-api";
import { applyItemDelta, type CompactionItem, type Item, type RateLimitWindow, type TurnUsage, type Usage } from "@terret/protocol";
import type { ClaudeChildren } from "./child-work.ts";
import type { ClaudeSettings } from "./live-settings.ts";
import { blockToItem, changesFromInput, changesFromResult, isAgentTool, isFileChangeTool, mapRateLimit, toolResultPatch } from "./mapping.ts";
import type { ActiveTurn, ClaudeRun, ClaudeTurns, TurnOutcome } from "./run.ts";
import type { ReplyFrame } from "./team-ledger.ts";

type MessageHost = {
  cwd: string;
  children: ClaudeChildren;
  live: ClaudeSettings;
  config(): SessionConfig;
  nativeId(): string;
  emit(event: HarnessEvent): void;
  logGoalError(err: unknown): void;
  reportIdentity(id: string, resetReason?: string): void;
};

export class ClaudeMessages {
  private readonly rateLimits = new Map<string, RateLimitWindow>();
  private totals = { input: 0, cached: 0, output: 0 };
  private previousCost: number | undefined;
  private get isTeam() { return this.host.config().role === "teamMember"; }

  private readonly host: MessageHost;
  private readonly turns: ClaudeTurns;

  constructor(turns: ClaudeTurns, host: MessageHost) {
    this.turns = turns;
    this.host = host;
  }

  beginRun(previousCost: number | undefined) { this.previousCost = previousCost; }

  finishItems(run: ClaudeRun, turn: ActiveTurn, outcome: TurnOutcome, resultText?: string) {
    // Commands can carry their only answer on the result frame. Avoid repeating a displayed reply or plan.
    const fallback = !this.isTeam && !turn.hasAnswer ? resultText?.trim() : undefined;
    let showResult = !!fallback;
    for (const item of run.items.values()) {
      if (item.turnId !== turn.id) continue;
      if (showResult && (item.kind === "assistant_message" || item.kind === "plan") && item.text.trim() &&
        (item.status === "in_progress" || item.status === "completed" || item.kind === "plan" && item.text.trim() === fallback)) showResult = false;
      if (item.status === "in_progress") {
        const unfinishedInput = item.kind === "tool" && item.partialInput !== undefined;
        this.host.emit({ type: "item.completed", item: { ...item, status: outcome === "completed" && !unfinishedInput ? "completed" : "interrupted", completedAt: Date.now() } as Item });
      }
    }
    if (showResult && resultText) this.emitItem({ kind: "assistant_message", text: resultText }, turn.id);
    for (const [id, item] of run.items) if (item.turnId === turn.id) run.items.delete(id);
    run.stream.clear();
  }

  onMessage(run: ClaudeRun, msg: SDKMessage): void {
    if (run.goals?.frame(msg)) return;
    // Claude Code also works without a message from us, e.g. after a background
    // task finishes. Track that turn so a concurrent send can't claim its result.
    if (startsActivity(msg) || msg.type === "result") {
      this.turns.observe(run, msg);
      if (this.turns.active) run.preamble.observe(msg);
    }
    const turn = this.turns.active;
    const turnId = turn?.id ?? null;

    if ((msg.type === "assistant" || msg.type === "user" || msg.type === "stream_event") && msg.parent_tool_use_id) {
      this.host.children.frame(msg, msg.parent_tool_use_id, this.host.nativeId(), turnId, this.isTeam);
    }
    switch (msg.type) {
      case "stream_event":
        if (msg.parent_tool_use_id === null) this.onStreamEvent(run, msg.event, turnId);
        return;
      case "assistant": {
        if (msg.parent_tool_use_id !== null) {
          const parent = run.agentTurns.get(msg.parent_tool_use_id) ?? turnId;
          if (parent && this.host.config().recordSubagentEdit) {
            run.agentTurns.set(msg.parent_tool_use_id, parent);
            for (const block of msg.message.content) {
              if (block.type !== "tool_use") continue;
              if (isAgentTool(block.name)) run.agentTurns.set(block.id, parent);
              if (isFileChangeTool(block.name)) {
                const changes = changesFromInput(block.name, (block.input ?? {}) as Record<string, unknown>);
                run.childEdits.set(block.id, { turnId: parent, name: block.name, changes });
              }
            }
          }
          return;
        }
        if (turn && msg.error === "rate_limit") turn.rateLimitResetAt ??= null;
        if (turn && msg.error === "authentication_failed") turn.failure = "auth";
        const m = msg.message;
        const draft = m.stop_reason === "tool_use" || m.content.some(block => block.type === "tool_use");
        for (const block of m.content) {
          if (block.type === "text" || block.type === "thinking") {
            const id = run.stream.complete(m.id, block.type) ?? m.id + ":" + randomUUID();
            const text = block.type === "text" ? block.text : block.thinking;
            const item = blockToItem(block, { id, turnId, status: "completed", startedAt: null, completedAt: Date.now() },
              { messageId: m.id, draft })!;
            if (turn && block.type === "text" && !draft && text.trim()) turn.hasAnswer = true;
            run.items.delete(id);
            this.host.emit({ type: "item.completed", item });
          } else if (block.type === "tool_use") {
            this.onToolUse(run, block.id, block.name, (block.input ?? {}) as Record<string, unknown>, turnId);
          }
        }
        if (msg.error) this.emitItem({ kind: "error", message: assistantErrorText(msg.error) }, turnId);
        this.updateContextFrom(run, m.usage, msg.context_usage);
        return;
      }
      case "user": {
        const content = msg.message.content;
        if (!Array.isArray(content)) return;
        for (const block of content) {
          if (block.type !== "tool_result") continue;
          const structured = "tool_use_result" in msg ? msg.tool_use_result : undefined;
          const childStatus = this.host.children.toolFinished(block.tool_use_id, !!block.is_error, structured, turn?.interrupted ? turnId : null);
          const edit = run.childEdits.get(block.tool_use_id);
          if (edit) {
            run.childEdits.delete(block.tool_use_id);
            if (!block.is_error) this.host.config().recordSubagentEdit?.(edit.turnId, block.tool_use_id, changesFromResult(edit.name, structured) ?? edit.changes);
          } else if (msg.parent_tool_use_id === null) {
            this.onToolResult(run, block.tool_use_id, block.content, childStatus === "interrupted" ? childStatus : block.is_error ? "failed" : "completed", structured);
          }
        }
        return;
      }
      case "result": {
        // An SDK result can mean the evaluator finished or the goal is still set. Ask the
        // CLI before later prompts can run. The local status result has no model usage.
        if (run.goals?.goal?.status === "active") void run.goals.refresh().catch(err => this.host.logGoalError(err));
        this.host.live.reportFastMode(msg.fast_mode_state, msg.fast_mode_disabled_reason);
        if (msg.modelUsage) {
          // A turn can also report usage for subagent models with different windows.
          const models = Object.values(msg.modelUsage);
          const id = this.host.live.current.appliedModel ?? this.host.live.current.model;
          const model = id ? msg.modelUsage[id] : models.length === 1 ? models[0] : undefined;
          if (model?.contextWindow) run.contextWindow = model.contextWindow;
        }
        this.totals.input += msg.usage.input_tokens ?? 0;
        this.totals.cached += msg.usage.cache_read_input_tokens ?? 0;
        this.totals.output += msg.usage.output_tokens ?? 0;
        const cost = msg.total_cost_usd;
        const costUsd = this.previousCost !== undefined && cost >= this.previousCost ? cost - this.previousCost : undefined;
        // Startup errors can carry a zeroed counter. Wait for another baseline after a gap.
        this.previousCost = msg.is_error && cost === 0 ? undefined : cost;
        this.emitUsage(run, turnId ? {
          turnId, costUsd, inputTokens: msg.usage.input_tokens, cachedInputTokens: msg.usage.cache_read_input_tokens,
          cacheWriteTokens: msg.usage.cache_creation_input_tokens, outputTokens: msg.usage.output_tokens,
          totalTokens: (msg.usage.input_tokens ?? 0) + (msg.usage.cache_read_input_tokens ?? 0) +
            (msg.usage.cache_creation_input_tokens ?? 0) + (msg.usage.output_tokens ?? 0),
        } : undefined);
        const interrupted = turn?.interrupted || msg.terminal_reason === "aborted_streaming" || msg.terminal_reason === "aborted_tools";
        if (interrupted) return this.turns.finish(run, this, "interrupted", null, msg.duration_ms);
        if (msg.subtype === "success" && !msg.is_error) return this.turns.finish(run, this, "completed", null, msg.duration_ms, msg.result);
        const error = msg.subtype === "success" ? msg.result : msg.errors.join("\n") || msg.subtype;
        return this.turns.finish(run, this, "failed", error || "Claude Code reported an error.", msg.duration_ms);
      }
      case "system":
        return this.onSystem(run, msg, turnId);
      case "rate_limit_event": {
        const info = msg.rate_limit_info;
        // A denial may carry a reset without the utilization needed to display a window.
        if (turn && info.status === "rejected") {
          turn.rateLimitResetAt = info.resetsAt === undefined ? turn.rateLimitResetAt ?? null : info.resetsAt * 1000;
        }
        const w = mapRateLimit(info);
        const readAt = Date.now();
        if (w) w.reportedAt = readAt;
        const reading = {
          readAt, windows: w ? [w] : [], status: info.status,
          ...(!w && { label: info.rateLimitType, resetsAt: info.resetsAt === undefined ? undefined : info.resetsAt * 1000 }),
        };
        if (w) this.rateLimits.set(w.label, w);
        this.host.emit({ type: "rateLimits.updated", windows: [...this.rateLimits.values()], reading, ...(!w && { preserveWindows: true as const }) });
        return;
      }
      case "conversation_reset":
        run.goals?.reset();
        run.contextTokens = null;
        run.contextWindow = null;
        run.contextReadAt = undefined;
        this.host.children.clear();
        this.endOpenCompaction(run, "interrupted");
        run.compaction = undefined;
        run.preamble.reset(this.host.config(), this.host.nativeId());
        this.host.reportIdentity(msg.new_conversation_id, msg.trigger ?? "reset");
        return;
      default:
        return;
    }
  }

  private onSystem(run: ClaudeRun, msg: Extract<SDKMessage, { type: "system" }>, turnId: string | null): void {
    const turn = this.turns.active;
    switch (msg.subtype) {
      case "init": {
        this.host.reportIdentity(msg.session_id);
        if (msg.permissionMode) this.host.live.observePermission(run, msg.permissionMode);
        if (msg.model) this.host.live.reportModel(run, msg.model);
        return;
      }
      case "status":
        if (msg.permissionMode) this.host.live.observePermission(run, msg.permissionMode);
        if (msg.compact_result) turn?.binding?.confirmCompaction();
        if (msg.status !== "compacting" && !msg.compact_result) return;
        if (this.onCompaction(run, msg, turnId)) run.preamble.reset(this.host.config(), this.host.nativeId());
        return;
      case "compact_boundary":
        if (msg.compact_metadata?.trigger === "manual") turn?.binding?.confirmCompaction();
        if (this.onCompaction(run, msg, turnId)) run.preamble.reset(this.host.config(), this.host.nativeId());
        return;
      case "api_retry":
        this.emitItem({ kind: "notice", level: "warning", text: `Request failed${msg.error_status ? ` (${msg.error_status})` : ""}. Retrying (attempt ${msg.attempt} of ${msg.max_retries})…` }, turnId);
        return;
      case "memory_recall":
        if (!this.isTeam && msg.memories.length) {
          const count = msg.memories.length;
          const first = msg.memories[0]!;
          const detail = count === 1 && msg.mode === "select" && first.scope !== "organization"
            ? first.path.split(/[\\/]/).at(-1) : `${count} ${count === 1 ? "entry" : "entries"}`;
          this.emitItem({ kind: "notice", level: "info", text: `Recalled from memory · ${detail}` }, turnId);
        }
        return;
      case "local_command_output":
        if (!this.isTeam && turn && msg.content.trim()) {
          turn.hasAnswer = true;
          this.emitItem({ kind: "assistant_message", text: msg.content }, turnId);
        } else this.emitItem({ kind: "notice", level: "info", text: msg.content }, turnId);
        return;
      case "informational":
        this.emitItem({ kind: "notice", level: msg.level === "warning" ? "warning" : "info", text: msg.content }, turnId);
        return;
      case "notification":
        if (msg.priority !== "low" || this.host.live.isUltracodeNotice(msg.key + " " + msg.text) || (!this.isTeam && /memor(y|ies)/i.test(msg.key))) {
          this.emitItem({ kind: "notice", level: "info", text: msg.text }, turnId);
        }
        return;
      case "task_updated":
        return this.host.children.taskUpdated(msg);
      case "background_tasks_changed":
        if (Array.isArray(msg.tasks)) run.backgroundTasks = msg.tasks.flatMap(task =>
          typeof task?.task_id === "string" && typeof task.description === "string" ? [{
            nativeId: task.task_id, actionId: task.run_id ?? run.id,
            ownerId: this.host.nativeId(), kind: task.subagent_type ? "subagent" : "task",
            title: task.description, status: "Running", detail: task.subagent_type ?? task.task_type,
            working: !task.ambient, stop: true,
            logs: /^(local_bash|monitor|local_monitor)$/.test(task.task_type),
          }] : []);
        return;
      case "task_started":
      case "task_progress":
        this.host.children.task(msg, this.host.nativeId(), turnId);
        return;
      case "hook_started":
      case "hook_progress":
      case "hook_response":
        if (!this.isTeam && msg.subtype === "hook_response") {
          run.hookRuns = [{ event: msg.hook_event, source: msg.hook_name, outcome: msg.exit_code === 2 ? "blocked" : msg.outcome, exitCode: msg.exit_code }, ...run.hookRuns].slice(0, 40);
        }
        if (!this.isTeam) this.host.children.hook(msg, turnId);
        return;
      case "task_notification": {
        const child = this.host.children.task(msg, this.host.nativeId(), turnId);
        if (child) this.emitItem({ kind: "notice", level: child.status === "failed" ? "warning" : "info",
          ...(child.backgrounded && { turnDetail: true }), text: `Background task ${msg.status}: ${msg.summary}` }, child.rootTurnId);
        return;
      }
      case "model_refusal_fallback":
        if (msg.content.trim()) this.emitItem({ kind: "notice", level: "info", text: msg.content }, turnId);
        return;
      case "session_writes_lost":
        this.emitItem({ kind: "notice", level: "warning", text: (msg.error_code === "EDQUOT" ? "The disk quota is used up" : "The disk is full") +
          ", so Claude Code could not save " + (msg.lost.includes("transcript") ? "this chat's history" : "its settings") + "." }, turnId);
        return;
      case "model_refusal_no_fallback":
        this.emitItem({ kind: "error", message: msg.content }, turnId);
        return;
      case "permission_denied": {
        const item = run.items.get(msg.tool_use_id);
        if (item?.kind === "tool") {
          run.items.delete(item.id);
          this.host.emit({ type: "item.completed", item: { ...item, status: "declined", output: msg.message, completedAt: Date.now() } });
        }
        return;
      }
      default:
        return;
    }
  }

  /** Claude can confirm the same compaction with two different UUIDs, in either order. */
  private onCompaction(run: ClaudeRun, msg: Extract<SDKMessage, { subtype: "status" | "compact_boundary" }>, turnId: string | null): boolean {
    const boundary = msg.subtype === "compact_boundary";
    const metadata = boundary ? msg.compact_metadata : undefined;
    const status = boundary || msg.compact_result === "success" ? "completed" : msg.compact_result === "failed" ? "failed" : "in_progress";
    const last = run.compaction;
    if (!boundary && last?.item.status === status) {
      if (status === "completed" && !last.statusConfirmed) {
        last.statusConfirmed = true;
        return false;
      }
      if (!turnId || last.item.turnId === turnId) return false;
    }
    if (boundary && last?.boundaryId && last.boundaryId === msg.uuid) return false;

    // An automatic boundary inside a new turn can follow a status-only manual compaction.
    const lateBoundary = boundary && last?.item.status === "completed" && !last.boundaryId &&
      (metadata?.trigger !== "auto" || last.item.turnId === turnId);
    const prior = last?.item.status === "in_progress" || lateBoundary ? last.item : undefined;
    const now = Date.now();
    const item: CompactionItem = {
      id: prior?.id ?? msg.uuid ?? randomUUID(), turnId: prior?.turnId ?? turnId, kind: "compaction", status,
      startedAt: prior?.startedAt ?? now, completedAt: status === "in_progress" ? null : prior?.completedAt ?? now,
      tokensBefore: metadata?.pre_tokens ?? undefined, tokensAfter: metadata?.post_tokens ?? undefined,
      contextWindow: run.contextWindow ?? undefined, trigger: metadata?.trigger,
      error: !boundary && status === "failed" ? msg.compact_error : undefined,
    };
    run.compaction = { item, boundaryId: boundary ? msg.uuid : undefined, statusConfirmed: !boundary || lateBoundary };
    this.host.emit({ type: status === "in_progress" ? "item.started" : lateBoundary ? "item.updated" : "item.completed", item });
    return status === "completed" && !lateBoundary;
  }

  endOpenCompaction(run: ClaudeRun, status: "failed" | "interrupted"): void {
    const item = run.compaction?.item;
    if (item?.status !== "in_progress") return;
    this.host.emit({ type: "item.completed", item: { ...item, status, completedAt: Date.now() } });
    run.compaction = undefined;
  }

  private onStreamEvent(run: ClaudeRun, event: Extract<SDKMessage, { type: "stream_event" }>["event"], turnId: string | null): void {
    const preview = run.stream.frame(event, turnId, true);
    if (!preview) return;
    if (preview.type === "item.started") run.items.set(preview.item.id, preview.item);
    if (preview.type === "item.delta") {
      const item = run.items.get(preview.itemId);
      if (!item || preview.field === "partialInput" && (item.kind !== "tool" || item.partialInput === undefined)) return;
      run.items.set(item.id, applyItemDelta(item, preview));
    }
    this.host.emit(preview);
  }

  onToolUse(run: ClaudeRun, id: string, name: string, input: Record<string, unknown>, turnId: string | null): void {
    if (turnId && this.host.config().recordSubagentEdit && isAgentTool(name)) run.agentTurns.set(id, turnId);
    const prior = run.items.get(id);
    const item = blockToItem({ type: "tool_use", id, name, input },
      { id, turnId, status: "in_progress", startedAt: prior?.startedAt ?? Date.now(), completedAt: null },
      { special: "live", notebooks: this.isTeam });
    if (!item || item.kind === "plan" && prior?.kind === "plan") return;
    if (item.kind === "tool" && item.tool === "subagent") this.host.children.agent(id, this.host.nativeId(), turnId, item.title, input.isolation ? undefined : this.host.cwd);
    const known = run.items.has(item.id);
    run.items.set(item.id, item);
    this.host.emit({ type: known ? "item.updated" : "item.started", item });
  }

  onToolResult(run: ClaudeRun, toolUseId: string, content: unknown, status: Item["status"], structured: unknown): void {
    const item = run.items.get(toolUseId);
    if (!item || item.kind === "plan" && item.status !== "in_progress") return;
    const settled = toolResultPatch(item, content, status, structured, Date.now(), true);
    if (!settled) return;
    if (settled.kind === "plan") run.items.set(toolUseId, settled);
    else run.items.delete(toolUseId);
    this.host.emit({ type: "item.completed", item: settled });
  }

  private updateContextFrom(run: ClaudeRun, usage: { input_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null; output_tokens?: number | null } | undefined, ctx: { total_tokens: number; raw_max_tokens: number } | undefined): void {
    if (ctx || usage) run.contextReadAt = Date.now();
    if (ctx) {
      run.contextTokens = ctx.total_tokens;
      run.contextWindow = ctx.raw_max_tokens;
    } else if (usage) {
      run.contextTokens = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.output_tokens ?? 0);
    }
  }

  private emitUsage(run: ClaudeRun, turn?: TurnUsage): void {
    const usage: Usage = {
      inputTokens: this.totals.input,
      cachedInputTokens: this.totals.cached,
      outputTokens: this.totals.output,
      reasoningTokens: 0,
      totalTokens: this.totals.input + this.totals.cached + this.totals.output,
      ...(turn && this.previousCost !== undefined && { costBaseline: { turnId: turn.turnId, totalUsd: this.previousCost } }),
      contextReadAt: run.contextReadAt,
      contextTokens: run.contextTokens,
      contextWindow: run.contextWindow,
    };
    this.host.emit({ type: "usage.updated", usage, turn });
  }

  emitItem(partial: { kind: "notice"; level: "info" | "warning"; text: string; turnDetail?: true } |
    { kind: "error"; message: string } | { kind: "assistant_message"; text: string }, turnId: string | null): void {
    const now = Date.now();
    this.host.emit({ type: "item.completed", item: { id: `local-${randomUUID()}`, turnId, status: "completed", startedAt: now, completedAt: now, ...partial } as Item });
  }

}

/** Top-level model output, which only happens inside a turn. */
export function startsActivity(msg: SDKMessage): msg is ReplyFrame {
  if (msg.type === "stream_event" || msg.type === "assistant") return msg.parent_tool_use_id === null;
  return false;
}

function assistantErrorText(error: unknown): string {
  if (typeof error === "string") {
    const known: Record<string, string> = {
      authentication_failed: "Claude Code is not signed in. Run `claude auth login` in a terminal.",
      billing_error: "There's a billing problem with this Claude account.",
      rate_limit: "Rate limit reached.",
      invalid_request: "The request was invalid.",
      server_error: "Claude's servers returned an error.",
    };
    return known[error] ?? error.replaceAll("_", " ");
  }
  return JSON.stringify(error);
}
