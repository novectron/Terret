import { useDisplayPath } from "../ui/path-display.ts";
import { useMemo } from "react";
import type { FileChange } from "@terret/protocol";
import { parseDiffLines, type DiffLine } from "../ui/diff-lines.ts";
import { DiffView } from "../ui/DiffView.tsx";
import { useTranscriptActions } from "./actions.ts";

export function TranscriptDiff({ change, parsed, proposed = false }: { change: FileChange; proposed?: boolean; parsed?: DiffLine[] }) {
  const { openFile } = useTranscriptActions();
  const displayPath = useDisplayPath(true);
  const path = change.movePath ?? change.path;
  const kind = proposed ? { add: "Add", delete: "Delete", update: "Edit" } : { add: "Added", delete: "Deleted", update: "Edited" };
  const label = change.movePath ? displayPath(change.path) + " \u2192 " + displayPath(change.movePath) : displayPath(path);
  const lines = useMemo(() => parsed ?? parseDiffLines(change.diff).lines, [parsed, change.diff]);
  return <div className="changes-file transcript-diff">
    <div className="change-heading">
      <span className="changes-badge" data-kind={change.kind}>{kind[change.kind]}</span>
      {openFile ? <button type="button" className="link-button diff-path" onClick={() => openFile(path)}>{label}</button> :
        <span className="diff-path selectable">{label}</span>}
    </div>
    {change.diff && <DiffView change={change} lines={lines} layout="unified" />}
  </div>;
}
