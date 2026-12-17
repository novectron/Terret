import { useAction } from "../ui/use-action.ts";
import { useRequest } from "../state/use-request.ts";
import { useState } from "react";
import type { ResultOf, SessionSummary } from "@terret/protocol";
import { useConnection } from "../state/connection.ts";
import { Button, FormRow, Sheet, SheetActions } from "../ui/primitives.tsx";
import { PrivatePath } from "../ui/Disclosure.tsx";
import { useDisplayPath } from "../ui/path-display.ts";
import { DeliveryProblem } from "./DeliveryProblem.tsx";
import { HandoffBackupActions } from "./HandoffBackupActions.tsx";

export function HandoffSheet({ session, close }: { session: SessionSummary; close(): void }) {
  const displayPath = useDisplayPath(true);
  const client = useConnection(s => s.client);
  const [preview, setPreview] = useState<ResultOf<"session.handoffPreview">>();
  const [result, setResult] = useState<ResultOf<"session.handoff">>();
  const [branch, setBranch] = useState("terret/" + session.id.slice(0, 8));
  const [clean, setClean] = useState(false);
  const [setup, setSetup] = useState("");
  const { pending: busy, act: perform } = useAction();
  const [error, setError] = useState<unknown>();
  const [refresh, setRefresh] = useState(0);
  useRequest([client, session.id, refresh], () => {
    setPreview(undefined);
    return client?.request("session.handoffPreview", { sessionId: session.id });
  }, setPreview, (_message, error) => setError(error));

  async function move() {
    if (!client || !preview || busy) return;
    await perform(async () => {
      setResult(await client.request("session.handoff", {
        sessionId: session.id, branch, clean: clean && !preview.cleanupBlock, setup, fingerprint: preview.fingerprint,
      }));
    }, err => { setError(err); setPreview(undefined); });
  }
  return <Sheet title="Move to a worktree" confirm={!result} busy={busy} onClose={close}>
    {result ? <>
      <div role="status"><p>Conversation moved to <strong>{branch}</strong>.</p><PrivatePath path={result.cwd} />
        {result.warning && <p>{displayPath(result.warning)}</p>}</div>
      {result.backup && <FormRow label="Original files backup" stacked>
        <PrivatePath path={result.backup.path} />
        <HandoffBackupActions sessionId={session.id} backup={result.backup} discarded={() => setResult({ ...result, backup: undefined })} />
      </FormRow>}
      {!!error && <DeliveryProblem error={error} />}
    </> : <>
      {preview ? <>
        <FormRow label="Source checkout" help={preview.sourceBranch ?? undefined} stacked><PrivatePath path={preview.root} /></FormRow>
        <FormRow label="Changes to transfer" help="Staged changes keep their staging." stacked>
          {preview.count} {preview.count === 1 ? "path" : "paths"}
          {!!preview.changed.length && <pre className="diff-body selectable">{preview.changed.map(displayPath).join("\n")}</pre>}
          {preview.count > preview.changed.length && <p>Showing {preview.changed.length} of {preview.count} changed paths.</p>}
        </FormRow>
        {preview.ignoredCount > 0 && <details><summary>{preview.ignoredCount} ignored setup {preview.ignoredCount === 1 ? "file" : "files"} to copy</summary>
          <pre className="diff-body selectable">{preview.ignored.map(displayPath).join("\n")}</pre>
          {preview.ignoredCount > preview.ignored.length && <p>Showing {preview.ignored.length} of {preview.ignoredCount} ignored paths.</p>}
        </details>}
        <FormRow label="New branch" help={"Starts at " + preview.head.slice(0, 8)}><input className="request-input" value={branch}
          disabled={busy} onChange={e => setBranch(e.target.value)} /></FormRow>
        <FormRow label="Setup command" help="Optional. Runs in the new folder before the conversation moves." stacked>
          <input className="request-input" value={setup} disabled={busy} onChange={e => setSetup(e.target.value)} /></FormRow>
        {preview.count > 0 && (!preview.cleanupBlock ? <label><input type="checkbox" checked={clean} disabled={busy} onChange={e => setClean(e.target.checked)} />
          Remove the transferred changes from the original checkout after verification. Ignored files stay in both folders.</label> :
          <p className="sheet-note">{preview.cleanupBlock === "different-volume"
            ? "Changes stay in the original checkout because it is on a different volume from the backup."
            : "Changes stay in the original checkout because another conversation uses it."}</p>)}
      </> : !error && <p role="status">Checking the checkout…</p>}
      {!!error && <><DeliveryProblem error={error} /><Button onClick={() => { setError(undefined); setRefresh(n => n + 1); }}>Refresh preview</Button></>}
      <SheetActions><Button variant="filled" disabled={!client || !preview || !branch.trim() || busy} onClick={() => void move()}>
        {busy ? "Preparing worktree…" : "Move conversation"}</Button></SheetActions>
    </>}
  </Sheet>;
}
