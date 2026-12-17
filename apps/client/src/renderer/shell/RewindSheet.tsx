import { COMPACTION_REWIND_LIMIT, type FileRewindOutcome, type RewindChoices, type RewindFileSource, type RewindResult } from "@terret/protocol";
import { useId } from "react";
import { Button, Sheet, SheetActions } from "../ui/primitives.tsx";
import { rewindResultTitle, WAIT_FOR_TURN, type RewindRequest } from "./rewind.ts";

export function RewindSheet({ request, teamMember, fileSource, compacted, available, turnRunning, onSubmit, onChoose, onClose, focusComposer }: {
  request: RewindRequest; teamMember: boolean; fileSource: RewindFileSource | null | undefined; compacted: boolean; available: boolean; turnRunning: boolean;
  onSubmit(choices: RewindChoices): void; onChoose(choices: RewindChoices): void; onClose(): void; focusComposer(): void;
}) {
  if (request.status === "done") return <RewindResultSheet result={request.result} onClose={() => {
    onClose();
    // The sheet releases the inert app and restores its previous focus on unmount.
    if (request.result.conversation) requestAnimationFrame(focusComposer);
  }} />;

  const busy = request.status === "working";
  if (fileSource === undefined && !busy) return <Sheet title="Rewind to this prompt?" onClose={onClose}>
    <p role="status">{turnRunning ? WAIT_FOR_TURN : "Checking file restore availability…"}</p>
  </Sheet>;

  const canRewind = !!request.input && (!compacted || (busy && request.choices.conversation));
  const canRestore = !teamMember && (!!fileSource || (busy && request.choices.files));
  if (request.choices.files && !request.choices.conversation && !canRestore) {
    return <Sheet title="File restore unavailable" onClose={onClose}><p className="sheet-text">This turn has no available file checkpoint.</p></Sheet>;
  }
  const conversation = canRewind && (!canRestore || request.choices.conversation);
  const files = canRestore && (!canRewind || request.choices.files);
  const conversationNote = "Rewinding removes this prompt and everything after it from the conversation. The prompt returns to the composer for editing.";
  const filesNote = fileSource === "native"
    ? "Undoes the agent's file changes in this turn and every later turn."
    : "Git checkpoints restore changes across this checkout from before this turn. This can replace your edits as well as the agent’s changes.";
  let title = files && !conversation ? "Restore files from before this turn?" : "Rewind to this prompt?";
  if (request.status === "failed") title = request.choices.conversation ? "Rewind failed" : "File restore failed";

  if (!canRewind && !canRestore) return <Sheet title={request.status === "failed" ? title : "Conversation rewind unavailable"} onClose={onClose}>
    <p className="sheet-text">{compacted ? COMPACTION_REWIND_LIMIT : "This turn has no prompt to rewind to."}</p>
  </Sheet>;

  return <Sheet title={title} confirm busy={busy} onClose={onClose}>
    {canRewind && canRestore ? <>
      <RewindOption label="Rewind the conversation" note={conversationNote} checked={conversation} disabled={busy}
        onChange={checked => onChoose({ conversation: checked, files })} />
      <RewindOption label="Restore files" note={filesNote} checked={files} disabled={busy}
        onChange={checked => onChoose({ conversation, files: checked })} />
    </> : <p className="sheet-text sheet-note">{canRewind ? conversationNote : filesNote}</p>}
    {teamMember && <p className="sheet-text sheet-note">The team keeps its shared files.</p>}
    {request.status === "failed" && <p className="sheet-text sheet-error" role="alert">{request.error}</p>}
    {turnRunning && !busy && <p className="sheet-text sheet-note" role="status">{WAIT_FOR_TURN}</p>}
    <SheetActions><Button variant="destructive" disabled={busy || turnRunning || !available || (!conversation && !files)} onClick={() => onSubmit({ conversation, files })}>
      {busy ? "Working…" : conversation && files ? "Rewind and restore files" : files ? "Restore files" : "Rewind"}
    </Button></SheetActions>
  </Sheet>;
}

export function RewindResultSheet({ result, onClose }: { result: RewindResult; onClose(): void }) {
  return <Sheet title={rewindResultTitle(result)} closeLabel="" onClose={onClose}>
    {result.conversation && <p className="sheet-text">The prompt is in the composer.</p>}
    {result.conversationError && <p className="sheet-text sheet-error" role="alert">{result.conversationError}</p>}
    {result.files && <FileOutcome outcome={result.files} showRestored />}
    <SheetActions><Button variant="gray" onClick={onClose}>Done</Button></SheetActions>
  </Sheet>;
}

function RewindOption({ label, note, checked, disabled, onChange }: {
  label: string; note: string; checked: boolean; disabled: boolean; onChange(checked: boolean): void;
}) {
  const id = useId();
  return <div className="rewind-option">
    <input id={id} type="checkbox" checked={checked} disabled={disabled} aria-describedby={id + "-note"} onChange={e => onChange(e.target.checked)} />
    <label htmlFor={id}>{label}</label>
    <p id={id + "-note"} className="sheet-text sheet-note">{note}</p>
  </div>;
}

export function FileOutcome({ outcome, showRestored }: { outcome: FileRewindOutcome; showRestored?: boolean }) {
  const { canRewind, error, filesChanged, skippedLinks, source } = outcome;
  // A restore names who restored the files in the same shape for both harnesses.
  const restoredBy = source !== "checkpoint" ? "The CLI restored these files." : "Terret restored these files from its Git checkpoints.";
  const summary = skippedLinks ? "Files listed in the restore preview"
    : !filesChanged.length ? "No files needed restoring."
    : showRestored ? restoredBy : null;
  const namesCheckpoints = canRewind && summary === restoredBy && source === "checkpoint";
  return <div className="selectable" role="status">
    {!canRewind && <p className="sheet-text sheet-error">{error || "The files could not be restored."}</p>}
    {source === "checkpoint" && !namesCheckpoints && <p className="sheet-text">Terret uses its Git checkpoints.</p>}
    {canRewind && summary && <p className="sheet-text">{summary}</p>}
    {canRewind && filesChanged.length > 0 && <ul className="rewind-files">{filesChanged.map(path => <li key={path}>{path}</li>)}</ul>}
    {!!skippedLinks && <p className="sheet-text">The CLI skipped {skippedLinks} linked {skippedLinks === 1 ? "path" : "paths"}.</p>}
  </div>;
}
