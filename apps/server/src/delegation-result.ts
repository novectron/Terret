import type { Item } from "@terret/protocol";

/** The last result in transcript order wins. A newer proposal retires any earlier plan. */
export function lastTurnResult(items: readonly Item[]): string | undefined {
  const latestPlan = items.findLast(item => item.kind === "plan" && item.text.trim());
  const result = items.findLast(item => item.status === "completed" && (
    item.kind === "assistant_message" && !item.draft && item.finalAnswer !== false && item.text.trim() ||
    item.kind === "notice" && item.reviewFindings && item.text.trim() ||
    item.kind === "plan" && item === latestPlan
  ));
  if (result?.kind === "assistant_message" && result.messageId) {
    return items.flatMap(item => item.kind === "assistant_message" && item.messageId === result.messageId &&
      item.status === "completed" && !item.draft && item.finalAnswer !== false && item.text.trim() ? [item.text] : []).join("\n\n").trim();
  }
  return result && "text" in result ? result.text.trim() : undefined;
}
