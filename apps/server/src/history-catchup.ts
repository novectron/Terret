import type { Item } from "@terret/protocol";
import type { Repos } from "@terret/store";

export const catchUpNoticeId = (nativeId: string) => `terret-history-gap:${nativeId}`;

/** Find the end of the shared history, including a partially imported last turn. */
export function newHistoryItems(saved: Item[], history: Item[], beforeMatch?: (id: string, preceding: Item[]) => void): Item[] {
  const savedIds = new Set(saved.map(item => item.id));
  const nativeIds = new Set(history.map(item => item.id));
  let added: Item[] = [];
  for (const item of history) {
    if (!nativeIds.delete(item.id)) continue;
    if (savedIds.has(item.id)) {
      if (added.length) {
        beforeMatch?.(item.id, added);
        added = [];
      }
    } else {
      added.push(item);
    }
  }
  return added;
}

/** A later Terret turn can follow terminal messages missed during a failed read. */
export function saveCatchUp(repos: Repos, sessionId: string, noticeId: string, saved: Item[], history: Item[],
  recoveredTurns: ReadonlySet<string>): Item[] | undefined {
  const gap = saved.findIndex(item => item.id === noticeId && item.kind === "notice");
  const following = gap < 0 ? [] : saved.slice(gap + 1);
  const followingIds = new Set(following.map(item => item.id));
  const before = new Map<string, Item[]>();
  const appended = newHistoryItems(saved, history, (id, preceding) => {
    if (followingIds.has(id)) before.set(id, preceding);
  });
  const nativeById = new Map(history.map(item => [item.id, item]));
  const updated = new Map(saved.flatMap<readonly [string, Item]>(item => {
    const native = nativeById.get(item.id);
    if (native?.kind !== item.kind) return [];
    const recovered = item.turnId && item.turnId === native.turnId && recoveredTurns.has(item.turnId) && native.status === "completed";
    // The stored copy can still show an interrupted stream when the CLI finished the turn before restart.
    if (item.kind === "plan" && native.kind === "plan" && item.status !== "declined") {
      if (native.status === "declined") return [[item.id, { ...item, status: "declined" }]];
      if (recovered) return [[item.id, { ...item, status: "completed", text: native.text.trim() ? native.text : item.text }]];
    }
    if (item.kind === "assistant_message" && native.kind === "assistant_message") {
      const finalAnswer = native.finalAnswer ?? item.finalAnswer;
      if (recovered) return [[item.id, { ...item, status: "completed", text: native.text.trim() ? native.text : item.text,
        draft: native.draft ?? item.draft, finalAnswer }]];
      if (finalAnswer !== item.finalAnswer) return [[item.id, { ...item, finalAnswer }]];
    }
    if (recovered && item.kind === "notice" && native.kind === "notice" && native.reviewFindings && native.text.trim())
      return [[item.id, { ...item, status: "completed", text: native.text, reviewFindings: true }]];
    return [];
  }));
  if (gap < 0 && !appended.length && !updated.size) return;
  const tail = following.flatMap(item => before.get(item.id)?.concat(item) ?? [item]).concat(appended);
  repos.transaction(() => {
    for (const items of [...before.values(), appended, updated.values()]) {
      for (const item of items) repos.items.upsertItem(sessionId, item.id, item.turnId, item);
    }
    if (gap >= 0) repos.native.resolveHistoryGap(sessionId, noticeId, tail.map(item => item.id));
  });
  return (gap < 0 ? saved : saved.slice(0, gap)).concat(tail).map(item => updated.get(item.id) ?? item);
}
