import type { FileStat, HistoryIndex, SessionView } from "@terret/protocol";

/** Turns that changed files, oldest first, labeled by the prompt that started them. */
export function changedTurns(changes: SessionView["turnChanges"], markers: HistoryIndex["turns"]): { turnId: string; label: string; files: FileStat[] }[] {
  return markers.filter(t => changes[t.turnId]?.length).map(t => ({
    turnId: t.turnId, label: t.prompt?.find(p => p.type === "text")?.text ?? "Turn", files: changes[t.turnId]!,
  }));
}
