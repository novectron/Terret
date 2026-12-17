import { useAction } from "../ui/use-action.ts";
import { errorText } from "../../shared/error-text.ts";
import type { SessionSummary } from "@terret/protocol";
import { useId, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { Button, Sheet, SheetActions } from "../ui/primitives.tsx";
import { harnessName } from "./SessionBits.tsx";
import { useUi } from "../state/ui.ts";
import { useWorkspace } from "../state/workspace.ts";
import { delegatedChats } from "../state/delegated-chats.ts";
import { useWorktreeRemoval, WorktreeRemoval } from "./WorktreeRemoval.tsx";

const RECENT_ACTIVITY_MS = 5 * 60_000;

export function DeleteSessionSheet({ session, canDeleteNative, onClose }: { session: SessionSummary; canDeleteNative: boolean; onClose(): void }) {
  const client = useConnection(s => s.client);
  const sessions = useWorkspace(s => s.sessions);
  const children = delegatedChats(sessions, session.id);
  const [alsoDelete, setAlsoDelete] = useState(false);
  const { pending: busy, error, setError, act: perform } = useAction();
  const removal = useWorktreeRemoval(session.worktree ? session.id : undefined, true);
  const noteId = useId();
  const cli = harnessName(session.harness);
  const hasNative = canDeleteNative && !!session.nativeId && !session.nativeGone;
  const deleteNative = hasNative && alsoDelete;
  const running = session.status === "working" || session.status === "awaiting-input" || session.status === "starting";
  const recent = running || Date.now() - session.updatedAt <= RECENT_ACTIVITY_MS;

  async function remove() {
    if (!client || busy || removal.loading) return;
    await perform(async () => {
      const { keptFolder } = await client.request("session.delete", { sessionId: session.id, deleteNative,
        ...(children.length && { confirmedDelegates: children.map(child => child.id) }),
        ...(session.runningSubagents && { confirmedSubagents: session.runningSubagents }), ...removal.params });
      onClose();
      if (keptFolder) useUi.setState({ keptWorktree: { path: keptFolder, deleted: true } });
    }, err => { removal.refresh(); setError(errorText(err)); });
  }

  return <Sheet title="Delete conversation?" confirm busy={busy} onClose={onClose}>
    <p className="sheet-text">{session.nativeGone
      ? `${cli} no longer has this conversation. Deleting “${session.title}” removes Terret’s saved copy and can’t be undone.`
      : `Permanently delete “${session.title}” and its saved history from Terret?`}</p>
    {session.runningSubagents > 0 && <p className="sheet-text">Deleting will stop {session.runningSubagents} running subagent{session.runningSubagents === 1 ? "" : "s"}.</p>}
    {children.length > 0 && <>
      <p className="sheet-text">Delete these delegated chats too. Their worktree folders and native CLI histories will be kept.</p>
      <ul className="sheet-text">{children.map(child => <li key={child.id}>{child.title}</li>)}</ul>
    </>}
    {running && <p className="sheet-text sheet-note">Terret will close the running session first.</p>}
    {session.worktree && <WorktreeRemoval tree={session.worktree} removal={removal} busy={busy} />}
    {hasNative && <>
      <label className="sheet-text sheet-checkbox">
        <input type="checkbox" checked={alsoDelete} disabled={busy} aria-describedby={deleteNative ? noteId : undefined}
          onChange={e => setAlsoDelete(e.target.checked)} />
        Also delete from {cli}
      </label>
      {deleteNative && <p id={noteId} className="sheet-text sheet-note" role="status">This also deletes the conversation and its subagent history from {cli}. This can’t be undone.</p>}
      {recent && <p className="sheet-text sheet-note">This conversation was recently active. If it’s open in a terminal, close it before deleting it from {cli}.</p>}
    </>}
    {error && <p role="alert" className="sheet-text sheet-error">{error}</p>}
    <SheetActions><Button variant="destructive" disabled={busy || !client || removal.loading} onClick={() => void remove()}>
      {busy ? "Deleting…" : "Delete"}
    </Button></SheetActions>
  </Sheet>;
}
