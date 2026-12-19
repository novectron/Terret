import { CHATS_PROJECT_ID } from "@terret/protocol";
import { SharedMemory } from "./SharedMemory.tsx";
import { useAction } from "../ui/use-action.ts";
import { useRequest } from "../state/use-request.ts";
import { errorText } from "../../shared/error-text.ts";
import { useWorkspace } from "../state/workspace.ts";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useState } from "react";
import type { TerretClient } from "@terret/client-sdk";
import type { FileRevision, InstructionFile, MemoryAction, MemoryControls, SessionSummary } from "@terret/protocol";
import { Button, DestructiveSheet, Sheet } from "../ui/primitives.tsx";
import "./instruction-sheet.css";

type SessionProps = { client: TerretClient; sessionId: string };
const lines = (text: string) => text.replace(/\r\n?/g, "\n");

function FileEditor({ client, sessionId, file, onBack, onClose }: SessionProps & { file: InstructionFile; onBack(): void; onClose(): void }) {
  const [revision, setRevision] = useState<FileRevision>();
  const [draft, setDraft] = useState("");
  const { pending: busy, act: perform } = useAction();
  const [note, setNote] = useState("");
  const [conflict, setConflict] = useState<FileRevision>();
  const [discard, setDiscard] = useState<() => void>();
  const dirty = !!revision && draft !== lines(revision.text);
  function leave(next: () => void) {
    if (busy) return;
    if (dirty) setDiscard(() => next);
    else next();
  }
  useRequest([client, sessionId, file.id], () => client.request("instructions.read", { sessionId, id: file.id }),
    value => { setRevision(value); setDraft(lines(value.text)); }, setNote);
  async function save() {
    if (!revision) return;
    await perform(async () => {
      const result = await client.request("instructions.save", { sessionId, id: file.id, text: draft, version: revision.version });
      if (result.saved) {
        setRevision(result.revision);
        setDraft(lines(result.revision.text));
        setNote("Saved.");
      } else {
        setConflict(result.revision);
        setNote("The file changed on disk. Copy any draft edits you want to keep, then load the current file.");
      }
    }, err => { setNote(errorText(err)); });
  }
  return <Sheet title="Edit file" onClose={() => leave(onClose)}>
    <Button variant="plain" disabled={busy} onClick={() => leave(onBack)}><ChevronLeft size={14} aria-hidden="true" />Back to files</Button>
    <p className="sheet-text instruction-path">{file.scope} · {file.path}</p>
    {revision && <textarea className="shell-field request-input instruction-editor" rows={12} aria-label={file.path} value={draft}
      disabled={busy} spellCheck={false} onChange={e => { setDraft(e.target.value); if (!conflict) setNote(""); }} />}
    {file.edit && <p className="sheet-text">{file.edit.timing}</p>}
    {note && <p className="sheet-text" role="status">{note}</p>}
    <div className="sheet-actions">
      {conflict ? <Button onClick={() => {
        setRevision(conflict); setDraft(lines(conflict.text)); setConflict(undefined); setNote("");
      }}>Load current file</Button> : <Button variant="filled" disabled={!dirty || busy || !!discard} onClick={() => void save()}>Save</Button>}
    </div>
    {discard && <DestructiveSheet title="Discard your unsaved edits?" action="Discard edits"
      onClose={() => setDiscard(undefined)} onConfirm={discard} />}
  </Sheet>;
}

function ThreadMemory({ client, sessionId }: SessionProps) {
  const [status, setStatus] = useState<MemoryControls | null>(null);
  const [mode, setMode] = useState<"enabled" | "disabled" | "">("");
  const [confirm, setConfirm] = useState(false);
  const { pending: busy, act: perform } = useAction();
  const [note, setNote] = useState("");
  useRequest([client, sessionId], () => client.request("session.memory", { sessionId, action: { kind: "status" } }),
    setStatus, setNote);
  async function change(action: MemoryAction) {
    await perform(async () => {
      try {
        const next = await client.request("session.memory", { sessionId, action });
        setStatus(next);
        if (next && action.kind === "setMode") setMode(action.mode);
        setNote(!next ? "Memory is unavailable." : action.kind === "setMode" ? "" : "Memories reset.");
      } catch (err) {
        setNote(errorText(err));
        setStatus(await client.request("session.memory", { sessionId, action: { kind: "status" } }).catch(() => null));
      }
    });
  }
  return <>
    {status && <section className="thread-memory">
      <h3 className="form-group-title">Thread memory</h3>
      <p className="sheet-text">{status.ready ? "Ready" : "Not ready"} · {status.consolidatedThreads} consolidated threads</p>
      {status.canSetMode && <label className="memory-mode">Thread memory
        <select value={mode} disabled={busy} onChange={e => void change({ kind: "setMode", mode: e.target.value as "enabled" | "disabled" })}>
          <option value="" disabled>Mode not reported</option><option value="enabled">Enabled</option><option value="disabled">Disabled</option>
        </select>
      </label>}
      {status.canReset && <Button variant="plain" disabled={busy} onClick={() => setConfirm(true)}>Reset memories…</Button>}
      {confirm && status.canReset && <DestructiveSheet title="Reset memories?" action="Reset memories" disabled={busy}
        onClose={() => setConfirm(false)} onConfirm={() => change({ kind: "reset", confirmed: true })}>
        <p className="sheet-text">Resetting permanently clears saved memories for all threads in this CLI home.</p>
      </DestructiveSheet>}
    </section>}
    {note && <p className="sheet-text" role="status">{note}</p>}
  </>;
}

export function InstructionSheet({ client, session, onClose, onSettings }: { client: TerretClient; session: SessionSummary; onClose(): void; onSettings?(): void }) {
  const sessionId = session.id;
  const caps = useWorkspace(s => s.harnesses.find(h => h.id === session.harness)?.capabilities);
  const [files, setFiles] = useState<InstructionFile[]>();
  const [selected, setSelected] = useState<InstructionFile>();
  const [error, setError] = useState("");
  const nativeFiles = caps?.instructionFiles && !session.teamMember && !session.team;
  useRequest([client, sessionId, selected, nativeFiles], () => nativeFiles && !selected ? client.request("instructions.list", { sessionId }) : undefined,
    files => { setFiles(files); setError(""); }, setError);
  if (selected) return <FileEditor client={client} sessionId={sessionId} file={selected} onClose={onClose} onBack={() => setSelected(undefined)} />;
  return <Sheet title="Instructions and memory" onClose={onClose}>
      {session.projectId !== CHATS_PROJECT_ID && <SharedMemory key={sessionId} client={client} sessionId={sessionId} />}
      {error && <p className="sheet-text sheet-error">{error}</p>}
      {nativeFiles && !files && !error && <p className="sheet-text">Loading files…</p>}
      {files && !files.some(file => file.loaded !== undefined) && <p className="sheet-note">The current session did not report loaded sources.</p>}
      {files?.map(file => {
        const label = <>{file.scope} · {file.label ?? file.path}
          {file.loaded && " · Loaded"}{file.reason && " · " + file.reason.replaceAll("_", " ")}</>;
        return <div key={file.id}>{!file.edit ? <p className="sheet-text instruction-path" title={file.path}>{label}
          {file.contents === "unavailable" ? " · File unavailable" : " · Source listed only"}</p>
          : <Button className="instruction-file" variant="plain" onClick={() => setSelected(file)} title={file.path}>
            {label}<ChevronRight size={14} aria-hidden="true" />
          </Button>}
          {!!file.globs?.length && <p className="sheet-note">{file.globs.join(", ")}</p>}
          {file.importedBy && <p className="sheet-note">Imported by {file.importedBy}</p>}</div>;
      })}
      {files && <div className="sheet-actions">
        {onSettings && <Button onClick={onSettings}>Memory settings…</Button>}
      </div>}
      {files && caps?.projectMemory && !files.some(f => f.memory) &&
        <p className="sheet-text">No project memory files yet.</p>}
      {!session.teamMember && !session.team && caps?.threadMemory && <ThreadMemory client={client} sessionId={sessionId} />}
  </Sheet>;
}
