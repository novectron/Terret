import type { OpenCodeEvent } from "@opencode/client";
import { TurnLedger, type DispatchOptions, type HarnessEvent } from "@terret/harness-api";
import type { Item, UserInput } from "@terret/protocol";
import { failureStatus, output, projectTool, toolItem } from "./history.ts";
import { editChanges } from "./edits.ts";

export class Turn {
  readonly id: string;
  readonly startedAt = Date.now();
  readonly ledger = new TurnLedger();
  readonly items = new Map<string, Item>();
  readonly pending = new Map<string, { input: UserInput; options: DispatchOptions; confirm?(result: "delivered" | "cancelled" | "unknown"): void }>();
  private compaction?: string;
  readonly emit: (event: HarnessEvent) => void;

  constructor(id: string, emit: (event: HarnessEvent) => void) {
    this.id = id;
    this.emit = emit;
  }

  publish(item: Item) {
    const type = item.status !== "in_progress" ? "item.completed" : this.items.has(item.id) ? "item.updated" : "item.started";
    this.items.set(item.id, item);
    this.emit({ type, item });
  }

  accept(id: string, input: UserInput, options: DispatchOptions) {
    const clientMessageId = options.clientMessageId;
    this.ledger.observeNativeItem(id, clientMessageId, { kind: options.origin ?? "other", dispatch: id === this.id });
    this.emit({ type: id === this.id ? "turn.started" : "turn.kind", turnId: this.id,
      ...this.ledger.fields(), clientMessageId });
    if (!input.length) return;
    const item: Item = { id, turnId: this.id, status: "completed", kind: "user_message", input,
      dispatchId: clientMessageId, startedAt: Date.now(), completedAt: Date.now(), origin: options.origin === "fabric" ? "fabric" : "you" };
    this.items.set(id, item);
    this.emit({ type: "item.completed", item, clientMessageId });
  }

  consume(event: OpenCodeEvent) {
    switch (event.type) {
      case "session.compaction.started":
      case "session.compaction.ended":
      case "session.compaction.failed": {
        const id = this.compaction ??= ("inputID" in event.data && event.data.inputID) || event.id;
        const running = event.type === "session.compaction.started";
        this.publish({ id, turnId: this.id, kind: "compaction", trigger: event.data.reason,
          startedAt: this.items.get(id)?.startedAt ?? event.created, completedAt: running ? null : event.created,
          status: running ? "in_progress" : "error" in event.data ? "failed" : "completed",
          error: "error" in event.data ? event.data.error.message : undefined });
        if (!running) this.compaction = undefined;
        return;
      }
      case "session.inbox.delivered":
      case "session.inbox.cancelled": {
        const { inboxID } = event.data;
        const steer = this.pending.get(inboxID);
        if (!steer) return;
        this.pending.delete(inboxID);
        if (steer.confirm) steer.confirm(event.type === "session.inbox.delivered" ? "delivered" : "cancelled");
        else if (event.type === "session.inbox.delivered") this.accept(inboxID, steer.input, steer.options);
        return;
      }
      case "session.text.delta":
      case "session.reasoning.delta":
      case "session.text.ended":
      case "session.reasoning.ended": {
        const data = event.data;
        const reasoning = event.type.startsWith("session.reasoning.");
        const id = data.assistantMessageID + (reasoning ? ":reasoning:" : ":text:") + data.ordinal;
        const item = this.items.get(id);
        const block = { id, turnId: this.id, kind: reasoning ? "reasoning" : "assistant_message",
          text: item && "text" in item ? item.text : "", status: "in_progress",
          startedAt: item?.startedAt ?? event.created, completedAt: null } as const;
        if ("text" in data) this.publish({ ...block, text: data.text, status: "completed", completedAt: event.created });
        else {
          if (!item) this.publish(block);
          this.items.set(id, { ...block, text: block.text + data.delta });
          this.emit({ type: "item.delta", itemId: id, field: "text", delta: data.delta });
        }
        return;
      }
      case "session.tool.input.started": {
        const { assistantMessageID, id, name } = event.data;
        this.publish(toolItem(assistantMessageID, id, name, this.id, event.created));
        return;
      }
      case "session.tool.called":
      case "session.tool.success":
      case "session.tool.failed": {
        const data = event.data;
        const item = this.items.get(data.assistantMessageID + ":tool:" + data.id);
        if (item?.kind !== "tool") return;
        if ("input" in data) this.publish({ ...item, input: data.input,
          changes: item.tool === "edit" ? editChanges(data.input) : [] });
        else this.publish(projectTool({ ...item, status: "error" in data ? failureStatus(data.error) : "completed",
          changes: item.tool === "edit" && data.metadata ? editChanges(item.input, data.metadata) : item.changes,
          output: "error" in data ? data.error.message : output(data.content), completedAt: event.created,
          durationMs: event.created - (item.startedAt ?? event.created) }, data.metadata));
      }
    }
  }
}
