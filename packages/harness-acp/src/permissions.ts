import { randomUUID } from "node:crypto";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { RequestNotPendingError, type HarnessEvent } from "@terret/harness-api";
import type { RequestResponse } from "@terret/protocol";
import type { Turn } from "./events.ts";

export class Permissions {
  private readonly pending = new Map<string, (choice?: string) => void>();
  private readonly emit: (event: HarnessEvent) => void;

  constructor(emit: (event: HarnessEvent) => void) { this.emit = emit; }

  get waiting() { return this.pending.size > 0; }

  async request(turn: Turn, req: acp.RequestPermissionRequest, signal: AbortSignal): Promise<acp.RequestPermissionResponse> {
    if (signal.aborted || !req.options.length) return { outcome: { outcome: "cancelled" } };
    const id = randomUUID();
    const { toolCall, options } = req;
    turn.tool(toolCall);
    const item = turn.tools.get(toolCall.toolCallId);
    const choices = options.map(o => ({ id: o.optionId, label: o.name }));
    return new Promise(resolve => {
      const abort = () => this.pending.get(id)?.();
      this.pending.set(id, choice => {
        const option = options.find(o => o.optionId === choice);
        if (choice !== undefined && !option) throw new Error("Invalid permission choice.");
        if (option?.kind === "reject_once" || option?.kind === "reject_always") turn.decline(toolCall.toolCallId);
        this.pending.delete(id);
        signal.removeEventListener("abort", abort);
        resolve({ outcome: choice === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId: choice } });
        this.emit({ type: "request.resolved", requestId: id });
      });
      signal.addEventListener("abort", abort, { once: true });
      const base = { id, turnId: turn.id, itemId: item?.id ?? null, reason: null, defaultToNo: true, choices };
      this.emit({ type: "request.opened", request: item?.changes.length
        ? { ...base, kind: "file_change", changes: item.changes }
        : { ...base, kind: "tool", name: toolCall.name ?? item?.name ?? toolCall.kind ?? "Tool",
            title: toolCall.title ?? item?.title ?? "Allow this action?", input: toolCall.rawInput ?? item?.input ?? toolCall.content } });
    });
  }

  respond(id: string, response: RequestResponse) {
    const resolve = this.pending.get(id);
    if (!resolve) throw new RequestNotPendingError(id);
    if (response.kind === "decision" && response.decision === "cancel") return resolve();
    if (response.kind !== "approval_choice") throw new Error("Choose one of the agent's permission options.");
    resolve(response.id);
  }

  cancel() {
    for (const resolve of this.pending.values()) resolve();
  }
}
