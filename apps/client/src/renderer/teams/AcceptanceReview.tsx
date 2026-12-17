import type { ParamsOf, ResultOf, WorkApproval } from "@terret/protocol";
import { useState } from "react";
import { ChangedFileDiff, ChangedFileList } from "../panels/ChangedFiles.tsx";
import { useRequest } from "../state/use-request.ts";
import { useConnection } from "../state/connection.ts";
import { Button, Sheet, SheetActions } from "../ui/primitives.tsx";
import { useAction } from "../ui/use-action.ts";

type Candidate = Extract<WorkApproval, { kind: "changed_since_review" }>;

export function AcceptanceReview({ teamId, work }: { teamId: string; work: Candidate }) {
  const client = useConnection(s => s.client)!;
  const act = useAction();
  const [files, setFiles] = useState<ResultOf<"team.revisionDiff">["files"]>();
  const params = { teamId, id: work.submissionId, acceptance: { taskId: work.taskId, tree: work.tree } };
  return <>
    <Button variant="gray" disabled={act.pending} onClick={() => void act.act(async () => {
      setFiles((await client.request("team.revisionDiff", params)).files);
    })}>Review changes</Button>
    {!files && act.error && <p role="alert" className="sheet-error">{act.error}</p>}
    {files && <Sheet title="Changes since review" confirm busy={act.pending} onClose={() => { act.reset(); setFiles(undefined); }}>
      <ChangedFileList files={files} inspect={file => <AcceptancePatch params={{ ...params, file: file.path }} />} />
      {act.error && <p role="alert" className="sheet-error">{act.error}</p>}
      <SheetActions><Button variant="filled" disabled={act.pending} onClick={() => void act.act(async () => {
        await client.request("team.workAction", { teamId, action: { type: "acceptAnyway", id: work.taskId, submissionId: work.submissionId, tree: work.tree } });
        setFiles(undefined);
      })}>Accept anyway</Button></SheetActions>
    </Sheet>}
  </>;
}

function AcceptancePatch({ params }: { params: ParamsOf<"team.revisionDiff"> }) {
  const client = useConnection(s => s.client)!;
  const [change, setChange] = useState<ResultOf<"team.revisionDiff">["change"]>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useRequest([client, params.teamId, params.id, params.acceptance?.tree, params.file, retry],
    () => client.request("team.revisionDiff", params), result => setChange(result.change), setError);
  return error ? <p role="alert" className="sheet-error">{error} <Button onClick={() => { setError(""); setRetry(n => n + 1); }}>Retry diff</Button></p> :
    change ? <ChangedFileDiff file={change} layout="unified" /> : <p className="team-meta">Loading diff…</p>;
}
