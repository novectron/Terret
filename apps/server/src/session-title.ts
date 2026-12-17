import { isTeamMember } from "./session-membership.ts";
import type { Entry, SessionCore } from "./session-core.ts";
import { hasAgentReply, type SessionView, type UserInput } from "@terret/protocol";

export const DEFAULT_TITLE = "New session";

function promptText(input: UserInput) {
  return input.flatMap(part => part.type === "text" ? [part.text] : []).join(" ");
}

export function shortTitle(text: string): string {
  return text.length > 60 ? `${text.slice(0, 57).trimEnd()}…` : text;
}

export function titleFrom(input: UserInput): string {
  return shortTitle(promptText(input).replace(/\s+/g, " ").trim()) || DEFAULT_TITLE;
}

export function titleFromFirstPrompt(core: SessionCore, entry: Entry, input: UserInput): void {
  if (!entry.summary.titleChosen && entry.summary.title === DEFAULT_TITLE) {
    core.updateSummary(entry, { title: titleFrom(input) }, true);
  }
}

export function suggestFirstReplyTitle(core: SessionCore, entry: Entry, previous: SessionView, view: SessionView, turnId: string) {
  const live = entry.live;
  const { id, nativeId, title } = entry.summary;
  if (!nativeId || !live?.suggestTitle || !live.setSuggestedTitle) return;
  const setTitle = live.setSuggestedTitle.bind(live);
  const eligible = () => core.autoTitle() && !isTeamMember(core, entry.summary.id) && !entry.summary.titleChosen &&
    entry.summary.title === title && entry.summary.nativeId === nativeId && entry.transcript.nativeTitleFor !== nativeId &&
    core.entries.get(id) === entry && entry.live === live && !entry.goingOffline;
  if (!eligible() || entry.transcript.titleRequestedFor === nativeId || !view.items.some(item => item.turnId === turnId && hasAgentReply(item)) ||
    previous.items.some(item => item.turnId && item.turnId !== turnId && hasAgentReply(item) &&
      previous.turnCompletions?.[item.turnId]?.outcome === "completed")) return;
  entry.transcript.titleRequestedFor = nativeId;
  void live.suggestTitle(turnId).then(async suggested => {
    if (!suggested || !eligible()) return;
    const write = (entry.nativeMutation ?? Promise.resolve()).then(async () => {
      if (!eligible()) return;
      await setTitle(suggested);
      if (eligible()) core.updateSummary(entry, { title: shortTitle(suggested) }, false);
    });
    const settled = write.then(() => {}, () => {});
    entry.nativeMutation = settled;
    try { await write; } finally {
      if (entry.nativeMutation === settled) delete entry.nativeMutation;
    }
  }).catch(error => core.log.warn("could not suggest a title", { sessionId: id, error: String(error) }));
}
