import { Button, IconButton } from "../ui/primitives.tsx";
import { ChevronDown, ChevronRight, File, Folder, RefreshCw } from "lucide-react";
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import type { ParamsOf, ResultOf } from "@terret/protocol";
import { useConnection } from "../state/connection.ts";
import { useWorkspace } from "../state/workspace.ts";
import { draftStore } from "../state/composer-drafts.ts";
import { useUi } from "../state/ui.ts";
import { useRequest } from "../state/use-request.ts";
import { FilePage } from "./FileViewer.tsx";

type Root = ParamsOf<"files.list">["root"];
type Position = { expanded: Set<string>; query: string; scroll: number; selected?: string };
const positions = new Map<string, Position>();

export function FileBrowser() {
  const session = useWorkspace(s => s.selectedSessionId ? s.sessions[s.selectedSessionId] : undefined);
  const projectId = draftStore(s => s.launch.projectId);
  const project = useWorkspace(s => s.projects.find(p => p.id === projectId && !p.discovered));
  const cwd = session?.cwd ?? project?.path;
  if (!cwd || (!session && !project)) return <p className="panel-empty">Choose a project or open a session to browse files.</p>;
  return <Browser key={JSON.stringify([cwd, session?.id])} cwd={cwd} root={session ? { sessionId: session.id } : { projectId: project!.id }} />;
}

function Browser({ root, cwd }: { root: Root; cwd: string }) {
  const [position] = useState<Position>(() => positions.get(cwd) ?? { expanded: new Set(), query: "", scroll: 0 });
  useLayoutEffect(() => { positions.set(cwd, position); }, [cwd, position]);
  const external = useUi(s => "sessionId" in root && s.file?.sessionId === root.sessionId ? s.file : null);
  const [page, setPage] = useState<ParamsOf<"files.read">>();
  const file = external ?? page;
  if (file) return <>
    <Button onClick={() => { if (external) useUi.setState({ file: null }); setPage(undefined); }}>Back to files</Button>
    <FilePage key={JSON.stringify(file)} {...file} line={file.line ?? 1} go={line => {
      if (external) useUi.getState().showFile(external.sessionId, external.path, line, external.childId);
      else setPage({ ...file, line });
    }} />
  </>;
  return <Tree root={root} position={position} open={path => {
    position.selected = path;
    setPage({ ...root, path, line: 1 });
  }} />;
}

function Tree({ root, position, open }: { root: Root; position: Position; open(path: string): void }) {
  const [query, filter] = useState(position.query);
  const [revision, refresh] = useState(0);
  const [fresh, setFresh] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const restoring = useRef(true);
  function restore() {
    const el = list.current;
    if (!el || !restoring.current) return;
    el.scrollTop = position.scroll;
    if (position.selected) {
      const item = Array.from(el.querySelectorAll("button")).find(b => b.dataset.path === position.selected);
      if (!item) return;
      item.focus({ preventScroll: true });
    }
    restoring.current = false;
  }
  function navigate(e: KeyboardEvent<HTMLDivElement>) {
    if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const items = Array.from(e.currentTarget.querySelectorAll("button"));
    const index = items.indexOf(e.target as HTMLButtonElement);
    const current = items[index];
    if (!current) return;
    const expanded = current.getAttribute("aria-expanded");
    if (e.key === "ArrowRight" && expanded === "false" || e.key === "ArrowLeft" && expanded === "true") current.click();
    else if (e.key === "ArrowLeft") items.find(b => b.dataset.path === current.dataset.parent)?.focus();
    else if (e.key !== "ArrowRight" || expanded === "true" && items[index + 1]?.dataset.parent === current.dataset.path)
      items[e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : index + (e.key === "ArrowUp" ? -1 : 1)]?.focus();
  }
  return <section className="file-tree">
    <div className="changes-toolbar">
      <input className="request-input" aria-label="Filter files" type="search" placeholder="Filter files" value={query}
        onChange={e => { restoring.current = false; setFresh(false); position.query = e.target.value; filter(position.query); position.scroll = 0; }} />
      <IconButton icon={RefreshCw} label="Refresh files" onClick={() => { setFresh(true); refresh(r => r + 1); }} />
    </div>
    <div ref={list} onKeyDown={navigate} className="file-list" onScroll={e => {
      if (!restoring.current) position.scroll = e.currentTarget.scrollTop;
    }} onPointerDown={() => { restoring.current = false; }}>
      <Directory key={JSON.stringify([root, query, revision])} root={root} query={query.trim()} path="" depth={0}
        force={fresh} position={position} open={open} restore={restore} />
    </div>
  </section>;
}

type DirectoryProps = { root: Root; query: string; path: string; depth: number; force: boolean;
  position: Position; open(path: string): void; restore(): void };

function Directory(props: DirectoryProps) {
  const { root, path, depth, position, query, force, restore } = props;
  const client = useConnection(s => s.client);
  const [result, setResult] = useState<ResultOf<"files.list">>();
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState(() => new Set(position.expanded));
  useRequest([client], () => client?.request("files.list", { root, query, directory: path, refresh: force }),
    data => { setError(""); setResult(data); }, setError, { delay: query ? 150 : 0 });
  useLayoutEffect(() => { if (result) restore(); }, [result, restore]);
  if (error) return <p role="alert" className="sheet-error">{error}</p>;
  if (!result) return <p className="deferred-status">Loading…</p>;
  return <>
    {result.entries.map(entry => {
      const active = expanded.has(entry.path);
      const Icon = entry.directory ? Folder : File;
      const Toggle = active ? ChevronDown : ChevronRight;
      return <div key={entry.path}>
        <button type="button" data-path={entry.path} data-parent={path} title={entry.path}
          style={{ paddingLeft: 4 + depth * 14 }} aria-expanded={entry.directory ? active : undefined}
          onFocus={() => { position.selected = entry.path; }}
          onClick={() => {
            if (!entry.directory) return props.open(entry.path);
            if (active) position.expanded.delete(entry.path);
            else position.expanded.add(entry.path);
            setExpanded(new Set(position.expanded));
          }}>
          {entry.directory ? <Toggle size={12} /> : <i />}<Icon size={14} /><span>{query ? entry.path : entry.path.split("/").at(-1)}</span>
        </button>
        {entry.directory && active && <Directory {...props} force={false} depth={depth + 1} path={entry.path} />}
      </div>;
    })}
    {!result.entries.length && <p className="panel-empty">{query ? "No matching files." : "No files to show."}</p>}
    {result.truncated && <p className="team-meta">File listing limited. Filter to narrow the results.</p>}
  </>;
}
