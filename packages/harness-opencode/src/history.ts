import type { OpenCodeClient, SessionInfo, SessionMessageInfo, ToolContent } from "@opencode/client";
import { cursorPages, isObject, type ForkHandle, type NativeHistory } from "@terret/harness-api";
import type { ForkPoint, Item, TodoEntry, ToolKind, TurnCompletion } from "@terret/protocol";
import { editChanges } from "./edits.ts";

export async function messages(api: OpenCodeClient, info: SessionInfo) {
  const result: SessionMessageInfo[] = [];
  const pages = cursorPages(async cursor => {
    const page = await api.message.list({ sessionID: info.id, order: cursor ? undefined : "asc", cursor: cursor ?? undefined });
    return { data: page.data, nextCursor: page.cursor.next || null };
  });
  for await (const rows of pages) {
    for (const message of rows) {
      if (info.revert?.messageID === message.id) return result;
      result.push(message);
    }
  }
  return result;
}

export function output(content: ToolContent[]) {
  return content.map(c => c.type === "text" ? c.text : c.uri).join("\n");
}

export function failureStatus(error: { type: string; message: string }) {
  return error.type === "aborted" && error.message === "The user declined this tool call" ? "declined" : "failed";
}

const kinds = new Map<string, ToolKind>([
  ["bash", "shell"], ["read", "read"], ["edit", "edit"], ["write", "edit"], ["apply_patch", "edit"], ["patch", "edit"],
  ["glob", "search"], ["grep", "search"], ["webfetch", "fetch"], ["websearch", "web_search"], ["task", "subagent"],
  ["subagent", "subagent"], ["shell", "shell"],
]);

export function toolItem(message: string, id: string, name: string, turnId: string, startedAt: number): Extract<Item, { kind: "tool" }> {
  return { id: message + ":tool:" + id, turnId, startedAt, status: "in_progress", kind: "tool",
    tool: kinds.get(name) ?? "other", name, title: name, output: null, exitCode: null, changes: [], durationMs: null, completedAt: null };
}

export function projectTool(item: Extract<Item, { kind: "tool" }>, metadata: unknown): Item {
  if (item.name !== "todowrite" || item.status !== "completed") return item;
  const source = isObject(metadata) && Array.isArray(metadata.todos) ? metadata : item.input;
  if (!isObject(source) || !Array.isArray(source.todos)) return item;
  const entries: TodoEntry[] = [];
  for (const todo of source.todos) {
    if (!isObject(todo) || typeof todo.content !== "string") return item;
    const { status } = todo;
    if (status === "cancelled") continue;
    if (status !== "pending" && status !== "in_progress" && status !== "completed") return item;
    entries.push({ text: todo.content, status });
  }
  const { id, turnId, status, startedAt, completedAt } = item;
  return { id, turnId, status, startedAt, completedAt, kind: "todo", entries, explanation: null };
}

export function history(rows: SessionMessageInfo[], saved: readonly Item[] = []): NativeHistory {
  const items: Item[] = [];
  const turnCompletions: Record<string, TurnCompletion> = {};
  const turnIds = new Set<string>(), clientMessageTurns = new Map<string, string>();
  const previous = new Map(saved.map(item => [item.id, item]));
  let turnId: string | null = null;
  let start = 0;
  for (const row of rows) {
    const startedAt = row.time.created;
    if (row.type === "user" || row.type === "compaction" && !turnId) {
      if (!turnId || row.metadata?.terretSteer !== true) {
        turnId = row.id;
        start = startedAt;
        turnIds.add(turnId);
      }
    }
    if (!turnId) continue;
    const base = { turnId, startedAt, completedAt: startedAt, status: "completed" } as const;
    if (row.type === "user") {
      const dispatchId = row.metadata?.terretDispatch;
      if (typeof dispatchId === "string") clientMessageTurns.set(dispatchId, turnId);
      const old = previous.get(row.id);
      items.push({ ...base, id: row.id, kind: "user_message", dispatchId: typeof dispatchId === "string" ? dispatchId : undefined,
        input: old?.kind === "user_message" ? old.input : [{ type: "text", text: [row.text,
          ...(row.files ?? []).map(file => "[" + (file.name ?? file.mime) + "]")].filter(Boolean).join("\n") }] });
    } else if (row.type === "assistant") {
      const counts = { text: 0, reasoning: 0 };
      for (const part of row.content) {
        if (part.type === "tool") {
          const { state, time } = part;
          const item = toolItem(row.id, part.id, part.name, turnId, time.created);
          item.input = state.input;
          if (item.tool === "edit" && state.status !== "streaming") item.changes = editChanges(state.input, state.metadata);
          if (state.status === "completed" || state.status === "error") {
            item.status = state.status === "completed" ? "completed" : failureStatus(state.error);
            item.output = state.status === "completed" ? output(state.content) : state.error.message;
            item.completedAt = time.completed ?? null;
            item.durationMs = time.completed == null ? null : time.completed - time.created;
          }
          items.push(projectTool(item, state.status === "streaming" ? undefined : state.metadata));
        } else {
          const id = row.id + ":" + part.type + ":" + counts[part.type]++;
          items.push({ ...base, id, completedAt: row.time.completed ?? null,
            kind: part.type === "text" ? "assistant_message" : "reasoning", text: part.text });
        }
      }
    } else if (row.type === "compaction") {
      items.push({ ...base, kind: "compaction", id: row.id, trigger: row.reason,
        status: row.status === "running" ? "in_progress" : row.status });
    } else if (row.type === "idle") {
      turnCompletions[turnId] = { outcome: row.outcome === "succeeded" ? "completed" : row.outcome, durationMs: startedAt - start };
      turnId = null;
    }
  }
  return { items, turnIds, clientMessageTurns, turnCompletions, confirmedEmpty: !rows.length };
}

export async function fork(api: OpenCodeClient, info: SessionInfo, point?: ForkPoint): Promise<ForkHandle> {
  const rows = await messages(api, info);
  const turns = [...history(rows).turnIds!];
  let before: string | undefined;
  if (point) {
    const index = turns.indexOf(point.turnId);
    if (index < 0) throw new Error("OpenCode fork point is missing.");
    before = turns[index + Number(point.position === "after")];
  }
  const source = history(before ? rows.slice(0, rows.findIndex(m => m.id === before)) : rows);
  const copy = await api.session.fork({ sessionID: info.id, before });
  try {
    const dest = history(await messages(api, copy));
    const sourceItems = new Map<string, string>(), sourceTurns = new Map<string, string>();
    if (dest.items.length !== source.items.length) throw new Error("Incomplete OpenCode fork.");
    for (const [index, original] of source.items.entries()) {
      const item = dest.items[index]!;
      if (item.kind !== original.kind ||
          item.kind === "user_message" && original.kind === "user_message" && JSON.stringify(item.input) !== JSON.stringify(original.input) ||
          "text" in item && "text" in original && item.text !== original.text)
        throw new Error("OpenCode fork did not preserve the requested history.");
      sourceItems.set(original.id, item.id);
      if (original.turnId && item.turnId) sourceTurns.set(original.turnId, item.turnId);
    }
    return { harness: "opencode", nativeId: copy.id, cwd: copy.location.directory, sourceItems, sourceTurns };
  } catch (error) {
    await api.session.remove({ sessionID: copy.id });
    throw error;
  }
}

export async function rewind(api: OpenCodeClient, info: SessionInfo, messageID: string) {
  const sessionID = info.id;
  if (info.revert || !history(await messages(api, info)).turnIds?.has(messageID))
    throw new Error("Refresh the OpenCode conversation before rewinding.");
  try {
    const staged = await api.session.revert.stage({ sessionID, messageID, files: false });
    if (staged.messageID !== messageID) throw new Error("OpenCode staged a different rewind point.");
    await api.session.revert.commit({ sessionID });
  } catch (error) {
    await api.session.revert.clear({ sessionID });
    throw error;
  }
}
