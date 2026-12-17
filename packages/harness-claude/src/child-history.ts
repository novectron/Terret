import type { getSubagentMessages, listSubagents } from "@anthropic-ai/claude-agent-sdk";
import type { PersistenceHandle } from "@terret/harness-api";
import type { ChildTranscript, Item } from "@terret/protocol";
import { historyToItems } from "./history.ts";
import { offsetPages } from "./pages.ts";
import { savedTaskOutcomes } from "./transcripts.ts";

export async function readChildHistory({ nativeId, cwd }: PersistenceHandle, parents: readonly Item[],
  prior: readonly ChildTranscript[], list: typeof listSubagents, read: typeof getSubagentMessages) {
  const results: ChildTranscript[] = [];
  const outcomes = await savedTaskOutcomes(cwd, nativeId);
  const pending = new Map<string, { tool?: string; parent?: string; model?: string; finished: boolean; items: Item[] }>();
  const listed = await list(nativeId, { dir: cwd });
  for (const child of prior) if (child.taskId && outcomes.has(child.taskId) && !listed.includes(child.taskId)) {
    pending.set(child.taskId, { tool: child.parentItemId, finished: false, items: [] });
  }
  for (const agent of listed) {
    const pages = offsetPages(page => read(nativeId, agent, { dir: cwd, ...page }), m => m.uuid);
    let tool: string | undefined, parent: string | undefined, model: string | undefined;
    let finished = false;
    const previous = prior.find(child => child.taskId === agent);
    async function* ownMessages() {
      for await (const page of pages) {
        for (const msg of page) {
          finished = msg.type === "assistant" && (msg.message as { stop_reason?: string } | null)?.stop_reason === "end_turn";
          const reported = msg.type === "assistant" && (msg.message as { model?: string } | null)?.model;
          if (typeof reported === "string") model = reported;
          tool ??= msg.parent_tool_use_id ?? undefined;
          parent ??= msg.parent_agent_id ?? undefined;
        }
        // This file already scopes all its messages to one agent.
        yield page.map(m => ({ ...m, parent_tool_use_id: null }));
      }
    }
    const items = await historyToItems(ownMessages(), previous?.items);
    pending.set(agent, { tool, parent, model, finished, items });
  }
  function attach(parentId: string, parentAgent: string | undefined, rows: readonly Item[], rootTurn?: string | null) {
    for (const [taskId, saved] of pending) {
      if (saved.parent && saved.parent !== parentAgent) continue;
      const row = rows.find(i => i.kind === "tool" && i.tool === "subagent" &&
        (i.id === saved.tool || i.output?.match(/(?:^|\n)agentId:\s*([^\s)]+)/i)?.[1] === taskId));
      const old = prior.find(child => child.taskId === taskId && child.parentId === parentId);
      if ((!row || row.kind !== "tool") && !old) continue;
      const tool = row?.kind === "tool" ? row : undefined;
      const latest = outcomes.get(taskId);
      const outcome = old?.runId && latest?.runId && latest.runId < old.runId ? undefined : latest;
      const backgrounded = old?.backgrounded || tool?.backgrounded ||
        !!(tool?.input && typeof tool.input === "object" && "run_in_background" in tool.input && tool.input.run_in_background);
      const status = outcome?.status ?? (tool?.status === "failed" ? "failed" :
        saved.finished || !backgrounded && tool?.status === "completed" ? "completed" : "in_progress");
      pending.delete(taskId);
      const child: ChildTranscript = { ...old, id: old?.id ?? tool!.id, taskId, parentId, parentItemId: tool?.id ?? old?.parentItemId,
        parentTurnId: tool?.turnId ?? old?.parentTurnId ?? null, backgrounded, ownerNativeId: nativeId,
        cwd: old?.cwd ?? (tool && !(tool.input as { isolation?: string } | undefined)?.isolation && parentId === nativeId ? cwd : undefined),
        rootTurnId: old?.rootTurnId ?? rootTurn ?? tool?.turnId ?? null, kind: "task", title: tool?.title ?? old!.title,
        subagent: { harness: "claude", model: saved.model ?? old?.subagent?.model }, startedAt: old?.startedAt ?? tool?.startedAt ?? undefined,
        completedAt: status === "in_progress" ? undefined : outcome?.completedAt ?? (!backgrounded ? tool?.completedAt ?? undefined : undefined),
        runId: outcome?.runId ?? old?.runId, detached: status === "in_progress" ? true : undefined, stopId: undefined,
        items: saved.items, status };
      results.push(child);
      attach(child.id, taskId, saved.items, child.rootTurnId);
    }
  }
  attach(nativeId, undefined, parents);
  return results;
}
