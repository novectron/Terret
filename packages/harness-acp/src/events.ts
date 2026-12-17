import { randomUUID } from "node:crypto";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { isObject, textChange, TurnLedger, type DispatchOptions, type HarnessEvent } from "@terret/harness-api";
import type { FileChange, Item, ToolKind, TurnOutcome, UserInput } from "@terret/protocol";

export type Tool = Extract<Item, { kind: "tool" }>;
type Message = Extract<Item, { kind: "assistant_message" | "reasoning" }>;
export type EventHooks = {
  tool: (call: acp.ToolCallUpdate, item: Tool) => Tool | undefined;
  diff: (diff: acp.Diff, call: acp.ToolCallUpdate) => FileChange;
};

const toolKinds: Partial<Record<acp.ToolKind, ToolKind>> = {
  read: "read", edit: "edit", delete: "edit", move: "edit", execute: "shell", search: "search", fetch: "fetch",
};

export function fileChange(diff: acp.Diff, call: acp.ToolCallUpdate): FileChange {
  return textChange(diff.path, diff.oldText, diff.newText, call.kind === "delete" ? "delete" : undefined);
}

function toolItem(call: acp.ToolCallUpdate, hooks: EventHooks, old: Tool | undefined, turnId: string): Tool | undefined {
  const { kind, title, rawInput: input, rawOutput, locations, content } = call;
  const status = call.status === "completed" || call.status === "failed" ? call.status : "in_progress";
  const output = content?.flatMap(part => part.type === "content" && part.content.type === "text" ? [part.content.text] : []).join("\n");
  const changes = content?.flatMap(part => part.type === "diff" ? [hooks.diff(part, call)] : []);
  const startedAt = old?.startedAt ?? Date.now();
  const completedAt = status === "in_progress" ? null : old?.completedAt ?? Date.now();
  const item = hooks.tool(call, {
    kind: "tool", id: old?.id ?? randomUUID(), turnId, startedAt, completedAt, status,
    durationMs: completedAt ? completedAt - startedAt : null,
    tool: changes?.length || old?.changes.length ? "edit" : kind && toolKinds[kind] || "other", name: call.name ?? kind ?? title ?? "Tool",
    title: title ?? call.name ?? kind ?? "Tool", input,
    output: output || (typeof rawOutput === "string" ? rawOutput : old?.output ?? null),
    displayPaths: locations?.map(l => l.path), changes: changes?.length ? changes : old?.changes ?? [],
    exitCode: null,
  });
  if (item?.tool === "edit" && !item.changes.some(c => c.diff)) {
    const args = isObject(input) ? input : {};
    const path = item.displayPaths?.[0] ?? args.path ?? args.filePath;
    const before = args.oldText ?? args.oldString;
    const after = args.newText ?? args.newString;
    if (typeof path === "string") item.changes = [typeof after === "string"
      ? textChange(path, typeof before === "string" ? before : null, after)
      : { path, kind: kind === "delete" ? "delete" : "update", movePath: null, diff: "" }];
  }
  return item;
}

export class Turn {
  readonly id = randomUUID();
  readonly startedAt = Date.now();
  private readonly ledger = new TurnLedger();
  prompts = 0;
  /** Text of the prompt that started the turn. */
  prompt = "";
  readonly calls = new Map<string, acp.ToolCallUpdate>();
  readonly tools = new Map<string, Tool>();
  private readonly emit: (event: HarnessEvent) => void;
  private readonly hooks: EventHooks;
  private message?: Message;
  private todo?: Extract<Item, { kind: "todo" }>;
  lastAssistantMessage = "";
  failure?: "exit" | "auth";

  constructor(emit: (event: HarnessEvent) => void, hooks: EventHooks) {
    this.emit = emit;
    this.hooks = hooks;
  }

  /** ACP never echoes a prompt, so writing it is the receipt that binds it to this turn. */
  accept(id: string, input: UserInput, options: DispatchOptions = {}) {
    const { clientMessageId, origin = "other" } = options;
    const first = !this.prompts++;
    this.prompt ||= input.flatMap(part => part.type === "text" ? [part.text] : []).join(" ");
    this.ledger.observeNativeItem(id, clientMessageId, { kind: origin, dispatch: first });
    this.emit({ type: first ? "turn.started" : "turn.kind", turnId: this.id, ...this.ledger.fields(), clientMessageId });
    const now = Date.now();
    this.emit({ type: "item.completed", clientMessageId, item: {
      id, turnId: this.id, kind: "user_message", input, status: "completed", startedAt: now, completedAt: now,
    } });
  }

  completeMessage(status: Item["status"] = "completed") {
    if (!this.message) return;
    this.emit({ type: "item.completed", item: { ...this.message, status, completedAt: Date.now() } });
    this.message = undefined;
  }

  private text(kind: Message["kind"], delta: string, messageId?: string | null) {
    if (!this.message || this.message.kind !== kind ||
      (kind === "assistant_message" && messageId && this.message.kind === "assistant_message" && this.message.messageId !== messageId)) {
      this.completeMessage();
      const message: Message = { kind, id: randomUUID(), turnId: this.id, text: "", startedAt: Date.now(),
        completedAt: null, status: "in_progress", ...(messageId && kind === "assistant_message" && { messageId }) };
      this.message = message;
      this.emit({ type: "item.started", item: message });
    }
    this.message = { ...this.message, text: this.message.text + delta };
    if (kind === "assistant_message") this.lastAssistantMessage = this.message.text;
    this.emit({ type: "item.delta", itemId: this.message.id, field: "text", delta });
  }

  decline(key: string) {
    const item = this.tools.get(key);
    if (!item) return;
    this.calls.delete(key);
    const completedAt = Date.now();
    const declined = { ...item, status: "declined" as const, completedAt, durationMs: completedAt - (item.startedAt ?? completedAt) };
    this.tools.set(key, declined);
    this.emit({ type: "item.completed", item: declined });
  }

  tool(update: acp.ToolCallUpdate) {
    const key = update.toolCallId;
    const previous = this.calls.get(key);
    const call = { ...previous, ...Object.fromEntries(Object.entries(update).filter(([, value]) => value != null)), toolCallId: key };
    const prior = this.tools.get(key);
    if (prior && prior.status !== "in_progress" && call.status !== prior.status) return;
    this.calls.set(key, call);
    const item = toolItem(call, this.hooks, prior, this.id);
    if (!item || JSON.stringify(prior) === JSON.stringify(item)) return;
    this.tools.set(key, item);
    this.completeMessage();
    this.emit({ type: item.status === "in_progress" ? prior ? "item.updated" : "item.started" :
      prior?.completedAt ? "item.updated" : "item.completed", item });
  }

  update(update: acp.SessionUpdate) {
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk":
        if (update.content.type === "text") this.text(update.sessionUpdate === "agent_message_chunk"
          ? "assistant_message" : "reasoning", update.content.text, update.messageId);
        break;
      case "tool_call":
      case "tool_call_update":
        this.tool(update);
        break;
      case "notice":
        this.emit({ type: "item.completed", item: { kind: "notice", id: randomUUID(), turnId: this.id,
          status: "completed", startedAt: Date.now(), completedAt: Date.now(), level: update.severity === "info" ? "info" : "warning",
          text: [update.title, update.description].filter(Boolean).join("\n") } });
        break;
      case "plan": {
        this.completeMessage();
        const prior = this.todo;
        this.todo = { kind: "todo", id: prior?.id ?? randomUUID(), turnId: this.id, status: "in_progress",
          startedAt: prior?.startedAt ?? Date.now(), completedAt: null, explanation: null,
          entries: update.entries.map(e => ({ text: e.content, status: e.status })) };
        this.emit({ type: prior ? "item.updated" : "item.started", item: this.todo });
        break;
      }
    }
  }

  finish(outcome: TurnOutcome, error: string | null, stoppedByUser?: boolean) {
    this.completeMessage(outcome);
    for (const item of [...this.tools.values(), this.todo]) {
      if (item?.status === "in_progress") this.emit({ type: "item.completed",
        item: { ...item, status: outcome, completedAt: Date.now() } });
    }
    this.emit({ type: "turn.completed", turnId: this.id, durationMs: Date.now() - this.startedAt, outcome, error, stoppedByUser, failure: this.failure,
      ...this.ledger.fields() });
  }
}
