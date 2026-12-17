import type { SessionSummary } from "@terret/protocol";

type Row = { ids: string; running: number; attention: boolean; stopCause?: SessionSummary["stopCause"] };
const empty: Row = { ids: "", running: 0, attention: false };
const indexes = new WeakMap<Record<string, SessionSummary>, ReturnType<typeof indexDelegates>>();

function indexDelegates(sessions: Record<string, SessionSummary>) {
  const children = new Map<string, SessionSummary[]>();
  for (const chat of Object.values(sessions)) {
    if (!chat.delegatedBy) continue;
    const siblings = children.get(chat.delegatedBy);
    if (siblings) siblings.push(chat);
    else children.set(chat.delegatedBy, [chat]);
  }
  const rows = new Map<string, Row>();
  function summarize(parent: string): Row {
    const cached = rows.get(parent);
    if (cached) return cached;
    const row: Row = { ids: "", running: 0, attention: false };
    rows.set(parent, row);
    const direct = children.get(parent) ?? [];
    row.ids = direct.filter(chat => !chat.archived).sort((a, b) => b.createdAt - a.createdAt).map(chat => chat.id).join("\n");
    for (const chat of direct) {
      const nested = summarize(chat.id);
      row.running += nested.running + Number(!chat.archived && !!(chat.busy || chat.delegationPending));
      row.attention ||= nested.attention || !chat.archived && !!chat.delegationRequests?.length;
      row.stopCause ??= nested.stopCause ?? (chat.archived ? undefined : chat.stopCause);
    }
    return row;
  }
  for (const parent of children.keys()) summarize(parent);

  let lastSelection: string | null | undefined;
  let visibleAncestors = new Set<string>();
  return {
    children,
    row(parent: string) { return rows.get(parent) ?? empty; },
    holdsSelection(parent: string, selection: string | null) {
      if (lastSelection !== selection) {
        lastSelection = selection;
        visibleAncestors = new Set();
        let chat = selection ? sessions[selection] : undefined;
        if (!chat?.archived) {
          while (chat?.delegatedBy && !visibleAncestors.has(chat.delegatedBy)) {
            visibleAncestors.add(chat.delegatedBy);
            chat = sessions[chat.delegatedBy];
          }
        }
      }
      return visibleAncestors.has(parent);
    },
  };
}

export function delegationIndex(sessions: Record<string, SessionSummary>) {
  let index = indexes.get(sessions);
  if (!index) {
    index = indexDelegates(sessions);
    indexes.set(sessions, index);
  }
  return index;
}

export function delegatedChats(sessions: Record<string, SessionSummary>, parent: string) {
  const { children } = delegationIndex(sessions);
  const descendants = [...(children.get(parent) ?? [])];
  const visited = new Set([parent]);
  for (const child of descendants) {
    if (visited.has(child.id)) continue;
    visited.add(child.id);
    descendants.push(...children.get(child.id) ?? []);
  }
  return descendants;
}
