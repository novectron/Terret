import type { FileChange, ResultOf } from "@terret/protocol";
import { useState } from "react";
import { useConnection } from "../state/connection.ts";
import { Button } from "../ui/primitives.tsx";
import { useRequest } from "../state/use-request.ts";
import type { DiffLayout } from "../ui/diff-lines.ts";
import { ChangedFileDiff, ChangedFileList } from "./ChangedFiles.tsx";

type Revision = { teamId: string; id: string; refresh: number };
type Display = { layout: DiffLayout; sessionId?: string; fileSessionId?: string };

export function RevisionFiles({ teamId, id, refresh, ...display }: Revision & Display) {
  const client = useConnection(s => s.client);
  const [list, setList] = useState<{ files: ResultOf<"team.revisionDiff">["files"]; revision: number }>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useRequest([client, teamId, id, refresh, retry], () => {
    setError("");
    return client?.request("team.revisionDiff", { teamId, id });
  }, ({ files }) => setList(last => ({ files, revision: (last?.revision ?? 0) + 1 })), setError);
  return <>{error && <p className="sheet-error" role="alert">{error} <Button onClick={() => setRetry(n => n + 1)}>Retry file list</Button></p>}
    {!list && !error && <p className="team-meta">Loading changed files…</p>}
    {list?.files.length === 0 && <p className="panel-empty">This revision matches its baseline.</p>}
    {list && list.files.length > 0 && <ChangedFileList files={list.files} inspect={file =>
      <RevisionPatch key={list.revision} teamId={teamId} id={id} file={file.path} {...display} />} />}
  </>;
}

function RevisionPatch({ teamId, id, file, ...display }: Omit<Revision, "refresh"> & Display & { file: string }) {
  const client = useConnection(s => s.client);
  const [change, setChange] = useState<FileChange>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useRequest([client, teamId, id, file, retry], () => {
    setError("");
    return client?.request("team.revisionDiff", { teamId, id, file });
  }, result => {
    if (result.change) setChange(result.change);
    else setError("The file is no longer in this revision.");
  }, setError);
  return error ? <p className="sheet-error" role="alert">{error} <Button onClick={() => setRetry(n => n + 1)}>Retry diff</Button></p>
    : change ? <ChangedFileDiff {...display} file={change} /> : <p className="changes-binary">Loading diff…</p>;
}
