import { useDisplayPath } from "../ui/path-display.ts";
import type { FileChange } from "@terret/protocol";
import { FileText } from "lucide-react";
import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { addReviewComment } from "../state/composer-drafts.ts";
import { useUi } from "../state/ui.ts";
import { Button, IconButton } from "../ui/primitives.tsx";
import { DiffView } from "../ui/DiffView.tsx";
import { parseDiffLines, type DiffLayout } from "../ui/diff-lines.ts";
import { relativePath } from "../transcript/labels.ts";

type FileEntry = Pick<FileChange, "kind" | "path" | "movePath"> & { diff?: string };
type Display = { layout: DiffLayout; sessionId?: string; fileSessionId?: string };
const FILE_PAGE = 10;
const fileLabel = (file: FileEntry, display: (path: string) => string) =>
  display(file.path) + (file.movePath ? " \u2192 " + display(file.movePath) : "");

export function ChangedFiles({ files, cwd, layout, sessionId, fileSessionId = sessionId, selection }: Display & {
  files: FileChange[]; cwd: string; selection?: (file: FileChange) => ReactNode;
}) {
  const entries = useMemo(() => files.map(file => ({
    ...file, path: relativePath(file.path, cwd), movePath: file.movePath && relativePath(file.movePath, cwd),
    original: file,
  })), [files, cwd]);
  return <ChangedFileList files={entries} selection={selection && (entry => selection(entry.original))}
    inspect={file => <ChangedFileDiff file={file} layout={layout} sessionId={sessionId} fileSessionId={fileSessionId} />} />;
}

/** Counts only the files on screen, because a long diff takes time to parse. */
function FileStats({ diff }: { diff: string }) {
  const { added, removed } = useMemo(() => parseDiffLines(diff), [diff]);
  return <DiffStats added={added} removed={removed} />;
}

export function DiffStats({ added, removed }: { added: number; removed: number }) {
  return <span className="tool-stats"><span className="add">+{added}</span> <span className="del">−{removed}</span></span>;
}

export function ChangedFileList<T extends FileEntry>({ files, selection, inspect }: {
  files: T[]; selection?: (file: T) => ReactNode; inspect(file: T): ReactNode;
}) {
  const display = useDisplayPath(true);
  const [limit, setLimit] = useState(FILE_PAGE);
  const [path, setPath] = useState<string>();
  const inspector = useId();
  const current = files.find(file => file.path === path);
  const list = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const origin = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (current) {
      if (back.current?.getClientRects().length) back.current.focus();
    } else if (origin.current) {
      if (path !== undefined) setPath(undefined);
      const row = origin.current.isConnected ? origin.current : list.current?.querySelector<HTMLButtonElement>(".changes-file-head");
      row?.focus();
      origin.current = null;
    }
  }, [current?.path, path]);
  return <div className="changes-files"><div className="changes-file-route" data-detail={!!current}>
    <div className="changes-list" ref={list} role="group" aria-label="Changed files">
      {files.slice(0, limit).map(file => <div className="change-heading" key={file.path}>
        {selection?.(file)}
        <button type="button" className="changes-file-head" aria-controls={inspector} aria-pressed={file === current}
          onClick={event => { origin.current = event.currentTarget; setPath(file.path); }}>
          <FileText size={15} strokeWidth={1.75} aria-hidden="true" />
          <FileName path={display(file.movePath ?? file.path)} title={fileLabel(file, display)} />
          {(file.movePath || file.kind !== "update") && <span className="changes-badge" data-kind={file.kind}>
            {file.movePath ? "Renamed" : file.kind === "add" ? "Added" : "Deleted"}
          </span>}
          {file.diff !== undefined && <FileStats diff={file.diff} />}
        </button>
      </div>)}
      {files.length > limit && <Button onClick={() => setLimit(n => n + FILE_PAGE)}>Show more files ({files.length - limit} left)</Button>}
    </div>
    <section className="changes-inspector" id={inspector} aria-label={current ? "Changes to " + fileLabel(current, display) : "File diff"}>
      {current && <>
        <Button ref={back} className="changes-back" onClick={() => setPath(undefined)}>Back to changed files</Button>
        <div key={current.path}>{inspect(current)}</div>
      </>}
    </section>
  </div></div>;
}

function FileName({ path, title }: { path: string; title: string }) {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return <span className="file-name" title={title}><span>{path.slice(cut + 1)}</span>{cut > 0 && <small>{path.slice(0, cut)}</small>}</span>;
}

export function ChangedFileDiff({ file, layout, sessionId, fileSessionId }: Display & { file: FileChange }) {
  const display = useDisplayPath(true);
  const { lines, added, removed } = useMemo(() => parseDiffLines(file.diff), [file.diff]);
  const path = file.movePath ?? file.path;
  function open(line?: number) {
    if (fileSessionId) useUi.getState().showFile(fileSessionId, path, line);
  }
  return <>
    <div className="change-heading">
      <strong className="changes-path" title={fileLabel(file, display)}>{fileLabel(file, display)}</strong>
      <DiffStats added={added} removed={removed} />
      {fileSessionId && <IconButton icon={FileText} size={14} label={"Open " + display(path)} onClick={() => open()} />}
    </div>
    <DiffView key={JSON.stringify([layout, file.movePath])} change={file} lines={lines} layout={layout}
      onOpenLine={fileSessionId ? open : undefined}
      onComment={sessionId ? comment => addReviewComment(sessionId, comment) : undefined} />
  </>;
}
