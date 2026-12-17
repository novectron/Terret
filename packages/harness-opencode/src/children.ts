import { isSessionNotFoundError, type OpenCodeClient, type OpenCodeEvent, type SessionInfo } from "@opencode/client";
import type { HarnessEvent } from "@terret/harness-api";
import type { ChildTranscript, ChildWork, Item } from "@terret/protocol";
import { qualified } from "./catalog.ts";
import { history, messages } from "./history.ts";

function describe(info: SessionInfo, parent: Item, root: string, rootTurnId: string | null): ChildWork {
  return {
    id: info.id, kind: "task", parentId: info.parentID!, ownerNativeId: root, parentItemId: parent.id,
    parentTurnId: parent.turnId, rootTurnId, cwd: info.location.directory,
    subagent: { harness: "opencode", model: info.model && qualified(info.model) },
    agentRole: info.agent, title: info.title ?? info.agent ?? "Subagent", startedAt: info.time.created,
    status: info.time.busy || !info.outcome ? "in_progress" : info.outcome === "succeeded" ? "completed" : info.outcome,
    completedAt: info.time.idle,
  };
}

// Tool metadata identifies the call. Confirm ancestry with the native server before reading any transcript.
export async function readChildren(api: OpenCodeClient, root: string, parents: readonly Item[]) {
  const children: ChildTranscript[] = [];
  async function visit(info: SessionInfo, rows: Awaited<ReturnType<typeof messages>>, items: readonly Item[], rootTurn?: string | null) {
    const tools = new Map(items.filter(i => i.kind === "tool" && i.tool === "subagent").map(i => [i.id, i]));
    if (!tools.size) return;
    for (const row of rows) {
      if (row.type !== "assistant") continue;
      for (const part of row.content) {
        if (part.type !== "tool" || part.state.status === "streaming") continue;
        const parent = tools.get(row.id + ":tool:" + part.id);
        const sessionID = part.state.metadata?.sessionID;
        if (!parent || typeof sessionID !== "string") continue;
        try {
          const child = await api.session.get({ sessionID });
          if (child.parentID !== info.id) continue;
          const work = describe(child, parent, root, rootTurn ?? parent.turnId);
          const rows = await messages(api, child);
          const transcript = history(rows);
          children.push({ ...work, items: transcript.items });
          await visit(child, rows, transcript.items, work.rootTurnId);
        } catch (error) {
          if (!isSessionNotFoundError(error)) throw error;
        }
      }
    }
  }
  const info = await api.session.get({ sessionID: root });
  await visit(info, await messages(api, info), parents);
  return children;
}

export class Children {
  private readonly linked = new Map<string, ChildWork>();
  private readonly emit: (event: HarnessEvent) => void;
  constructor(emit: (event: HarnessEvent) => void) { this.emit = emit; }
  has(id: string) { return this.linked.has(id); }

  async link(api: OpenCodeClient, root: string, parent: Item, id: string) {
    if (this.linked.get(id)?.parentItemId === parent.id) return;
    const info = await api.session.get({ sessionID: id }).catch(missingChild);
    if (info?.parentID !== root) return;
    const child = describe(info, parent, root, parent.turnId);
    this.linked.set(id, child);
    this.emit({ type: "child.updated", child });
    if (child.status !== "in_progress") await this.snapshot(api, info);
  }

  async receive(api: OpenCodeClient, event: OpenCodeEvent) {
    if (event.type === "session.deleted") {
      const child = this.linked.get(event.data.sessionID)!;
      this.linked.delete(child.id);
      if (child.status === "in_progress") this.emit({ type: "child.updated", child: { ...child, status: "interrupted" } });
      return;
    }
    if (event.type !== "session.execution.succeeded" && event.type !== "session.execution.failed" &&
        event.type !== "session.execution.interrupted" && event.type !== "session.execution.started") return;
    const id = event.data.sessionID;
    const old = this.linked.get(id)!;
    const status = event.type === "session.execution.started" ? "in_progress" : event.type === "session.execution.succeeded" ? "completed" :
      event.type === "session.execution.interrupted" ? "interrupted" : "failed";
    const child: ChildWork = { ...old, status, completedAt: status === "in_progress" ? undefined : event.created };
    this.linked.set(id, child);
    this.emit({ type: "child.updated", child });
    if (status !== "in_progress") {
      const info = await api.session.get({ sessionID: id }).catch(missingChild);
      if (info) await this.snapshot(api, info);
    }
  }

  private async snapshot(api: OpenCodeClient, info: SessionInfo) {
    const rows = await messages(api, info).catch(missingChild);
    if (!rows) return;
    for (const item of history(rows).items)
      this.emit({ type: "child.item", childId: info.id, event: { type: "item.completed", item } });
  }
}

function missingChild(error: unknown) {
  if (!isSessionNotFoundError(error)) throw error;
}
