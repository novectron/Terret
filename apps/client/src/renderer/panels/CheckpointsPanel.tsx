import { hasRunningTurn, type SessionSummary } from "@terret/protocol";
import { History } from "lucide-react";
import { useMemo } from "react";
import { useSessionView } from "../state/session-view.ts";
import { RestoreFilesAction } from "../transcript/RestoreFiles.tsx";
import { changedTurns } from "./changed-turns.ts";
import { showSessionChanges } from "./changes-target.ts";
import { DiffStats } from "./ChangedFiles.tsx";

/** Every turn that changed files, newest first, with a way back to the files from before it. */
export function CheckpointsPanel({ session }: { session: SessionSummary }) {
  const view = useSessionView(s => s.sessionId === session.id ? s.view : null);
  const markers = useSessionView(s => s.sessionId === session.id ? s.history?.turns : undefined);
  const changes = view?.turnChanges;
  const turns = useMemo(() => changes && markers ? changedTurns(changes, markers).reverse() : [], [changes, markers]);
  if (!view) return null;
  if (!turns.length) return <div className="panel-empty"><History size={20} strokeWidth={1.5} />
    <p>No checkpoints yet. Terret saves one around each turn that changes files in a Git project.</p></div>;
  const restorable = !session.archived && !session.nativeGone && !view.cliAttached;
  return <ol className="checkpoints" aria-label="Checkpoints">
    {turns.map(({ turnId, label, files }) => <li key={turnId}>
      <button type="button" className="changes-file-head" title={label} onClick={() => showSessionChanges(session.id, { kind: "turn", turnId })}>
        <History size={15} strokeWidth={1.75} aria-hidden="true" />
        <span className="file-name"><span>{label}</span>
          <small>{files.length} file{files.length === 1 ? "" : "s"} changed</small></span>
        <DiffStats added={files.reduce((n, f) => n + f.added, 0)} removed={files.reduce((n, f) => n + f.removed, 0)} />
      </button>
      {restorable && <RestoreFilesAction sessionId={session.id} turnId={turnId} turnRunning={hasRunningTurn(view)} />}
    </li>)}
  </ol>;
}
