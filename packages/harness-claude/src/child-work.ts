import { randomUUID } from "node:crypto";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { applyItemDelta, timeChildWork, type ChildTranscript, type ChildWork, type Item, type ItemEvent, type SessionEvent } from "@terret/protocol";
import { blockToItem, toolResultPatch } from "./mapping.ts";
import { ClaudeStreamBlocks } from "./tool-input.ts";

type TaskFrame = Extract<SDKMessage, { subtype: "task_started" | "task_progress" | "task_notification" }>;
type ChildFrame = Extract<SDKMessage, { type: "stream_event" | "assistant" | "user" }>;

/** Tool-use ids link the transcript. Only the SDK task id can address stopTask. */
export class ClaudeChildren {
  private children = new Map<string, ChildWork>();
  private taskTools = new Map<string, string>();
  private trackedTasks = new Set<string>();
  private notified = new Map<string, string | undefined>();
  private stopping = new Set<string>();
  private openItems = new Map<string, Map<string, Item>>();
  private aliases = new Map<string, string>();
  private tools = new Map<string, Extract<Item, { kind: "tool" }>>();
  private streams = new Map<string, ClaudeStreamBlocks>();
  private hooks = new Map<string, Extract<Item, { kind: "notice" }>>();
  private readonly emit: (event: SessionEvent) => void;
  constructor(emit: (event: SessionEvent) => void) {
    this.emit = emit;
  }

  private save(child: ChildWork) {
    child = timeChildWork(child, this.children.get(child.id));
    if (child.status !== "in_progress") {
      for (const item of this.openItems.get(child.id)?.values() ?? []) {
        this.emit({ type: "child.item", childId: child.id, event: { type: "item.completed",
          item: { ...item, status: child.status, completedAt: Date.now() } } });
      }
      this.openItems.delete(child.id);
      this.stopping.delete(child.id);
      this.streams.get(child.id)?.stop();
    }
    this.children.set(child.id, child);
    this.emit({ type: "child.updated", child });
    return child;
  }

  private ensure(id: string, parentId: string, rootTurnId: string | null, title = "Subagent") {
    return this.children.get(id) ?? this.save({ id, kind: "task", parentId, parentItemId: id,
      parentTurnId: rootTurnId, rootTurnId, title, status: "in_progress" });
  }

  agent(id: string, parent: string, turn: string | null, title: string, cwd?: string) {
    const child = this.ensure(id, parent, turn, title);
    if (child.title !== title || child.parentId !== parent || !child.subagent || cwd && !child.cwd)
      this.save({ ...child, cwd: child.cwd ?? cwd, subagent: child.subagent ?? { harness: "claude" }, parentId: parent, rootTurnId: turn, parentTurnId: turn, title });
  }

  knowsTask(taskId: string, tool: string) { return this.taskTools.has(taskId) || this.children.has(tool); }

  taskUpdated(msg: Extract<SDKMessage, { subtype: "task_updated" }>) {
    const child = this.children.get(this.taskTools.get(msg.task_id) ?? msg.task_id);
    if (!child || msg.run_id && child.runId && msg.run_id !== child.runId) return;
    const patch = msg.patch;
    const status = patch.status === "killed" || patch.status === "failed" && this.stopping.has(child.id) ? "interrupted" : patch.status === "failed" || patch.status === "completed" ? patch.status : child.status;
    this.save({ ...child, status, detached: patch.status ? undefined : child.detached, completedAt: patch.end_time ?? child.completedAt,
      stopId: status === "in_progress" ? child.stopId : undefined, backgrounded: patch.is_backgrounded ?? child.backgrounded });
  }

  restore(children: readonly ChildTranscript[]) {
    for (const { items: _items, ...child } of children) {
      if (!child.taskId || child.subagent?.harness !== "claude") continue;
      this.children.set(child.id, { ...child, stopId: undefined });
      this.taskTools.set(child.taskId, child.id);
    }
  }

  task(msg: TaskFrame, root: string, turn: string | null, launchId?: string) {
    if ("skip_transcript" in msg && msg.skip_transcript) return;
    const id = this.taskTools.get(msg.task_id) ?? launchId ?? msg.tool_use_id ?? msg.task_id;
    const saved = this.children.get(id);
    const previous = saved?.runId;
    if (msg.run_id && previous && msg.run_id < previous) return;
    const resumed = !!msg.run_id && msg.run_id !== previous && msg.subtype === "task_started";
    if (saved && saved.status !== "in_progress" && !resumed && msg.subtype !== "task_notification") return;
    if (msg.subtype === "task_notification") {
      const run = msg.run_id ?? previous;
      if (this.notified.has(id) && this.notified.get(id) === run) return;
      this.notified.set(id, run);
    }
    this.taskTools.set(msg.task_id, id);
    if (msg.tool_use_id) this.aliases.set(msg.tool_use_id, id);
    this.trackedTasks.add(id);
    const parent = msg.subtype === "task_started" && msg.parent_task_id && this.taskTools.get(msg.parent_task_id);
    const child = this.ensure(id, parent || root, (parent && this.children.get(parent)?.rootTurnId) || turn,
      msg.subtype === "task_notification" ? "Background task" : msg.description);
    let status: ChildWork["status"] = "in_progress";
    if (msg.subtype === "task_notification") {
      status = msg.status === "stopped" ? "interrupted" : msg.status;
      if (status === "failed" && (this.stopping.has(id) || child.status === "interrupted" && (!msg.run_id || previous === msg.run_id)))
        status = "interrupted";
    }
    const backgrounded = msg.subtype === "task_started" ? msg.is_backgrounded
      : child.backgrounded ?? (msg.subtype === "task_notification" || undefined);
    return this.save({ ...child, backgrounded, detached: undefined, runId: msg.run_id ?? previous,
      ...(resumed && { startedAt: undefined, completedAt: undefined }),
      ...(msg.subtype === "task_started" && (msg.task_type === "local_agent" || msg.subagent_type) &&
        { subagent: child.subagent ?? { harness: "claude" }, agentRole: msg.subagent_type, title: msg.description }),
      taskId: msg.task_id, parentId: parent || child.parentId, status,
      progress: msg.subtype === "task_started" ? msg.description : msg.subtype === "task_progress" ? msg.summary || msg.description : msg.summary,
      stopId: status === "in_progress" ? msg.task_id : undefined });
  }

  async stop(id: string, taskId: string, stopTask: (id: string) => Promise<unknown>) {
    if (this.children.get(id)?.stopId !== taskId) throw new Error("This Claude task is no longer running");
    this.stopping.add(id);
    try { await stopTask(taskId); }
    catch (err) { this.stopping.delete(id); throw err; }
  }

  /** Hook frames have a run ID but no parent tool ID. Keep one notice where the run started. */
  hook(msg: Extract<SDKMessage, { subtype: "hook_started" | "hook_progress" | "hook_response" }>, turn: string | null) {
    const prior = this.hooks.get(msg.hook_id);
    const finished = msg.subtype === "hook_response";
    const state = finished ? { success: "finished", error: "failed", cancelled: "canceled" }[msg.outcome]
      : msg.subtype === "hook_started" ? "started" : "running";
    const exit = finished && msg.exit_code !== undefined ? ` (exit code ${msg.exit_code})` : "";
    const item: Extract<Item, { kind: "notice" }> = {
      id: "hook-" + msg.hook_id, turnId: prior ? prior.turnId : turn, kind: "notice",
      text: `${msg.hook_event} hook ${msg.hook_name} ${state}${exit}.`,
      level: finished && msg.outcome === "error" ? "warning" : "info", status: finished ? "completed" : "in_progress",
      startedAt: prior?.startedAt ?? Date.now(), completedAt: finished ? Date.now() : null,
    };
    if (finished) this.hooks.delete(msg.hook_id);
    else this.hooks.set(msg.hook_id, item);
    this.emit({ type: finished ? "item.completed" : prior ? "item.updated" : "item.started", item });
  }

  toolFinished(id: string, failed: boolean, result: unknown, interruptedTurn: string | null) {
    id = this.aliases.get(id) ?? id;
    let child = this.children.get(id);
    if (!child) return;
    const output = result as { agentId?: string; taskId?: string; status?: string; resolvedModel?: string; worktreePath?: string; totalDurationMs?: number } | undefined;
    const taskId = output?.agentId ?? output?.taskId ?? child.taskId;
    if (taskId) this.taskTools.set(taskId, id);
    const end = child.completedAt ?? Date.now();
    if (child.subagent && output) child = { ...child,
      subagent: { ...child.subagent, model: output.resolvedModel ?? child.subagent.model }, cwd: output.worktreePath ?? child.cwd,
      ...(typeof output.totalDurationMs === "number" && { startedAt: end - output.totalDurationMs }) };
    if (child.status !== "in_progress") {
      this.save(child);
    } else if (output?.status === "async_launched" || output?.status === "remote_launched") {
      this.save({ ...child, backgrounded: true, taskId, stopId: output.status === "async_launched" ? taskId : child.stopId });
    } else if (!this.trackedTasks.has(id) || output?.status === "completed" || failed) {
      const interrupted = this.stopping.has(id) || (failed && interruptedTurn !== null && interruptedTurn === child.rootTurnId);
      this.save({ ...child, taskId, completedAt: end, status: interrupted ? "interrupted" : failed ? "failed" : "completed", stopId: undefined });
    }
    return this.children.get(id)?.status;
  }

  frame(msg: ChildFrame, id: string, root: string, turn: string | null, notebooks: boolean) {
    id = this.aliases.get(id) ?? id;
    let child = this.ensure(id, root, turn);
    if (child.status !== "in_progress" && msg.type === "stream_event") return;
    if (child.status === "in_progress" && "agent_id" in msg && msg.agent_id && !child.taskId) {
      this.taskTools.set(msg.agent_id, id);
      child = this.save({ ...child, taskId: msg.agent_id, stopId: msg.agent_id });
    }
    const model = msg.type === "assistant" ? msg.message.model :
      msg.type === "stream_event" && msg.event.type === "message_start" ? msg.event.message.model : undefined;
    if (!child.subagent || model && model !== child.subagent.model)
      child = this.save({ ...child, subagent: { harness: "claude", model: model || child.subagent?.model } });
    const send = (event: ItemEvent) => {
      let open = this.openItems.get(id);
      if (event.type === "item.delta") {
        const item = open?.get(event.itemId);
        if (item) open?.set(item.id, applyItemDelta(item, event));
      } else if (event.item.status === "in_progress") {
        if (child.status === "in_progress") {
          if (!open) this.openItems.set(id, open = new Map());
          open.set(event.item.id, event.item);
        } else {
          event = { type: "item.completed", item: { ...event.item, status: child.status, completedAt: Date.now() } };
        }
      } else open?.delete(event.item.id);
      this.emit({ type: "child.item", childId: id, event });
    };
    const base = { turnId: null, status: "completed" as const, startedAt: null, completedAt: Date.now() };
    if (msg.type === "stream_event") {
      const stream = this.streams.get(id) ?? new ClaudeStreamBlocks();
      this.streams.set(id, stream);
      const preview = stream.frame(msg.event, null, false);
      if (preview?.type === "item.started" && preview.item.kind === "tool") this.tools.set(preview.item.id, preview.item);
      if (preview) send(preview);
      return;
    }
    if (msg.type === "assistant") {
      for (const [index, block] of msg.message.content.entries()) {
        const previewId = block.type === "text" || block.type === "thinking"
          ? this.streams.get(id)?.complete(msg.message.id, block.type) : undefined;
        const itemId = previewId ?? msg.uuid + ":" + index;
        const preview = block.type === "tool_use" ? this.tools.get(block.id) : undefined;
        const item = blockToItem(block, { ...base, id: itemId, startedAt: preview?.startedAt ?? Date.now() }, { notebooks });
        if (!item) continue;
        if (item.kind !== "tool") {
          send({ type: "item.completed", item: { ...item, startedAt: null } });
          continue;
        }
        this.tools.set(item.id, item);
        send({ type: preview ? "item.updated" : "item.started", item });
        if (item.tool === "subagent") this.agent(item.id, child.id, child.rootTurnId, item.title,
          (item.input as { isolation?: string }).isolation ? undefined : child.cwd);
      }
      return;
    }
    const content = msg.message.content;
    const text = typeof content === "string" ? content : content.flatMap(b => b.type === "text" ? [b.text] : []).join("\n");
    if (text) send({ type: "item.completed", item: { ...base, id: msg.uuid ?? randomUUID(),
      kind: "user_message", input: [{ type: "text", text }] } });
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (block.type !== "tool_result") continue;
      const tool = this.tools.get(block.tool_use_id);
      if (!tool) continue;
      this.tools.delete(tool.id);
      const item = toolResultPatch(tool, block.content, block.is_error ? "failed" : "completed", msg.tool_use_result, Date.now())!;
      send({ type: "item.completed", item });
    }
  }

  clear(detaching = false) {
    for (const child of this.children.values()) if (child.status === "in_progress" && !(detaching && child.subagent))
      this.save({ ...child, status: "interrupted", stopId: undefined });
    this.children.clear();
    this.tools.clear();
    this.taskTools.clear();
    this.trackedTasks.clear();
    this.streams.clear();
    this.hooks.clear();
    this.aliases.clear();
    this.notified.clear();
  }
}
