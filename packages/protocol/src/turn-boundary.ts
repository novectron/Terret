import type { Item } from "./harness.ts";

export type ReplyBoundary = { last?: string; marked?: string };

/** A native final answer survives trailing reasoning and failure rows. Unmarked text must end the work. */
export function advanceReplyBoundary(boundary: ReplyBoundary, item: Item) {
  if (item.kind === "assistant_message" && item.status === "completed" && item.text && item.finalAnswer !== false) {
    boundary.last = item.id;
    if (item.finalAnswer) boundary.marked = item.id;
  } else if (item.kind !== "compaction" && item.kind !== "notice" && item.kind !== "question") {
    boundary.last = undefined;
  }
}

export function forkReply(boundary: ReplyBoundary) {
  return boundary.last ?? boundary.marked;
}

export function hasAgentReply(item?: Item) {
  return item?.kind === "question" || item?.kind === "assistant_message" && !!item.text;
}
