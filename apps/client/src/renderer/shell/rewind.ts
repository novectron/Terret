import type { RewindChoices, RewindResult, UserInput } from "@terret/protocol";

export const WAIT_FOR_TURN = "Wait for the current turn to finish.";

export type RewindRequest = { turnId: string; promptId?: string; input?: UserInput; choices: RewindChoices } & (
  | { status: "confirm" | "working" }
  | { status: "done"; result: RewindResult }
  | { status: "failed"; error: string }
);

/** A reply belongs to the session that submitted it, even after navigation. */
export function updateRewinds(current: Record<string, RewindRequest>, { sessionId, request }: {
  sessionId: string; request: RewindRequest | null;
}) {
  const next = { ...current };
  if (request) next[sessionId] = request;
  else delete next[sessionId];
  return next;
}

export function rewindResultTitle({ conversation, files, conversationError }: RewindResult): string {
  if (conversationError) {
    if (conversation) return "Conversation rewound, checkpoint cleanup failed";
    return files?.canRewind ? "Files restored, conversation rewind failed" : "Rewind failed";
  }
  if (files && !files.canRewind) return conversation ? "Conversation rewound, file restore failed" : "File restore failed";
  if (conversation) return files ? "Conversation rewound and files restored" : "Conversation rewound";
  return files ? "Files restored" : "Rewind failed";
}
