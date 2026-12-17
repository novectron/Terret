import { useAction } from "../ui/use-action.ts";
import { errorText } from "../../shared/error-text.ts";
import type { SessionSummary } from "@terret/protocol";
import { useConnection } from "../state/connection.ts";
import { useUi } from "../state/ui.ts";
import { Button, Sheet, SheetActions } from "../ui/primitives.tsx";
import { useWorktreeRemoval, WorktreeRemoval } from "./WorktreeRemoval.tsx";

export function ArchiveSessionSheet({ session, onClose, onArchived }: { session: SessionSummary; onClose(): void; onArchived?(): void }) {
  const client = useConnection(s => s.client);
  const removal = useWorktreeRemoval(session.worktree ? session.id : undefined, false);
  const { pending: busy, error, setError, act: perform } = useAction();
  async function archive() {
    if (!client || busy || removal.loading) return;
    await perform(async () => {
      const { keptFolder, warning } = await client.request("session.archive", { sessionId: session.id, ...(session.runningSubagents && { confirmedSubagents: session.runningSubagents }), ...removal.params });
      onClose();
      onArchived?.();
      if (keptFolder || warning) useUi.setState({ keptWorktree: { path: keptFolder, deleted: false, warning } });
    }, err => { removal.refresh(); setError(errorText(err)); });
  }
  return <Sheet title="Archive session?" confirm busy={busy} onClose={onClose}>
    <p className="sheet-text">Move “{session.title}” to Archive?</p>
    {session.runningSubagents > 0 && <p className="sheet-text">Archiving will stop {session.runningSubagents} running subagent{session.runningSubagents === 1 ? "" : "s"}.</p>}
    {session.worktree && <WorktreeRemoval tree={session.worktree} removal={removal} busy={busy} />}
    {error && <p className="sheet-text sheet-error" role="alert">{error}</p>}
    <SheetActions><Button variant={removal.remove ? "destructive" : "filled"} disabled={busy || !client || removal.loading} onClick={() => void archive()}>
      {busy ? "Archiving…" : "Archive"}
    </Button></SheetActions>
  </Sheet>;
}
