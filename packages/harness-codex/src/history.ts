import { folderKey } from "@terret/platform";
import { resolve } from "node:path";
import { listWorktrees } from "@terret/git";
import { type NativeHistory, type NativeSessionQuery } from "@terret/harness-api";
import type { ChildTranscript, Item, NativeSessionRef } from "@terret/protocol";
import { cursorPages } from "@terret/harness-api";
import { CLIENT_INFO } from "./connection.ts";
import type { Thread, ThreadItem, ThreadListParams, ThreadListResponse, Turn } from "./generated/protocol.ts";
import { messageQuestion, mapItem } from "./mapping.ts";
import { emptyThread, missingThread, type CodexRpc } from "./rpc.ts";

const PAGE_SIZE = 100;

/** Codex's cwd filter matches exact paths. Include each checkout Git lists for this repository. */
async function worktreeFolders(cwd: string) {
  const folders = new Map([[folderKey(cwd), cwd]]);
  for (const worktree of await listWorktrees(cwd)) {
    const path = resolve(worktree.path);
    const key = folderKey(path);
    if (!folders.has(key)) folders.set(key, path);
  }
  return folders;
}

export function lineage(thread: Thread) {
  const source = thread.source && typeof thread.source === "object" && "subAgent" in thread.source && thread.source.subAgent;
  const spawn = source && typeof source === "object" && "thread_spawn" in source ? source.thread_spawn : undefined;
  return { parent: thread.parentThreadId ?? spawn?.parent_thread_id, agentRole: thread.agentRole, agentNickname: thread.agentNickname };
}

/** Native collab items identify the threads that received the call. */
export async function readChildThreads(rpc: CodexRpc, root: string, rows: readonly Item[], saved: readonly ChildTranscript[] = []) {
  const children: ChildTranscript[] = [], seen = new Set([root]);
  async function read(parentId: string, parents: readonly Item[], rootTurn?: string | null) {
    for (const item of parents) {
      if (item.kind !== "tool" || item.tool !== "subagent") continue;
      const input = item.input as { receivers?: string[]; model?: string; agentThreadId?: string } | undefined;
      const ids = item.name === "spawnAgent" ? input?.receivers : item.name === "subAgentActivity" ? [input?.agentThreadId] : [];
      for (const id of ids ?? []) {
        if (typeof id === "string") await load(id, { id, parentId, parentItemId: item.id, parentTurnId: item.turnId,
          rootTurnId: rootTurn ?? item.turnId, kind: "thread", title: item.title, status: "in_progress",
          subagent: { harness: "codex", model: input?.model }, startedAt: item.startedAt ?? undefined, items: [] });
      }
    }
  }
  async function load(id: string, source: ChildTranscript) {
    if (seen.has(id)) return;
    seen.add(id);
    try {
      const thread = await readThreadMetadata(rpc, id);
      const { parent, agentRole, agentNickname } = lineage(thread);
      if (parent && parent !== source.parentId) return;
      const turns = await readThreadTurns(rpc, thread, true);
      const turn = turns.at(-1);
      const items = turns.flatMap(t => finishTurn(inlineItems(t, new Set()), t));
      const active = !turn || turn.status === "inProgress";
      const child: ChildTranscript = { ...source, ownerNativeId: root, forkId: id, cwd: thread.cwd, runId: turn?.id,
        subagent: { harness: "codex", model: thread.model ?? source.subagent?.model },
        startedAt: turn?.startedAt != null ? turn.startedAt * 1000 : source.startedAt,
        completedAt: turn?.completedAt != null ? turn.completedAt * 1000 : undefined,
        agentNickname: agentNickname ?? undefined, agentRole: agentRole ?? undefined, items,
        detached: active ? true : undefined, stopId: undefined, status: !turn || turn.status === "inProgress" ? "in_progress" : turn.status };
      children.push(child);
      await read(id, items, child.rootTurnId);
    } catch { /* An ephemeral child may have no saved rollout. */ }
  }
  await read(root, rows);
  for (const child of saved) if (child.subagent?.harness === "codex" && child.ownerNativeId === root) await load(child.id, child);
  return children;
}

export function isSubagent(t: Thread) {
  if (t.parentThreadId || t.source && typeof t.source === "object" && "subAgent" in t.source) return true;
  return [t.source, t.threadSource].some(value => {
    if (typeof value !== "string") return false;
    const source = value.replace(/[-_]/g, "").toLowerCase();
    return source.startsWith("subagent");
  });
}

export function excludedThread(t: Thread) {
  return t.ephemeral || isSubagent(t) || [t.source, t.threadSource].some(source => typeof source === "string" && /^(?:codex[-_]?)?exec$/i.test(source));
}

export function threadRef(t: Thread, archived: boolean): NativeSessionRef {
  return {
    nativeId: t.id,
    title: t.name || t.preview.split(/\r?\n/)[0]?.trim() || "Untitled",
    customTitle: t.name || null,
    summary: null,
    firstPrompt: t.preview,
    cwd: t.cwd,
    // Codex reports seconds.
    createdAt: t.createdAt * 1000,
    updatedAt: t.updatedAt * 1000,
    branch: t.gitInfo?.branch ?? null,
    archived,
    createdByTerret: t.originator === CLIENT_INFO.name,
  };
}

export async function* listThreads(
  list: (params: ThreadListParams) => Promise<ThreadListResponse>,
  { cwd, archived = false, signal }: NativeSessionQuery,
): AsyncGenerator<NativeSessionRef[]> {
  const folders = cwd === undefined ? undefined : await worktreeFolders(cwd);
  const filter = folders && folders.size > 1 ? [...folders.values()] : cwd;
  for (const partition of archived === "all" ? [false, true] : [archived]) {
    const seen = new Set<string>();
    const pages = cursorPages<Thread>(cursor => {
      signal?.throwIfAborted();
      return list({ archived: partition, sortKey: "updated_at", cwd: filter, limit: PAGE_SIZE, cursor });
    });
    for await (const threads of pages) {
      const refs: NativeSessionRef[] = [];
      for (const thread of threads) {
        if (excludedThread(thread) || seen.has(thread.id) || (folders && !folders.has(folderKey(thread.cwd)))) continue;
        seen.add(thread.id);
        refs.push(threadRef(thread, partition));
      }
      if (refs.length) yield refs;
    }
  }
}

export async function searchThreads(rpc: CodexRpc, searchTerm: string, includeArchived: boolean | "only") {
  const ids = new Set<string>();
  const signal = AbortSignal.timeout(10_000);
  for (const archived of includeArchived === "only" ? [true] : includeArchived ? [false, true] : [false]) {
    const pages = cursorPages(cursor => rpc.call("thread/search", {
      searchTerm, archived, limit: PAGE_SIZE, cursor,
    }, signal));
    for await (const page of pages) {
      for (const hit of page) {
        ids.add(hit.thread.id);
      }
    }
  }
  return [...ids];
}

function appendItem(items: Item[], raw: ThreadItem, turnId: string, prompts: Set<string>) {
  // Team receipts use the client id. Preserve it when this prompt was already shown live.
  const savedClientId = raw.type === "userMessage" && !!raw.clientId && prompts.has(raw.clientId);
  const item = mapItem(raw, turnId, "completed", savedClientId, undefined, true);
  if (item) items.push(item.status === "in_progress" ? { ...item, status: "completed" } : item);
  const question = messageQuestion(raw, turnId);
  if (question) items.push(question);
}

function inlineItems(turn: Turn, prompts: Set<string>): Item[] {
  const items: Item[] = [];
  for (const raw of turn.items) appendItem(items, raw, turn.id, prompts);
  return items;
}

function finishTurn(items: Item[], turn: Turn, completions?: NonNullable<NativeHistory["turnCompletions"]>): Item[] {
  if (completions && (turn.status === "completed" || turn.status === "interrupted" || turn.status === "failed")) {
    completions[turn.id] = { outcome: turn.status, durationMs: turn.durationMs ?? null };
  }
  if (turn.status === "failed" && turn.error) {
    items.push({ id: `turn-error-${turn.id}`, turnId: turn.id, kind: "error", status: "completed", startedAt: null, completedAt: null, message: turn.error.message });
  }
  return items;
}

export async function readThreadMetadata(rpc: CodexRpc, threadId: string): Promise<Thread> {
  const { thread } = await rpc.call("thread/read", { threadId, includeTurns: false });
  if (thread.id !== threadId) throw new Error("Codex returned history for a different thread");
  return thread;
}

function turnPages(rpc: CodexRpc, threadId: string, limit: number, sortDirection: "asc" | "desc") {
  return cursorPages(cursor => rpc.call("thread/turns/list", { threadId, limit, sortDirection, cursor, itemsView: "notLoaded" }));
}

async function readTurnPages(rpc: CodexRpc, threadId: string, since?: string): Promise<Turn[]> {
  const turns = new Map<string, Turn>();
  const pages = turnPages(rpc, threadId, since ? 10 : PAGE_SIZE, since ? "desc" : "asc");
  for await (const page of pages) {
    for (const turn of page) {
      if (turns.has(turn.id)) {
        throw new Error("Codex returned incomplete turn history");
      }
      turns.set(turn.id, turn);
      if (turn.id === since) return [...turns.values()].reverse();
    }
  }
  return since ? [...turns.values()].reverse() : [...turns.values()];
}

async function* turnItemPages(rpc: CodexRpc, threadId: string, turn: Turn, limit: number, anchor?: string) {
  if (turn.itemsView === "full") {
    yield turn.items;
    return;
  }
  const pages = cursorPages(cursor => rpc.call("thread/items/list", {
    threadId, turnId: turn.id, limit, sortDirection: "asc", cursor: cursor ?? (anchor ? { type: "item", itemId: anchor } : null),
  }));
  for await (const page of pages) yield page.map(entry => {
    if (entry.turnId !== turn.id || entry.outputDeferred) throw new Error("Codex returned incomplete turn history");
    return { ...entry.item, startedAtMs: entry.startedAtMs ?? entry.item.startedAtMs,
      completedAtMs: entry.completedAtMs ?? entry.item.completedAtMs };
  });
}

async function readItems(rpc: CodexRpc, threadId: string, turns: Turn[], anchors?: Map<string, string | null>): Promise<Turn[]> {
  for (const turn of turns) {
    if (anchors?.get(turn.id) === null) { turn.items = []; continue; }
    if (turn.itemsView === "full") continue;
    const anchor = anchors?.get(turn.id);
    const items: ThreadItem[] = [];
    for await (const page of turnItemPages(rpc, threadId, turn, PAGE_SIZE, anchor ?? undefined)) items.push(...page);
    if (turn.status !== "inProgress") anchors?.set(turn.id, null);
    else {
      // Keep the open tail eligible for replacement as its output grows.
      for (const item of items) {
        if (item.completedAtMs == null) break;
        anchors?.set(turn.id, item.id);
      }
    }
    turn.items = items;
  }
  return turns;
}

/** Legacy rollouts store their items inline. */
export async function readThreadTurns(rpc: CodexRpc, thread: Thread, includeItems = false, anchors?: Map<string, string | null>, since?: string): Promise<Turn[]> {
  const threadId = thread.id;
  if (thread.historyMode !== "legacy") {
    const turns = await readTurnPages(rpc, threadId, since);
    return includeItems ? readItems(rpc, threadId, turns, anchors) : turns;
  }
  const result = await rpc.call("thread/read", { threadId, includeTurns: true });
  if (result.thread.id !== threadId) throw new Error("Codex returned invalid thread history");
  return result.thread.turns;
}

function* clientReceipts(items: readonly ThreadItem[]) {
  for (const item of items) if (item.type === "userMessage") yield item.clientId;
}

export async function findClientTurn(rpc: CodexRpc, threadId: string, clientMessageId: string) {
  let ambiguous = false;
  try {
    const thread = await readThreadMetadata(rpc, threadId);
    const legacy = thread.historyMode === "legacy";
    const pages = legacy ? [await readThreadTurns(rpc, thread, true)] : turnPages(rpc, threadId, 10, "asc");
    const seen = new Set<string>();
    for await (const turns of pages) for (const turn of turns) {
      if (seen.has(turn.id)) throw new Error("Codex returned incomplete turn history");
      seen.add(turn.id);
      ambiguous ||= turn.status === "inProgress";
      const items = legacy ? [turn.items] : turnItemPages(rpc, threadId, turn, 20);
      for await (const page of items) for (const id of clientReceipts(page)) {
        if (id === clientMessageId) return turn.id;
        ambiguous ||= !id;
      }
    }
  } catch (error) {
    // Newly created threads cannot be paged until their first prompt.
    if (!emptyThread(error, threadId) && !missingThread(error, "thread/read", threadId)) throw error;
  }
  if (ambiguous) throw new Error("Codex has a turn without a matching first-prompt receipt. Check its history before retrying.");
}

export async function readThreadHistory(rpc: CodexRpc, threadId: string, saved: readonly Item[] = [], includeClientReceipts = false): Promise<NativeHistory> {
  const turns = await readThreadTurns(rpc, await readThreadMetadata(rpc, threadId), true);
  const prompts = new Set(saved.filter(i => i.kind === "user_message").map(i => i.id));
  const turnCompletions = Object.create(null) as NonNullable<NativeHistory["turnCompletions"]>;
  const clientMessageTurns = includeClientReceipts ? new Map<string, string>() : undefined;
  // The rollout stores the proposal. A decision on a client approval request lives in the saved chat.
  const declinedPlans = new Set(saved.flatMap(item => item.kind === "plan" && item.status === "declined"
    ? [item.id === `plan-${item.turnId}` ? JSON.stringify([item.turnId, item.text]) : item.id] : []));
  const items = turns.flatMap(turn => {
    if (clientMessageTurns) for (const id of clientReceipts(turn.items)) {
      if (id) clientMessageTurns.set(id, turn.id);
    }
    return finishTurn(inlineItems(turn, prompts), turn, turnCompletions).map(item =>
      item.kind === "plan" && (declinedPlans.has(item.id) || declinedPlans.has(JSON.stringify([item.turnId, item.text])))
        ? { ...item, status: "declined" as const } : item);
  });
  return { items, turnCompletions, ...(clientMessageTurns && { clientMessageTurns, turnIds: new Set(turns.map(turn => turn.id)) }) };
}
