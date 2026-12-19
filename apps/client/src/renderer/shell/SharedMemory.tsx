import { useState } from "react";
import { ChevronRight } from "lucide-react";
import type { TerretClient } from "@terret/client-sdk";
import { MemoryCategory, type MemoryEntry, type MemoryNote, type MemoryText } from "@terret/protocol";
import { Button, DestructiveSheet } from "../ui/primitives.tsx";
import { useAction } from "../ui/use-action.ts";
import { useRequest } from "../state/use-request.ts";
import "./shared-memory.css";

export function NoteFields({ note, change }: { note: MemoryText; change(note: MemoryText): void }) {
  return <div className="shared-note">
    <select className="settings-name" aria-label="Note category" value={note.category}
      onChange={e => change({ ...note, category: MemoryCategory.parse(e.target.value) })}>
      {MemoryCategory.options.map(value => <option key={value}>{value}</option>)}
    </select>
    <input className="shell-field request-input" aria-label="Note title" placeholder="Title" value={note.title} maxLength={160}
      onChange={e => change({ ...note, title: e.target.value })} />
    <textarea className="shell-field request-input" aria-label="Note text" placeholder="Write a note in Markdown" rows={6}
      maxLength={32000} value={note.body} onChange={e => change({ ...note, body: e.target.value })} />
  </div>;
}

export function SharedMemory({ client, sessionId }: { client: TerretClient; sessionId: string }) {
  const [list, setList] = useState<{ entries: MemoryEntry[]; invalid: string[] }>();
  const [draft, setDraft] = useState<MemoryText | MemoryNote>();
  const [confirm, setConfirm] = useState(false);
  const [revision, refresh] = useState(0);
  const { pending, error, act, setError, reset } = useAction();
  useRequest([client, sessionId, revision], () => client.request("memory.list", { sessionId }), setList, setError);
  function close() {
    setDraft(undefined);
    reset();
    refresh(n => n + 1);
  }
  return <section className="shared-memory">
    <h3 className="form-group-title">Shared project memory</h3>
    {draft ? <>
      <NoteFields note={draft} change={setDraft} />
      <div className="sheet-actions">
        {"id" in draft && <Button disabled={pending} onClick={() => setConfirm(true)}>Delete…</Button>}
        <Button disabled={pending} onClick={close}>Cancel</Button>
        <Button variant="filled" disabled={pending || !draft.body.trim() || !draft.title.trim()} onClick={() => void act(async () => {
          await client.request("memory.save", { sessionId, note: draft });
          close();
        })}>Save</Button>
      </div>
      {confirm && "id" in draft && <DestructiveSheet title={`Delete “${draft.title}”?`} action="Delete note"
        onClose={() => setConfirm(false)} onConfirm={() => {
          setConfirm(false);
          void act(async () => {
            await client.request("memory.delete", { sessionId, id: draft.id, version: draft.version });
            close();
          });
        }} />}
    </> : <>
      <p className="sheet-note">Notes are shared across worktrees of this project.</p>
      {list?.entries.map(note => <Button key={note.id} variant="plain" className="instruction-file" disabled={pending}
        onClick={() => void act(async () => setDraft(await client.request("memory.read", { sessionId, id: note.id })))}>
        {note.category} · {note.title}<ChevronRight size={14} />
      </Button>)}
      {list?.invalid.map(name => <p key={name} className="sheet-error">Check the format and file links for {name}.</p>)}
      <Button variant="plain" disabled={pending} onClick={() => setDraft({ title: "", body: "", category: "Project" })}>Add note</Button>
    </>}
    {error && <p className="sheet-error" role="alert">{error}</p>}
  </section>;
}
