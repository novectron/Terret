import { pdfPageCount } from "@terret/platform/pdf";
import type { ForkHandle, HistoryPrompt, NativeFileRewind, NativeHistoryRequest, PersistenceHandle } from "@terret/harness-api";
import { type Item, type InputPart, type ForkPoint } from "@terret/protocol";
import type { ClaudeSessionDeps, QueryLike } from "./query-types.ts";
import { blockToItem, toolResultPatch, toolResultText } from "./mapping.ts";

/** One message from Claude Code's transcript (getSessionMessages). */
export type TranscriptMessage = {
  type: "user" | "assistant" | "system";
  uuid: string;
  parent_tool_use_id: string | null;
  message: unknown;
  priority?: "now" | "next" | "later";
  /** Structured tool output, when the transcript entry carries it. */
  tool_use_result?: unknown;
};

type Block = { type: string; title?: string; text?: string; thinking?: string; id?: string; name?: string; input?: Record<string, unknown>; tool_use_id?: string; content?: unknown; is_error?: boolean; source?: { media_type?: string; type?: string; data?: string; url?: string } };

function nativeDocumentUsage(blocks: Block[]) {
  let bytes = 0, pages = 0;
  for (const block of blocks) {
    bytes += Buffer.byteLength(JSON.stringify(block)) + 1;
    if (block.source?.media_type === "text/plain") continue;
    const data = block.source?.type === "base64" && block.source.data;
    pages += (data && pdfPageCount(Buffer.from(data, "base64"))) || Infinity;
  }
  return { bytes, pages: Number.isFinite(pages) ? pages : null };
}

const blocksOf = (message: unknown): Block[] => {
  const content = (message as { content?: unknown })?.content;
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? (content as Block[]) : [];
};

/** Prompts Claude Code injects itself (command wrappers, reminders), not typed by the user. */
const isSynthetic = (text: string) => /^\s*<(command-|local-command-|system-reminder|user-memory-input)/.test(text) || text.startsWith("Caveat: The messages below were generated");

const isPromptText = (b: Block) => b.type === "text" && !!b.text && !isSynthetic(b.text);
const isAttachment = (b: Block) => b.type === "image" || b.type === "document";
const terminal = (m: TranscriptMessage) => m.type === "assistant" &&
  (m.message as { stop_reason?: string } | null)?.stop_reason === "end_turn";
const interrupted = (b: Block) => b.type === "text" && b.text === "[Request interrupted by user]" ||
  b.type === "tool_result" && toolResultText(b.content) === "[Request interrupted by user for tool use]";

function transcriptTurnIds(saved: readonly HistoryPrompt[], pendingPrompts?: NativeHistoryRequest["pendingPrompts"], pendingTurns?: ReadonlySet<string>) {
  const prompts = new Map(saved.map(item => [item.id, item.turnId]));
  // Claude uses the opening prompt UUID as the turn id, even if the app missed its transcript row.
  for (const turn of pendingTurns ?? []) if (!prompts.has(turn)) prompts.set(turn, turn);
  let active: string | null = null;
  return (m: TranscriptMessage, blocks: Block[]) => {
    if (m.parent_tool_use_id !== null) return;
    if (terminal(m)) active = null;
    const pending = pendingPrompts?.get(m.uuid);
    if (m.type !== "user" || !prompts.has(m.uuid) && !pending && (blocks.some(b => b.type === "tool_result") ||
      !blocks.some(b => isAttachment(b) || isPromptText(b)))) return;
    // Saved echoes know the actual turn. A steer without an echo belongs to the open turn.
    active = prompts.get(m.uuid) ?? pending?.turnId ?? (m.priority === "next" || pending?.steer ? active : null) ?? m.uuid;
    return active;
  };
}

/** Distinguish new turns from steers the same way when displaying or editing history. */
export function transcriptEnd(messages: TranscriptMessage[], turnId: string, position: ForkPoint["position"],
  prompts: HistoryPrompt[] = [], missingPrompt = "That prompt could not be found in Claude Code's transcript") {
  const start = messages.findIndex(m => m.type === "user" && m.uuid === turnId);
  if (start < 0) throw new Error(missingPrompt);
  if (position === "before") return start;
  const turnOf = transcriptTurnIds(prompts);
  for (const [index, message] of messages.entries()) {
    const turn = turnOf(message, blocksOf(message.message));
    if (index > start && turn === message.uuid) return index;
  }
  return messages.length;
}

export function sideQuestionAnchor(messages: TranscriptMessage[], turnId: string, prompts: HistoryPrompt[], replyItemId?: string) {
  if (!messages.some(message => message.type === "user" && message.uuid === turnId) && replyItemId) {
    const suffix = replyItemId.lastIndexOf(":");
    const reply = suffix < 0 ? replyItemId : replyItemId.slice(0, suffix);
    const message = messages.findLast(entry => entry.type === "assistant" &&
      (entry.uuid === reply || (entry.message as { id?: string })?.id === reply));
    if (message) return message.uuid;
  }
  const end = transcriptEnd(messages, turnId, "after", prompts, "The settled turn could not be found in Claude Code's transcript.");
  const anchor = messages[end - 1];
  if (!anchor || anchor.uuid === turnId) throw new Error("The settled turn is not available in Claude Code's transcript.");
  return anchor.uuid;
}

async function readTranscript(deps: ClaudeSessionDeps, id: string, cwd: string) {
  const messages = await deps.getSessionMessages(id, cwd);
  return messages.filter(m => m.parent_tool_use_id === null && (m.type === "user" || m.type === "assistant"));
}

export async function forkHistory(deps: ClaudeSessionDeps, handle: PersistenceHandle, transcriptCwd: string,
  point?: ForkPoint, sourceItems: Item[] = []): Promise<ForkHandle> {
  const prompts = sourceItems.filter(item => item.kind === "user_message");
  const messages = await readTranscript(deps, handle.nativeId, transcriptCwd);
  const end = point ? transcriptEnd(messages, point.turnId, point.position, prompts) : messages.length;
  if (point && !end) throw new Error("There is no earlier turn to fork");
  const nativeId = await deps.forkSession(handle.nativeId, transcriptCwd, point ? messages[end - 1]!.uuid : undefined);
  const copy = await readTranscript(deps, nativeId, transcriptCwd);
  const kept = messages.slice(0, end);
  if ((point && copy.length !== end) || kept.some((m, i) => copy[i]?.type !== m.type)) {
    throw new Error("Claude Code did not copy the expected conversation history");
  }
  const messageIds = new Map(kept.map((m, i) => [m.uuid, copy[i]!.uuid]));
  const sourceTurns = new Map<string, string>();
  for (const { turnId } of sourceItems) {
    const copiedTurn = turnId && messageIds.get(turnId);
    if (turnId && copiedTurn) sourceTurns.set(turnId, copiedTurn);
  }
  const omittedPrompts = prompts.filter(prompt => !messageIds.has(prompt.id));
  // Claude identifies an opening prompt with the same UUID as its turn.
  const omittedTurns = new Set(omittedPrompts.filter(prompt => prompt.id === prompt.turnId).map(prompt => prompt.id));
  const omittedItems = new Set(omittedPrompts.map(prompt => prompt.id));
  const blockOrigins = new Map(messageIds);
  for (const [index, message] of kept.entries()) {
    if (message.type !== "assistant") continue;
    const liveId = (message.message as { id?: string })?.id;
    const copiedId = (copy[index]!.message as { id?: string })?.id;
    if (liveId && liveId !== message.uuid) blockOrigins.set(liveId, copiedId ?? copy[index]!.uuid);
  }
  const forkItems = new Map<string, string>();
  for (const item of sourceItems) {
    const suffix = item.id.lastIndexOf(":");
    const envelope = blockOrigins.get(suffix < 0 ? item.id : item.id.slice(0, suffix));
    if (envelope) forkItems.set(item.id, suffix < 0 ? envelope : envelope + item.id.slice(suffix));
  }
  return { ...handle, nativeId, sourceItems: forkItems, sourceTurns, omittedItems, omittedTurns };
}

export async function rewindClaudeFiles(query: QueryLike, turnId: string, dryRun: boolean): Promise<NativeFileRewind> {
  const rewind = async (preview: boolean) => {
    try {
      return await (preview ? query.rewindFiles(turnId, { dryRun: true }) : query.rewindFiles(turnId));
    } catch (error) {
      return { canRewind: false, error: error instanceof Error ? error.message : String(error) };
    }
  };
  const preview = await rewind(true);
  const result = preview.canRewind && !dryRun ? await rewind(false) : preview;
  return { source: "native", canRewind: result.canRewind, filesChanged: result.canRewind ? preview.filesChanged ?? [] : [],
    error: result.error, skippedLinks: result.skippedLinks,
    ...(!result.canRewind && /no (?:file )?checkpoint found/i.test(result.error ?? "") && { missingCheckpoint: true as const }) };
}

export async function rewindHistory(deps: ClaudeSessionDeps, id: string, cwd: string, turnId: string) {
  const messages = await readTranscript(deps, id, cwd);
  const end = transcriptEnd(messages, turnId, "before");
  return { anchor: messages[end - 1]?.uuid, retained: new Set(messages.slice(0, end).map(m => m.uuid)) };
}

/**
 * Claude Code transcript → timeline items. Steers stay with their opening prompt;
 * tool results complete the tool rows they answer. Subagent internals are skipped.
 */
export async function historyToItems(pages: AsyncIterable<TranscriptMessage[]> | TranscriptMessage[][],
  saved: readonly Item[] = [], retainAttachment?: (block: Block) => InputPart | undefined,
  recovery?: { settled: (turnId: string, outcome: "completed" | "interrupted") => void; prompts: Map<string, string>; pending?: NativeHistoryRequest["pendingPrompts"];
    turns?: ReadonlySet<string> }): Promise<Item[]> {
  const items: Item[] = [];
  const tools = new Map<string, number>();
  let turnId: string | null = null;
  let terminalMessageId: string | undefined;
  const turnOf = transcriptTurnIds(saved.filter(item => item.kind === "user_message"), recovery?.pending, recovery?.turns);

  // Live blocks use the API message id plus a stream index or a UUID. JSONL uses the envelope UUID.
  const liveBlocks = new Map<string, string[]>();
  for (const item of saved) {
    if (item.kind !== "assistant_message" && item.kind !== "reasoning") continue;
    const at = item.id.lastIndexOf(":");
    if (at < 0) continue;
    const key = item.id.slice(0, at) + (item.kind === "reasoning" ? ":thinking" : ":text");
    const ids = liveBlocks.get(key);
    if (ids) ids.push(item.id);
    else liveBlocks.set(key, [item.id]);
  }

  const append = (m: TranscriptMessage) => {
    if (m.parent_tool_use_id !== null) return;
    const blocks = blocksOf(m.message);
    // Claude saves an interruption as a synthetic user entry in the interrupted turn.
    if (m.type === "user" && turnId && !terminalMessageId && recovery?.turns?.has(turnId) &&
      !recovery.pending?.has(m.uuid) && !recovery.turns.has(m.uuid) && blocks.some(interrupted)) {
      recovery.settled(turnId, "interrupted");
      turnId = null;
      return;
    }
    const promptTurn = turnOf(m, blocks);
    // A slash command can have a native UUID without a visible prompt row.
    if (promptTurn) {
      turnId = promptTurn;
      terminalMessageId = undefined;
      recovery?.prompts.set(m.uuid, turnId);
    }

    if (m.type === "user") {
      const results = blocks.filter((b) => b.type === "tool_result");
      for (const r of results) {
        const index = tools.get(r.tool_use_id ?? "");
        if (index === undefined) continue;
        const item = items[index];
        const settled = item && toolResultPatch(item, r.content, r.is_error ? "failed" : "completed", m.tool_use_result, null);
        if (settled?.kind === "plan") items[index] = settled;
        if (settled?.kind !== "tool") continue;
        const output = settled.output ?? "";
        const status = (m.tool_use_result as { status?: string } | undefined)?.status;
        // getSessionMessages preserves the native text receipt even when it omits structured tool results.
        const backgrounded = status === "remote_launched" || status === "async_launched" || (!status && output.startsWith("Async agent launched successfully.") && /^agentId:\s*\S+/m.test(output));
        items[index] = {
          ...settled,
          ...(settled.tool === "subagent" && !r.is_error && backgrounded && { backgrounded: true }),
        };
      }
      const texts = blocks.filter(isPromptText);
      const attachments = blocks.filter(isAttachment);
      if (results.length || (!texts.length && !attachments.length)) return;
      const input = [
        ...attachments.map(b => retainAttachment?.(b) ?? { type: "text" as const, text: b.type === "document" && b.title ? b.title : `[${b.type}]` }),
        ...texts.map((b) => ({ type: "text" as const, text: b.text! })),
      ];
      const docs = attachments.filter(b => b.type === "document");
      items.push({ id: m.uuid, turnId, kind: "user_message", status: "completed", startedAt: null, completedAt: null, input,
        ...(docs.length && { documentUsage: nativeDocumentUsage(docs) }) });
      return;
    }

    if (m.type !== "assistant") return;
    const messageId = (m.message as { id?: string })?.id ?? m.uuid;
    if (terminalMessageId && terminalMessageId !== messageId) turnId = null;
    const draft = blocks.some(b => b.type === "tool_use") || (m.message as { stop_reason?: string })?.stop_reason === "tool_use";
    blocks.forEach((block, index) => {
      if (block.type === "text" && !block.text || block.type === "thinking" && !block.thinking) return;
      const fallback = m.uuid + ":" + index;
      const id = block.type === "text" || block.type === "thinking"
        ? liveBlocks.get(messageId + ":" + block.type)?.shift() ?? fallback : fallback;
      const item = blockToItem(block, { id, turnId, status: "completed", startedAt: null, completedAt: null },
        { messageId, draft, special: "history" });
      if (!item) return;
      if (item.kind === "tool" || item.kind === "plan") tools.set(item.id, items.length);
      items.push(item);
    });
    // A message with text alone can still be followed by tools. Use Claude's terminal stop reason.
    if (terminal(m)) {
      terminalMessageId = messageId;
      if (turnId) recovery?.settled(turnId, "completed");
    }
  };
  for await (const page of pages) page.forEach(append);
  return items;
}
