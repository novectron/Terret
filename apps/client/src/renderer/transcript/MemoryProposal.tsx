import { useState } from "react";
import type { Item, MemoryNote, MemoryText } from "@terret/protocol";
import { NoteFields } from "../shell/SharedMemory.tsx";
import { useConnection } from "../state/connection.ts";
import { Button } from "../ui/primitives.tsx";
import { useAction } from "../ui/use-action.ts";

export function MemoryProposal({ item, sessionId }: { item: Extract<Item, { kind: "memory_change" }>; sessionId?: string }) {
  const { client, settings } = useConnection();
  const { pending, error, act } = useAction();
  const [edit, setEdit] = useState<MemoryText>();
  const [current, setCurrent] = useState<MemoryNote>();
  const { before, after } = item.change;
  const open = item.state === "pending" || item.state === "applying";
  const enabled = settings?.integrations.enabled && settings.integrations.projectMemory !== "off";
  function review(action: "accept" | "dismiss") {
    if (!sessionId || !client) return;
    void act(async () => {
      const result = await client.request("memory.review", { id: item.id, sessionId, action, edit, reviewedVersion: current?.version });
      setCurrent(result.conflict ?? undefined);
    });
  }
  const note = after ?? before!;
  return <section className="team-suggestion" aria-label="Project memory change">
    <strong>Shared project memory · {open ? !after ? "Delete note?" : before ? "Update note?" : "Save note?" :
      item.state === "dismissed" ? "Dismissed" : after ? "Saved" : "Deleted"}</strong>
    {current && <p role="alert">This note changed. Review the current version before accepting.</p>}
    {(current || (before && after)) && <details open={!!current}>
      <summary>Current note · {(current ?? before)!.title}</summary>
      <p className="shared-note-body">{(current ?? before)!.body}</p>
    </details>}
    {open && edit ? <NoteFields note={edit} change={setEdit} /> : <>
      <p>{note.category} · {note.title}</p>
      <p className="shared-note-body">{note.body}</p>
    </>}
    {open && sessionId && <div className="request-actions">
      <Button variant="filled" disabled={pending || !enabled || !!edit && (!edit.title.trim() || !edit.body.trim())}
        onClick={() => review("accept")}>{item.state === "applying" ? "Retry" : after ? "Accept" : "Confirm deletion"}</Button>
      {after && item.state === "pending" && <Button disabled={pending} onClick={() => setEdit(edit ? undefined : after)}>
        {edit ? "Cancel edit" : "Edit"}</Button>}
      <Button disabled={pending} onClick={() => review("dismiss")}>Dismiss</Button>
    </div>}
    {error && <p className="sheet-error" role="alert">{error}</p>}
  </section>;
}
