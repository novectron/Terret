import { isDeepStrictEqual } from "node:util";
import { chatInput, deliveryParts, promptActionsAllowed } from "@terret/acf-agent";
import { messageText, searchWhitespace } from "./message-text.ts";
import { hasAgentReply, advanceReplyBoundary, forkReply, type ReplyBoundary, compactedTurns, sentDocumentUsage, type DocumentUsage, type HistoryUpdate, type Item, type SessionEvent,
  type SessionSnapshot, type SessionSummary, type SessionView, type TurnMarker } from "@terret/protocol";

/** An empty query supplies the rail, including steers that share the opening prompt's turn. */
export function findMessages(items: Item[], query: string) {
  const needle = searchWhitespace(query).toLocaleLowerCase();
  return items.flatMap((item, position) => {
    const prompt = item.kind === "user_message";
    if (!needle && (!prompt || deliveryParts(item))) return [];
    const body = messageText(item);
    if (!body) return [];
    const match = needle ? body.toLocaleLowerCase().indexOf(needle) : 0;
    if (match < 0) return [];
    const start = Math.max(0, match - 30);
    return [{ id: item.id, position, preview: body.slice(start, start + 160) }];
  });
}

const PAGE_ITEMS = 100;

export type LoadedHistory = { snapshotSeq: number; start: number; children: Set<string> };

/** A late steer or notice can interleave turns. Only cut where no turn crosses the boundary. */
export function pageStart(items: Item[], before: number) {
  const target = Math.max(0, before - PAGE_ITEMS);
  if (!target) return 0;
  const last = new Map<string, number>();
  for (let i = 0; i < before; i++) {
    const id = items[i]!.turnId;
    if (id) last.set(id, i);
  }
  let end = -1, start = 0;
  for (let i = 0; i <= target; i++) {
    if (end < i) start = i;
    const turn = items[i]!.turnId;
    if (turn) end = Math.max(end, last.get(turn)!);
  }
  return start;
}

type IndexedTurn = { marker: TurnMarker; reply: ReplyBoundary };

function appendTurnItem(turns: Map<string, IndexedTurn>, item: Item, first: number) {
  if (!item.turnId) return;
  let turn = turns.get(item.turnId);
  if (!turn) {
    turn = { marker: { turnId: item.turnId, first, promptActions: false, forkAfter: false }, reply: {} };
    turns.set(item.turnId, turn);
  }
  const { marker, reply } = turn;
  if (marker.promptId === undefined && item.kind === "user_message") {
    marker.promptId = item.id;
    const input = chatInput(item);
    if (input.length) marker.prompt = input;
    marker.promptActions = promptActionsAllowed(item);
  }
  advanceReplyBoundary(reply, item);
  marker.forkAfter = !!forkReply(reply);
}

export function indexTurns(items: Item[]) {
  const turns = new Map<string, IndexedTurn>();
  items.forEach((item, i) => appendTurnItem(turns, item, i));
  return turns;
}

function facts(items: Item[], usage = sentDocumentUsage(items)) {
  return { hasReply: items.some(hasAgentReply),
    hasModelPrompt: items.some(i => i.kind === "user_message" && i.turnId !== null && i.status === "completed"),
    documentBytes: usage.bytes, documentPages: Number.isFinite(usage.pages) ? usage.pages : null };
}

function itemReviews(item?: Item) {
  if (item?.kind !== "user_message") return [];
  return item.input.flatMap(part => {
    if (part.type !== "text") return [];
    if (part.review) return [part.review];
    // Imported native prompts keep the numbered quote but can lose the structured paths.
    const paths = Array.from(part.text.matchAll(/^Review comment on (.+?)(?: \((?:before|after)\))?\r?\n> /gm))
      .flatMap(m => m[1]!.split(" → ").map(label => label.replace(/:\d+(?:–\d+)?$/, "")));
    return paths.length ? [{ paths }] : [];
  });
}

export function pagedSnapshot(summary: SessionSummary, view: SessionView, seq: number, rewindStopsAtCompaction: boolean, turns: ReturnType<typeof indexTurns>, usage?: DocumentUsage): SessionSnapshot {
  const start = pageStart(view.items, view.items.length);
  const reviews = Object.fromEntries(view.items.flatMap(item => {
    const refs = itemReviews(item);
    return refs.length ? [[item.id, refs] as const] : [];
  }));
  return { summary, seq, start, history: { turns: [...turns.values()].map(t => ({ ...t.marker })),
    compacted: [...compactedTurns(rewindStopsAtCompaction, view.items)], facts: facts(view.items, usage), reviews },
    childrenWithItems: view.children.filter(c => c.items.length).map(c => c.id),
    view: { ...view, items: view.items.slice(start), children: view.children.map(c => ({ ...c, items: [] })) } };
}

/** Positions stay stable until a replacement snapshot. The common streaming target is the tail. */
export function eventPosition(items: Item[], event: SessionEvent) {
  const id = "item" in event ? event.item.id : event.type === "item.delta" ? event.itemId
    : event.type === "turn.completed" && event.outcome === "failed" && event.error ? "turn-error-" + event.turnId : undefined;
  if (id === undefined) return;
  const position = items.at(-1)?.id === id ? items.length - 1 : items.findIndex(i => i.id === id);
  return position < 0 ? undefined : position;
}

/** Appends fold one row. Only replacements that affect a boundary need to replay its turn. */
export function indexChange(turns: ReturnType<typeof indexTurns>, rewindStopsAtCompaction: boolean, items: Item[], previous: Item | undefined, position: number): HistoryUpdate | undefined {
  const item = items[position];
  if (!item || item === previous) return;
  const prompt = item.kind === "user_message" || previous?.kind === "user_message";
  const moved = previous && previous.turnId !== item.turnId;
  const change: HistoryUpdate = {};
  if (prompt) {
    const refs = itemReviews(item);
    if (!isDeepStrictEqual(refs, itemReviews(previous))) change.reviews = { [item.id]: refs };
  }
  const affected = new Set([item.turnId, previous?.turnId]);
  const revised = previous && (moved || prompt || item.kind !== previous.kind ||
    item.kind === "assistant_message" && previous.kind === "assistant_message" &&
    (item.finalAnswer !== previous.finalAnswer || item.status !== previous.status || !!item.text !== !!previous.text));
  for (const id of affected) {
    if (!id || previous && !revised) continue;
    const old = turns.get(id)?.marker;
    const before = old && { ...old };
    if (!previous) appendTurnItem(turns, item, position);
    else {
      turns.delete(id);
      items.forEach((row, i) => { if (row.turnId === id) appendTurnItem(turns, row, i); });
    }
    const marker = turns.get(id)?.marker;
    if (!marker) { change.removedTurn = id; continue; }
    if (!before) { (change.turns ??= []).push({ ...marker }); continue; }
    const patch = {
      ...(marker.first !== before.first && { first: marker.first }),
      ...(marker.forkAfter !== before.forkAfter && { forkAfter: marker.forkAfter }),
      ...(marker.promptActions !== before.promptActions && { promptActions: marker.promptActions }),
      ...(marker.promptId !== before.promptId && { promptId: marker.promptId ?? null }),
      ...(!isDeepStrictEqual(marker.prompt, before.prompt) && { prompt: marker.prompt ?? null }),
    };
    if (Object.keys(patch).length) (change.turns ??= []).push({ turnId: id, ...patch });
  }
  if (moved || item.kind === "compaction" || previous?.kind === "compaction") change.compacted = [...compactedTurns(rewindStopsAtCompaction, items)];
  if (prompt || hasAgentReply(item) !== hasAgentReply(previous)) change.facts = facts(items);
  return Object.keys(change).length ? change : undefined;
}
