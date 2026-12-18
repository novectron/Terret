import { messageText, searchWhitespace } from "./message-text.ts";
import { turnCwd, taskFolder } from "./session-membership.ts";

import type { Router } from "./router.ts";
import { eventPosition, indexChange, findMessages, indexTurns, pagedSnapshot, pageStart } from "./session-pages.ts";
import { exportConversation as formatConversation, lastReply, recapAttribution, settledReply } from "./conversation-export.ts";
import { countRunningSubagents } from "./session-entry.ts";
import { settledQuestion } from "./session-questions.ts";
import { sessionAttachment } from "./session-attachment.ts";
import { dirname } from "node:path";
import { emptyView, sentDocumentUsage, type DocumentUsage, type FileStat, type NotificationOf, type SessionEvent, type SessionView, type Usage, ErrorCode, RpcError, type Item, type ParamsOf, RecalledPrompt, type SessionSnapshot } from "@terret/protocol";
import type { Entry, SessionCore } from "./session-core.ts";
import * as registry from "./harness-registry.ts";

export function invalidateDocumentUsage(entry: Entry): void {
  entry.transcript.documents = undefined;
  entry.transcript.revision = (entry.transcript.revision ?? 0) + 1;
}

export function savedDocumentUsage(core: Pick<SessionCore, "view">, entry: Entry): {
  revision: number; usage: DocumentUsage; hasPrompt(id: string): boolean;
} {
  const items = core.view(entry).items;
  if (entry.transcript.documents?.items === items) {
    const cached = entry.transcript.documents;
    return { revision: cached.revision, usage: cached.usage, hasPrompt: id => cached.prompts.has(id) };
  }
  const usage = sentDocumentUsage(items);
  const prompts = new Set(items.filter(item => item.kind === "user_message").map(item => item.id));
  const cached = { revision: entry.transcript.revision ?? 0, usage, prompts, items };
  entry.transcript.documents = cached;
  return { revision: cached.revision, usage: cached.usage, hasPrompt: id => cached.prompts.has(id) };
}

export function observeDocumentItem(entry: Entry, previous: readonly Item[], next: readonly Item[], event: SessionEvent): void {
  if (!entry.transcript.documents || entry.transcript.documents.items !== previous) return;
  if (event.type === "history.reset" || (event.type === "turn.completed" && event.itemOrder && next !== previous)) {
    invalidateDocumentUsage(entry);
    return;
  }
  if ("item" in event && event.item.kind === "user_message") {
    if (entry.transcript.documents.prompts.has(event.item.id)) {
      entry.transcript.documents = undefined;
      return;
    }
    const added = sentDocumentUsage([event.item]);
    entry.transcript.documents.usage = {
      bytes: entry.transcript.documents.usage.bytes + added.bytes,
      pages: entry.transcript.documents.usage.pages + added.pages,
    };
    entry.transcript.documents.prompts.add(event.item.id);
  }
  entry.transcript.documents.items = next;
}

function entrySnapshot(core: SnapshotHost, entry: Entry) {
  const view = core.view(entry);
  return pagedSnapshot(core.publicSummary(entry), view, entry.seq,
    !!core.harnesses.get(entry.summary.harness)?.capabilities.rewindStopsAtCompaction, entry.transcript.turns = indexTurns(view.items),
    savedDocumentUsage(core, entry).usage);
}

export function subscribe(core: SnapshotHost & Pick<SessionCore, "entry">, clientId: string, sessionId: string): SessionSnapshot {
  const entry = core.entry(sessionId);
  const snap = entrySnapshot(core, entry);
  entry.subscribers.set(clientId, { snapshotSeq: snap.seq, start: snap.start, children: new Set() });
  return snap;
}

async function search(core: SessionCore, { query, projectId, archived }: ParamsOf<"session.search">) {
  const needle = searchWhitespace(query).toLocaleLowerCase();
  const chats = core.listSessions(archived).filter(s => s.archived === archived &&
    (!projectId || s.projectId === projectId));
  const rows = await core.repos.items.searchMessages(chats.map(s => s.id), needle, messageText);
  const hits = new Map(rows.map(row => [row.sessionId, row]));
  return chats.flatMap(({ id, title, harness }) => {
    const hit = hits.get(id);
    if (!hit) return [];
    const start = Math.max(0, hit.text.toLocaleLowerCase().indexOf(needle) - 30);
    return [{ sessionId: id, itemId: hit.itemId, title, harness, preview: hit.text.slice(start, start + 160) }];
  });
}

export function find(core: Pick<SessionCore, "entry" | "view">, clientId: string, { sessionId, snapshotSeq, query, itemId }: ParamsOf<"session.find">) {
  const entry = core.entry(sessionId), loaded = entry.subscribers.get(clientId);
  if (!loaded || typeof loaded === "symbol" || loaded.snapshotSeq !== snapshotSeq)
    throw new RpcError(ErrorCode.Conflict, "The conversation has changed");
  const items = core.view(entry).items;
  if (!itemId) return findMessages(items, query);
  const position = items.findIndex(item => item.id === itemId);
  return position < 0 ? [] : [{ id: itemId, position, preview: "" }];
}

export function recordPrompt(core: Pick<SessionCore, "soloConversation" | "repos" | "notifyAll">, { sessionId, prompt }: ParamsOf<"promptHistory.record">) {
  const { summary } = core.soloConversation(sessionId);
  const saved = RecalledPrompt.parse(prompt);
  core.repos.drafts.recordPrompt(sessionId, saved);
  core.notifyAll("promptHistory.changed", { harness: summary.harness, prompt: saved });
}

export function copyReply(core: Pick<SessionCore, "soloConversation" | "view">, sessionId: string) {
  return lastReply(core.view(core.soloConversation(sessionId)).items);
}

export function exportConversation(core: Pick<SessionCore, "soloConversation" | "view" | "harnesses">, sessionId: string, markdown?: boolean) {
  const entry = core.soloConversation(sessionId);
  const harness = registry.harness(core, entry.summary.harness);
  const format = markdown ? "markdown" : harness.conversationExport ?? "markdown";
  const view = core.view(entry);
  const content = formatConversation(view.items, format, harness.displayName, harness.includeReasoningInExport?.(view.settings) ?? true);
  if (!content) throw new RpcError(ErrorCode.InvalidParams, "There are no messages to export.");
  return { content, format };
}

export async function recap(core: Pick<SessionCore, "soloConversation" | "view" | "harnesses">, sessionId: string) {
  const entry = core.soloConversation(sessionId);
  const { nativeId, cwd, harness, nativeGone } = entry.summary;
  const adapter = registry.harness(core, harness), view = core.view(entry);
  const point = settledReply(view);
  if (!adapter.recap || !nativeId || nativeGone || !point?.turnId)
    throw new RpcError(ErrorCode.InvalidParams, "A recap is unavailable until the conversation has a reply.");
  return adapter.recap({ harness, nativeId, cwd: view.settings.transcriptCwd ?? cwd }, view.settings.appliedModel ?? view.settings.model, {
    lastTurnId: point.turnId, attribution: recapAttribution(view.items.slice(0, view.items.indexOf(point))),
  });
}

export async function sideQuestion(core: Pick<SessionCore, "soloConversation" | "view" | "harnesses" | "repos">, sessionId: string, question: string) {
  const entry = core.soloConversation(sessionId);
  const { nativeId, cwd, harness, nativeGone, archived } = entry.summary;
  const adapter = registry.harness(core, harness), view = core.view(entry);
  const point = settledReply(view);
  if (!adapter.sideQuestion || !nativeId || nativeGone || archived || !point?.turnId)
    throw new RpcError(ErrorCode.InvalidParams, "Ask a side question after the first reply finishes.");
  return adapter.sideQuestion({ harness, nativeId, cwd: view.settings.transcriptCwd ?? cwd }, view.settings.appliedModel ?? view.settings.model, point.turnId, question, {
    prompts: view.items.flatMap(item => item.kind === "user_message" ? [{ id: item.id, turnId: item.turnId }] : []),
    mcpChoices: core.repos.sessionSettings.mcpChoices(sessionId),
    replyItemId: point.id,
  });
}

export function attachment(core: Pick<SessionCore, "soloConversation" | "view" | "chatsDir" | "fabric" | "repos">, params: ParamsOf<"session.attachment">) {
  const entry = core.soloConversation(params.sessionId);
  const item = core.view(entry).items.find(item => item.id === params.itemId);
  const part = item?.kind === "user_message" ? item.input[params.part] : undefined;
  if (!part || part.type !== "image" && part.type !== "document")
    throw new RpcError(ErrorCode.InvalidParams, "That message has no attachment here.");
  const cwd = item?.turnId ? turnCwd(core, entry, item.turnId) : entry.summary.cwd;
  return sessionAttachment(dirname(core.chatsDir), cwd, part, !!params.open);
}

export function loadPage(core: Pick<SessionCore, "entry" | "view" | "notifyClient">, clientId: string, { sessionId, snapshotSeq, target }: ParamsOf<"session.loadPage">) {
  const entry = core.entry(sessionId), loaded = entry.subscribers.get(clientId);
  if (!loaded || typeof loaded === "symbol" || loaded.snapshotSeq !== snapshotSeq) throw new RpcError(ErrorCode.Conflict, "The conversation has changed");
  const view = core.view(entry);
  let items: Item[], start = 0;
  if (target.kind === "older") {
    if (target.before !== loaded.start) throw new RpcError(ErrorCode.Conflict, "The page has changed");
    start = pageStart(view.items, loaded.start);
    items = view.items.slice(start, loaded.start);
    loaded.start = start;
  } else {
    const child = view.children.find(c => c.id === target.childId);
    if (!child) throw new RpcError(ErrorCode.NotFound, "Unknown child");
    items = child.items;
    loaded.children.add(child.id);
  }
  // Put the page on the same ordered stream before any event can target its newly loaded rows.
  core.notifyClient(clientId, "session.page", { sessionId, snapshotSeq, target, start, items });
}

export function unsubscribe(core: Pick<SessionCore, "entries">, clientId: string, sessionId?: string): void {
  if (sessionId) {
    core.entries.get(sessionId)?.subscribers.delete(clientId);
    return;
  }
  for (const e of core.entries.values()) e.subscribers.delete(clientId);
}

export function terminalFolder(core: FileFolderHost & Pick<SessionCore, "requireNativeHistory">, sessionId: string): string {
  core.requireNativeHistory(sessionId);
  if (core.entry(sessionId).goingOffline === "handoff") throw new Error("Wait for the worktree handoff to finish.");
  return fileFolder(core, sessionId);
}

export function fileFolder(core: FileFolderHost, sessionId: string, childId?: string): string {
  const entry = core.entry(sessionId);
  if (childId) {
    const cwd = core.view(entry).children.find(c => c.id === childId)?.cwd;
    if (!cwd) throw new RpcError(ErrorCode.InvalidParams, "The child working folder is unavailable");
    return cwd;
  }
  return taskFolder(core, entry) ?? entry.summary.cwd;
}

export function recordTerminalItem(core: Pick<SessionCore, "entries" | "apply">, sessionId: string, item: Extract<Item, { kind: "tool" }>): void {
  const entry = core.entries.get(sessionId);
  if (entry) core.apply(entry, { type: item.status === "in_progress" ? "item.started" : "item.completed", item });
}

type SnapshotHost = Pick<SessionCore, "harnesses" | "view" | "publicSummary">;
type FileFolderHost = Pick<SessionCore, "entry" | "view" | "fabric" | "teamsEnabled" | "repos">;

export function view(core: Pick<SessionCore, "repos">, entry: Entry): SessionView {
  if (!entry.view) {
    // Anything still running when the server last stopped can't resume mid-stream.
    const items = (core.repos.items.listItems(entry.summary.id) as Item[]).map((i): Item => {
      if (i.kind === "question" && i.delivery === "queued" && i.queueId) return settledQuestion(i, core.repos.queue.getQueueItem(i.queueId));
      if (i.kind === "question" && i.delivery === "sending") return { ...i, delivery: "open", detail: "Delivery could not be confirmed after the restart." };
      return i.status === "in_progress" && !entry.live ? { ...i, status: "interrupted" } : i;
    });
    const usage = core.repos.sessions.getSession(entry.summary.id)?.usage as Usage | null;
    const turnChanges = core.repos.checkpoints.listTurnFiles(entry.summary.id) as Record<string, FileStat[]>;
    const turnCompletions = core.repos.items.listTurnCompletions(entry.summary.id);
    const children = core.repos.items.listChildren(entry.summary.id);
    invalidateDocumentUsage(entry);
    entry.view = { ...emptyView(entry.summary.settings, entry.summary.status), children: children.map(c => c.subagent
      ? { ...c, stopId: undefined, detached: c.status === "in_progress" ? true : undefined }
      : {
        ...c, stopId: undefined, status: c.status === "in_progress" ? "interrupted" : c.status,
        items: c.items.map(i => i.status === "in_progress" ? { ...i, status: "interrupted" } : i),
      }), items, usage: usage ?? null, turnChanges, turnCompletions };
  }
  return entry.view;
}

export function sendEvent(core: Pick<SessionCore, "notifyClient" | "harnesses">, entry: Entry, previous: SessionView, view: SessionView, event: SessionEvent) {
  const sessionId = entry.summary.id, seq = entry.seq;
  const position = eventPosition(view.items, event);
  const old = position === undefined ? undefined : previous.items[position];
  const history = position === undefined ? undefined : indexChange(entry.transcript.turns ??= indexTurns(previous.items), !!core.harnesses.get(entry.summary.harness)?.capabilities.rewindStopsAtCompaction, view.items, old, position);
  for (const [clientId, loaded] of entry.subscribers) {
    if (typeof loaded === "symbol") continue;
    if (event.type === "child.item" && !loaded.children.has(event.childId)) {
      if ("item" in event.event && !previous.children.find(c => c.id === event.childId)?.items.length) {
        core.notifyClient(clientId, "session.childHasItems", { sessionId, seq, childId: event.childId });
      }
    } else if (position !== undefined && position < loaded.start) {
      const completion = event.type === "turn.completed" ? { turnId: event.turnId, ...view.turnCompletions![event.turnId]! } : undefined;
      core.notifyClient(clientId, "session.olderChanged", { sessionId, seq, position, history, completion });
    } else {
      core.notifyClient(clientId, "session.event", { sessionId, seq, event, position, history });
    }
  }
}

export function sendMetadata(core: Pick<SessionCore, "notifyClient">, entry: Entry, patch: Pick<NotificationOf<"session.metadata">, "cliAttached" | "turnChanges">) {
  const seq = ++entry.seq;
  for (const [clientId, loaded] of entry.subscribers) {
    if (typeof loaded !== "symbol") core.notifyClient(clientId, "session.metadata", { sessionId: entry.summary.id, seq, ...patch });
  }
}

export function sendSnapshot(core: SnapshotHost & Pick<SessionCore, "notifyClient" | "publishSummary">, entry: Entry, previous?: SessionView): void {
  if (previous && countRunningSubagents(previous) !== countRunningSubagents(entry.view)) core.publishSummary(entry);
  entry.seq++;
  if (!entry.subscribers.size) return;
  const snapshot = entrySnapshot(core, entry);
  for (const [clientId, loaded] of entry.subscribers) {
    if (typeof loaded === "symbol") continue;
    loaded.start = snapshot.start;
    loaded.snapshotSeq = snapshot.seq;
    loaded.children.clear();
    core.notifyClient(clientId, "session.snapshot", snapshot);
  }
}

export function registerTranscriptRoutes(router: Router, sm: SessionCore) {
  const ok = { ok: true as const };
  router
    .handle("session.search", params => search(sm, params))
    .handle("session.find", (params, ctx) => find(sm, ctx.clientId, params))
    .handle("session.copyReply", ({ sessionId }) => copyReply(sm, sessionId))
    .handle("session.export", ({ sessionId, markdown }) => exportConversation(sm, sessionId, markdown))
    .handle("session.recap", ({ sessionId }) => recap(sm, sessionId))
    .handle("session.sideQuestion", ({ sessionId, question }) => sideQuestion(sm, sessionId, question))
    .handle("session.attachment", params => attachment(sm, params))
    .handle("session.loadPage", (params, ctx) => (loadPage(sm, ctx.clientId, params), ok))
    .handle("session.unsubscribe", ({ sessionId }, ctx) => (unsubscribe(sm, ctx.clientId, sessionId), ok));
}
