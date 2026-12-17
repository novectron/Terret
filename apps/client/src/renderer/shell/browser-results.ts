import type { BrowserConversation, ResultOf } from "@terret/protocol";

const PAGE_SIZE = 40;

export type BrowserHits = ReadonlyMap<string, ReadonlySet<string>>;
export type BrowserFilter = "regular" | "archived" | "other";

export const reasonLabel = {
  tempFolder: "Temporary folder", missingFolder: "Folder missing", removed: "Removed", hiddenFolder: "Folder hidden",
} satisfies Record<NonNullable<BrowserConversation["otherReason"]>, string>;

export function actionFor(row: BrowserConversation) {
  if (row.action === "Bring back") return row.folderMissing && !row.canLocate ? undefined : row.action;
  if (row.archived) return "Unarchive";
  if (row.otherReason === "hiddenFolder") return "Show folder";
  if (row.otherReason === "missingFolder") return row.canLocate ? "Locate folder…" : undefined;
  return row.action;
}

export function inBrowserFilter(row: BrowserConversation, filter: BrowserFilter) {
  const removed = row.action === "Bring back";
  if (row.archived && !removed) return filter === "archived";
  return filter !== "archived" && (filter === "other" || (!row.otherReason && !removed));
}

/** Sort before slicing so a folder spanning two pages keeps its heading on both. */
export function browserResults(rows: BrowserConversation[], query: string, hitsByHarness: BrowserHits | undefined,
  filter: BrowserFilter, requestedPage: number, messages: ResultOf<"session.search"> = []) {
  const term = query.toLowerCase();
  const matches = rows.filter(r => {
    if (!inBrowserFilter(r, filter)) return false;
    if (!term) return true;
    const hits = hitsByHarness?.get(r.harness);
    return hits?.has(r.nativeId) || r.title.toLowerCase().includes(term) || r.firstPrompt?.toLowerCase().includes(term);
  });
  matches.sort((a, b) => a.cwd.localeCompare(b.cwd) || b.updatedAt - a.updatedAt || a.nativeId.localeCompare(b.nativeId));
  const pages = Math.ceil((messages.length + matches.length) / PAGE_SIZE);
  const page = Math.min(requestedPage, Math.max(0, pages - 1));
  const groups = new Map<string, BrowserConversation[]>();
  const start = page * PAGE_SIZE;
  const end = start + PAGE_SIZE;
  for (const row of matches.slice(Math.max(0, start - messages.length), Math.max(0, end - messages.length))) {
    const group = groups.get(row.cwd);
    if (group) group.push(row);
    else groups.set(row.cwd, [row]);
  }
  return { groups, page, pages, messages: messages.slice(start, end) };
}
