import { advanceReplyBoundary, forkReply, type ReplyBoundary, type ForkPoint, type Item, type RewindChoices, type UserInput } from "@terret/protocol";
import { createContext, useContext } from "react";
import type { ActOnPlan } from "./PlanActions.tsx";

/** Actions the transcript offers on items, provided by the session screen. */
export type TranscriptActions = {
  openFile?: (path: string, line?: number, childId?: string) => void;
  historySessionId?: string;
  attachmentSessionId?: string;
  stopChild?: (id: string, stopId: string) => Promise<unknown>;
  forkChild?: (id: string) => Promise<unknown>;
  plan?: ActOnPlan;
  teamSuggestionDismissed?: (id: string) => void;
  handoffPlan?(markdown: string): Promise<void>;
  retryGuardianDenial?(actionId: string): Promise<void>;
  rewind?: (turnId: string, input: UserInput | undefined, choices?: RewindChoices, promptId?: string) => void;
  fork?: (point: ForkPoint, input?: UserInput) => void;
};

export const TranscriptActionsContext = createContext<TranscriptActions>({});
export const useTranscriptActions = () => useContext(TranscriptActionsContext);

/** A steer shares its opening prompt's turn. Intermediate assistant text can precede more tools or replies. */
export function turnBoundaries(items: Item[], activeTurnId: string | null) {
  const prompts = new Map<string, Extract<Item, { kind: "user_message" }>>();
  const replies = new Map<string, string>(), ends = new Map<string, string>();
  const turns = new Map<string, Item[]>();
  const boundaries = new Map<string, ReplyBoundary>();
  const retainedReplies = new Set<string>();
  for (const item of items) {
    const turn = item.turnId;
    if (!turn) continue;
    const steps = turns.get(turn);
    if (steps) steps.push(item);
    else turns.set(turn, [item]);
    if (item.kind === "assistant_message" && item.finalAnswer && item.text) {
      retainedReplies.add(item.id);
    }
    const boundary = boundaries.get(turn) ?? {};
    advanceReplyBoundary(boundary, item);
    boundaries.set(turn, boundary);
    // A trailing compaction divider follows the completed turn and its file actions.
    if ((item.kind === "compaction" || item.kind === "notice" && item.turnDetail) && ends.has(turn)) continue;
    ends.set(turn, item.id);
    if (item.kind === "user_message" && !prompts.has(turn)) prompts.set(turn, item);
  }
  for (const [turn, boundary] of boundaries) {
    const id = forkReply(boundary);
    if (id && turn !== activeTurnId) replies.set(turn, id);
  }
  for (const id of replies.values()) retainedReplies.add(id);
  return { prompts, replies, ends, retainedReplies, turns };
}
