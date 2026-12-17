import { errorText } from "../../shared/error-text.ts";
import type { TerretClient } from "@terret/client-sdk";
import type { ResultOf } from "@terret/protocol";
import { useEffect, useState } from "react";

import { updateActivity, setDrafts } from "../state/composer-drafts.ts";
import { useWorkspace } from "../state/workspace.ts";
import { queuedRefresh } from "../state/queued-refresh.ts";
import { editDraftText, emptyDraft, removeSentDraft, type ComposerDraft } from "./composer-input.ts";

/** Resolve the session first so a new chat or worktree uses its actual working folder. */
export async function runComposerCommand(client: TerretClient, draftId: string, submitted: ComposerDraft) {
  const { text } = submitted;
  const sessionId = draftId === "new" ? await useWorkspace.getState().startSession(undefined, id => {
    updateActivity(id, current => ({ ...current, sending: true }));
    setDrafts(s => ({ [id]: submitted, new: removeSentDraft(s.new ?? emptyDraft, submitted) }));
  }) : draftId;
  if (!sessionId) return;
  try {
    await client.request("terminal.command.run", { sessionId, command: text.slice(1) });
    setDrafts(s => {
      const draft = s[sessionId] ?? emptyDraft;
      return { [sessionId]: draft.text === text && draft.commandIntent?.source === submitted.commandIntent?.source
        ? editDraftText(draft, "") : { ...draft, shellError: undefined } };
    });
  } catch (err) {
    // The new session's composer may already have replaced the one that started the command.
    setDrafts(s => ({ [sessionId]: { ...(s[sessionId] ?? emptyDraft), shellError: errorText(err) } }));
  } finally {
    if (draftId === "new") updateActivity(sessionId, current => ({ ...current, sending: false }));
  }
}

/** Resolve state again after a reload or session switch, including commands started in another window. */
export function useComposerShell(client: TerretClient | undefined, sessionId: string | undefined) {
  const [result, setResult] = useState<{
    client: TerretClient; sessionId: string; state?: ResultOf<"terminal.command.state">; error?: string;
  }>();
  useEffect(() => {
    if (!client || !sessionId) return;
    const scope = { client, sessionId };
    const queue = queuedRefresh(async () => {
      const state = await client.request("terminal.command.state", { sessionId });
      if (queue.active) setResult({ ...scope, state });
    }, error => setResult(previous => ({
      ...scope, error, state: previous?.client === client && previous.sessionId === sessionId ? previous.state : undefined,
    })));
    const off = client.on("terminal.command.changed", e => { if (e.sessionId === sessionId) void queue.refresh(); });
    void queue.refresh();
    return () => { queue.dispose(); off(); };
  }, [client, sessionId]);
  return result && result.client === client && result.sessionId === sessionId ? result : { state: undefined, error: undefined };
}
