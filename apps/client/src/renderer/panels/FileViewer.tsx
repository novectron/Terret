import { ChevronLeft, ChevronRight } from "lucide-react";
import { PrivatePath } from "../ui/Disclosure.tsx";
import { useDisplayPath } from "../ui/path-display.ts";
import { errorText } from "../../shared/error-text.ts";
import { useRequest } from "../state/use-request.ts";
import type { ParamsOf, ResultOf } from "@terret/protocol";
import { useEffect, useRef, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { useUi } from "../state/ui.ts";
import { TokenLine } from "../ui/CodeBlock.tsx";
import { highlight, languageId, type Highlighted } from "../ui/highlight.ts";
import { Button, IconButton } from "../ui/primitives.tsx";

export function FileViewer({ sessionId }: { sessionId?: string }) {
  const file = useUi(s => s.file);
  if (!file || file.sessionId !== sessionId) return <p className="panel-empty">Open a file from the conversation or Changes.</p>;
  return <FilePage key={JSON.stringify(file)} {...file} go={line => useUi.getState().showFile(file.sessionId, file.path, line, file.childId)} />;
}

export function FilePage({ go, ...file }: ParamsOf<"files.read"> & { line: number; go(line: number): void }) {
  const { path, line } = file;
  const client = useConnection(s => s.client);
  const [page, setPage] = useState<ResultOf<"files.read">>();
  const [tokens, setTokens] = useState<Highlighted>();
  const [error, setError] = useState("");
  const displayPath = useDisplayPath(true);
  const heading = useRef<HTMLHeadingElement>(null);
  const current = useRef<HTMLDivElement>(null);
  useRequest([client, JSON.stringify(file)], () => client?.request("files.read", file),
    async (result, signal) => {
      setPage(result);
      const lang = languageId(result.path.split(".").at(-1) ?? "");
      if (lang && result.lines.length) {
        const value = await highlight(lang, result.lines.join("\n"));
        if (!signal.aborted) setTokens(value);
      }
    }, setError);
  useEffect(() => { heading.current?.focus(); }, []);
  useEffect(() => {
    if (page && document.activeElement === heading.current) current.current?.focus();
  }, [page]);
  const selected = page?.total ? Math.min(line, page.total) : line;
  return <section className="file-viewer">
    <header><h3 ref={heading} tabIndex={-1} className="changes-path selectable"><PrivatePath path={page?.path ?? path} /></h3>
      {page && <Button variant="gray" onClick={async () => {
        try { setError(""); await client!.request("files.openInEditor", { ...file, line: selected }); }
        catch (e) { setError(errorText(e)); }
      }}>Open in editor</Button>}</header>
    {error && <p role="alert" className="sheet-error">{error}</p>}
    {!page && !error && <p className="panel-empty">Loading file…</p>}
    {page?.notice && <p role="status" className="team-meta">{page.notice}</p>}
    {page && page.total > 0 && <>
      <div className="file-pages">
        <span>Lines {page.first}–{page.first + page.lines.length - 1} of {page.total}</span>
        {page.first > 1 && <IconButton icon={ChevronLeft} label="Previous lines" onClick={() => go(page.first - 1)} />}
        {page.first + page.lines.length <= page.total && <IconButton icon={ChevronRight} label="Next lines" onClick={() => go(page.first + page.lines.length)} />}
      </div>
      <div className="file-source selectable">{page.lines.map((value, i) => {
        const number = page.first + i;
        return <div key={number} ref={number === selected ? current : undefined} tabIndex={number === selected ? -1 : undefined}
          role="group" aria-label={`${displayPath(page.path)}, line ${number}`} data-current={number === selected || undefined}>
          <span className="file-number">{number}</span><code>{tokens?.lines[i] ? <TokenLine tokens={tokens.lines[i]} /> : value}</code>
        </div>;
      })}</div>
    </>}
  </section>;
}
