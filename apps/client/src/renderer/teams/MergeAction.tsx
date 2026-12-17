import { useAction } from "../ui/use-action.ts";
import type { TeamDecision } from "@terret/protocol";
import { useEffect, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { Button, Sheet, SheetActions } from "../ui/primitives.tsx";
import { mergeConfirmation, mergeFailure, type MergePreview } from "./workspace-view.ts";

type AcceptedTask = NonNullable<TeamDecision["unmergedTasks"]>[number];
type Props = { teamId: string; task: AcceptedTask };

export function MergeList({ teamId, tasks }: { teamId: string; tasks: AcceptedTask[] }) {
  return <ul className="merge-list">{tasks.map(task => <li key={task.id}>
    <span>{task.title}</span><MergeAction key={task.revision} teamId={teamId} task={task} />
  </li>)}</ul>;
}

export function MergeAction({ teamId, task, filled }: Props & { filled?: boolean }) {
  const [open, setOpen] = useState(false);
  return <><Button variant={filled ? "filled" : "gray"} title={"Merge " + task.title} onClick={() => setOpen(true)}>Merge</Button>
    {open && <MergeSheet teamId={teamId} task={task} close={() => setOpen(false)} />}
  </>;
}

function MergeSheet({ teamId, task, close }: Props & { close(): void }) {
  const client = useConnection(s => s.client)!;
  const [preview, setPreview] = useState<MergePreview>();
  const [error, setError] = useState<ReturnType<typeof mergeFailure>>();
  const [attempt, setAttempt] = useState(0);
  const { pending: busy, act: perform } = useAction();
  const { id: taskId, revision } = task;
  useEffect(() => {
    let current = true;
    void client.request("team.previewMerge", { teamId, taskId, revision }).then(
      p => { if (current) setPreview(p); }, e => { if (current) setError(mergeFailure(e)); });
    return () => { current = false; };
  }, [client, teamId, taskId, revision, attempt]);
  const merge = async () => {
    if (!preview || busy) return;
    await perform(async () => {
      await client.request("team.mergeAcceptedRevision", { teamId, taskId, revision, target: preview.target });
      close();
    }, e => { setPreview(undefined);
      setError(mergeFailure(e)); });
  };
  return <Sheet title="Merge accepted work?" confirm busy={busy} onClose={close}>
    {error ? <div role="alert"><p className="sheet-error">{error.message}</p>
      {error.files.length > 0 && <ul className="flag-files selectable">{error.files.map(f => <li key={f}>{f}</li>)}</ul>}</div> :
      <p className="sheet-text merge-description">{preview ? mergeConfirmation(task.title, preview) : "Checking the project checkout…"}</p>}
    <SheetActions>{error ? <Button variant="gray" onClick={() => { setError(undefined); setAttempt(n => n + 1); }}>Check again</Button> :
      <Button variant="filled" disabled={!preview || busy} onClick={() => void merge()}>{busy ? "Merging…" : "Merge"}</Button>}</SheetActions>
  </Sheet>;
}
