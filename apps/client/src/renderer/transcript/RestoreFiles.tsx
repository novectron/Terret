import { useAction } from "../ui/use-action.ts";
import { useRequest } from "../state/use-request.ts";
import type { TerretClient } from "@terret/client-sdk";
import type { RewindResult } from "@terret/protocol";
import { useState } from "react";
import { RewindResultSheet } from "../shell/RewindSheet.tsx";
import { WAIT_FOR_TURN } from "../shell/rewind.ts";
import { useConnection } from "../state/connection.ts";
import { Button, Sheet, SheetActions } from "../ui/primitives.tsx";

type RestoreTarget = { sessionId: string; turnId: string; turnRunning: boolean };

export function RestoreFilesAction({ sessionId, turnId, turnRunning }: RestoreTarget) {
  const [open, setOpen] = useState(false);
  return <>
    <Button disabled={turnRunning} onClick={() => setOpen(true)}>Restore files…</Button>
    {open && <RestoreFiles sessionId={sessionId} turnId={turnId} turnRunning={turnRunning} onClose={() => setOpen(false)} />}
  </>;
}

export async function restoreSelectedFiles(client: TerretClient, sessionId: string, turnId: string, paths: string[]): Promise<RewindResult> {
  const { filesChanged } = await client.request("session.restoreFromCheckpoint", { sessionId, turnId, paths });
  return { ok: true, conversation: false, files: { source: "checkpoint", canRewind: true, filesChanged } };
}

/** Confirm the full path list, including both ends of renames and files beyond the card's cap. */
function RestoreFiles({ sessionId, turnId, turnRunning, onClose }: RestoreTarget & { onClose(): void }) {
  const client = useConnection(s => s.client);
  const [files, setFiles] = useState<string[] | null>(null);
  const [selected, setSelected] = useState(new Set<string>());
  const [result, setResult] = useState<RewindResult | null>(null);
  const { pending: busy, error, setError, act: perform } = useAction();
  useRequest([client, sessionId, turnId], () => client?.request("session.checkpointPaths", { sessionId, turnId }),
    paths => { setFiles(paths); setSelected(new Set(paths)); }, setError);

  async function restore() {
    if (!client || busy || turnRunning || !selected.size) return;
    await perform(async () => {
      setResult(await restoreSelectedFiles(client, sessionId, turnId, [...selected]));
    });
  }

  if (result) return <RewindResultSheet result={result} onClose={onClose} />;

  return (
    <Sheet title="Restore files from before this turn?" confirm busy={busy} onClose={onClose}>
      <p className="sheet-text">Restoring replaces current edits to the selected files. Files added during the turn will be removed.</p>
      {!files && !error && <p role="status">Loading changed files…</p>}
      {files?.map(path => (
        <label key={path} className="restore-path">
          <input type="checkbox" checked={selected.has(path)} disabled={busy} onChange={e => {
            const next = new Set(selected);
            if (e.target.checked) next.add(path);
            else next.delete(path);
            setSelected(next);
          }} />
          {path}
        </label>
      ))}
      {error && <p className="sheet-text sheet-error" role="alert">{error}</p>}
      {turnRunning && !busy && <p className="sheet-text sheet-note" role="status">{WAIT_FOR_TURN}</p>}
      <SheetActions>
        <Button variant="destructive" disabled={busy || turnRunning || !selected.size || !client} onClick={() => void restore()}>
          {busy ? "Restoring…" : "Restore selected files"}
        </Button>
      </SheetActions>
    </Sheet>
  );
}
