import { useDisplayPath } from "../ui/path-display.ts";
import "./conversation-browser.css";
import { useRequest } from "../state/use-request.ts";
import { useAction } from "../ui/use-action.ts";
import { emptyView, PullRequestLookup, type BrowserConversation, type ResultOf } from "@terret/protocol";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { confirmFolder, trustFolder } from "../state/folder-trust.ts";
import { queuedRefresh } from "../state/queued-refresh.ts";
import { useUi } from "../state/ui.ts";
import { useWorkspace } from "../state/workspace.ts";
import { Ellipsis } from "lucide-react";
import { Menu, Popover } from "../ui/Popover.tsx";
import { HarnessLogo } from "../ui/HarnessLogo.tsx";
import { Transcript } from "../transcript/Transcript.tsx";
import { PathText, Button, IconButton, Sheet } from "../ui/primitives.tsx";
import { actionFor, browserResults, inBrowserFilter, reasonLabel, type BrowserFilter, type BrowserHits } from "./browser-results.ts";
import { harnessName } from "./SessionBits.tsx";

const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
function useNativeSearch(query: string, enabled: boolean, archived: boolean) {
  const client = useConnection(s => s.state === "open" ? s.client : undefined);
  const [attempt, setAttempt] = useState(0);
  const request = useMemo(() => client && query && enabled ? { client, query, archived } : undefined,
    [client, query, archived, enabled, attempt]);
  const [result, setResult] = useState<{ request: typeof request; hits?: BrowserHits; error?: string }>();
  useRequest([request], () => request?.client.request("nativeSessions.find", { query: request.query, archived: request.archived }),
    rows => setResult({ request, hits: new Map(rows.map(r => [r.harness, new Set(r.ids)])) }),
    error => setResult({ request, error }));
  const current = request && result?.request === request ? result : undefined;
  return { hits: current?.hits, error: current?.error, searching: !!request && !current,
    retry: () => setAttempt(n => n + 1) };
}

export function ConversationBrowser({ projectId, onClose }: { projectId?: string; onClose(): void }) {
  const shownPath = useDisplayPath();
  const metadataId = useId();
  const client = useConnection(s => s.client);
  const project = useWorkspace(s => s.projects.find(p => p.id === projectId));
  const [list, setList] = useState<ResultOf<"nativeSessions.browse">>();
  const projects = useWorkspace(s => s.projects);
  const prHarnesses = useWorkspace(s => s.harnesses).flatMap(h => h.capabilities.presentation?.linkedPrLabel ?? []);
  const linkedLabel = prHarnesses.length ? new Intl.ListFormat("en").format(prHarnesses) + " " : "";
  const [preview, setPreview] = useState<BrowserConversation>();
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [prLookup, setPrLookup] = useState<{ client: typeof client; available: boolean }>();
  const hasPrLookup = prLookup?.client === client && prLookup?.available;
  const [prMode, setPrMode] = useState(false);
  const [pr, setPr] = useState("");
  const [prHits, setPrHits] = useState<BrowserHits>();
  const [searchedPr, setSearchedPr] = useState("");
  const [unreadablePr, setUnreadablePr] = useState(0);
  useRequest([client], () => client ? client.request("nativeSessions.prLookup", {}) : undefined,
    available => setPrLookup({ client, available }), () => {});
  const [filter, setFilter] = useState<BrowserFilter>("regular");
  const [page, setPage] = useState(0);
  const [activeKey, setActiveKey] = useState("");
  const { pending, error, setError, act: perform } = useAction();
  const busy = pending ? activeKey : null;
  const [listError, setListError] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  useEffect(() => {
    if (!client) return;
    const queue = queuedRefresh(async () => {
      const result = await client.request("nativeSessions.browse", { projectId });
      if (queue.active) { setList(result); setListError(""); }
    }, setListError);
    const off = client.on("nativeSessions.changed", queue.refresh);
    const offProjects = client.on("project.updated", queue.refresh);
    if (client.state === "open") void queue.refresh();
    return () => { queue.dispose(); off(); offProjects(); };
  }, [client, projectId]);

  useEffect(() => {
    const timer = setTimeout(() => { setQuery(input.trim()); setPage(0); }, 220);
    return () => clearTimeout(timer);
  }, [input]);

  useEffect(() => { if (!preview) search.current?.focus(); }, [preview, prMode]);

  const archived = filter === "archived";
  const messageQuery = !prMode && filter !== "other" ? query : "";
  const [messages, setMessages] = useState<ResultOf<"session.search">>();
  useEffect(() => { setMessages(undefined); setError(""); }, [messageQuery, projectId, archived]);
  const searchingMessages = !!messageQuery && !!client && !messages;
  useRequest([client, messageQuery, projectId, archived],
    () => messageQuery ? client?.request("session.search", { query: messageQuery, projectId, archived }) : undefined,
    setMessages, message => { setMessages([]); setError(message); });
  const searchNative = list?.rows.some(row => inBrowserFilter(row, filter)) ?? false;
  const { hits, error: searchError, searching, retry } = useNativeSearch(query, !prMode && searchNative, archived);
  const result = useMemo(() => {
    const rows = list?.rows ?? [];
    return browserResults(prMode ? rows.filter(r => prHits?.get(r.harness)?.has(r.nativeId)) : rows,
      prMode ? "" : query, hits, filter, page, messages);
  }, [list, query, hits, filter, page, prMode, prHits, messages]);

  function toggleFilter(next: BrowserFilter) {
    setFilter(filter === next ? "regular" : next);
    setPage(0);
  }

  async function act(key: string, action: () => Promise<void>) {
    await perform(async () => {
      setActiveKey(key);
      await action();
    });
  }
  async function open(row: BrowserConversation) {
    if (!client) return;
    const { harness, nativeId, cwd } = row;
    const current = () => active.current && useConnection.getState().client === client;
    if (row.otherReason === "missingFolder" || row.folderMissing) {
      const target = await window.terret.pickFolder();
      if (!target || !current() || !await trustFolder(client, target, current)) return;
      await client.request("nativeSessions.locate", { harness, nativeId, previousCwd: cwd, cwd: target });
      if (row.action !== "Bring back") return;
    } else if (row.needsTrust && row.otherReason !== "hiddenFolder") {
      if (!await trustFolder(client, cwd, current)) return;
    }
    if (row.action === "Bring back") {
      await client.request("nativeSessions.bringBack", { harness, nativeId });
    } else if (row.otherReason === "hiddenFolder" && row.projectToRevealId) {
      await client.request("nativeSessions.reveal", { projectId: row.projectToRevealId });
    } else if (row.archived) {
      await client.request("nativeSessions.unarchive", { harness, nativeId, cwd });
    } else {
      const session = await client.request("nativeSessions.open", { harness, nativeId, cwd });
      if (!active.current || useConnection.getState().client !== client) return;
      useWorkspace.getState().select(session.id);
      onClose();
    }
  }
  async function findPr() {
    if (!client || busy) return;
    await act("pr", async () => {
      const parsed = PullRequestLookup.safeParse(pr);
      if (!parsed.success) throw new Error(parsed.error.issues[0]?.message);
      const { matches, unreadable } = await client.request("nativeSessions.byPr", { projectId, pr: parsed.data });
      setPrHits(new Map(matches.map(r => [r.harness, new Set(r.ids)])));
      setUnreadablePr(unreadable);
      setSearchedPr(parsed.data);
      setPage(0);
    });
  }
  if (preview) return <Sheet title={preview.title} onClose={onClose} status={<div className="browser-preview-tools">
    <Button onClick={() => setPreview(undefined)} autoFocus>Back to results</Button>
    <span>{harnessName(preview.harness)} · Read-only</span>
  </div>}>
    <ConversationPreview row={preview} />
  </Sheet>;
  return <Sheet title={project ? `Conversations in ${project.name}` : "Conversations"} onClose={onClose}>
    <div className="browser-tools">
      {hasPrLookup && <Button className="browser-filter" aria-pressed={prMode} disabled={!!busy} onClick={() => { setPrMode(!prMode); setPage(0); setError(""); }}>By PR</Button>}
      {prMode ? <form onSubmit={e => { e.preventDefault(); void findPr(); }}>
        <input ref={search} type="search" aria-label="Pull request number or URL" placeholder="PR number or URL" value={pr} disabled={!!busy}
          onChange={e => { setPr(e.target.value); setPrHits(undefined); setSearchedPr(""); setUnreadablePr(0); setError(""); }} />
        <Button type="submit" disabled={!pr.trim() || !!busy}>{busy === "pr" ? "Searching…" : "Find"}</Button>
      </form> : <input ref={search} type="search" aria-label="Search conversations" placeholder={archived ? "Search archived conversations" : "Search conversations"}
        value={input} onChange={e => setInput(e.target.value)} />}
      <Button className="browser-filter" aria-pressed={archived}
        onClick={() => toggleFilter("archived")}>Archived</Button>
      <Button className="browser-filter" aria-pressed={filter === "other"}
        onClick={() => toggleFilter("other")}>Show other conversations</Button>
      {projectId && <Button disabled={!!busy} onClick={() => useUi.getState().setBrowser({})}>All folders</Button>}
    </div>
    {(error || listError) && <p role="alert" className="sheet-error">{error || listError}</p>}
    {searchError && <p className="sheet-error" role="alert">Couldn’t search conversation text. {searchError} <Button onClick={retry}>Retry search</Button></p>}
    {!!list?.unavailable.length && <p role="status" className="sheet-note">Couldn’t read all conversations from {list.unavailable.join(", ")}.</p>}
    {(!list && !listError || searching || searchingMessages) && <p role="status" className="sheet-note">{searching || searchingMessages ? "Searching…" : "Loading conversations…"}</p>}
    {prMode && <div role="status" className="sheet-note">
      {busy === "pr" ? "Searching for linked conversations…" : searchedPr ? <>
        {result.groups.size ? "PR search complete." : unreadablePr ? "No matches in the conversations Terret could read." :
          "No matching conversations for " + searchedPr + " in this view."}
        {unreadablePr > 0 && " Couldn’t read " + unreadablePr + (unreadablePr === 1 ? " conversation." : " conversations.")}
      </> : "Enter a PR number or URL to find linked " + linkedLabel + "conversations."}
    </div>}
    {prMode && unreadablePr > 0 && <Button disabled={!!busy} onClick={() => void findPr()}>Retry search</Button>}
    {list && !prMode && !searching && !searchingMessages && !result.messages.length && !result.groups.size && <p className="sheet-note">{query ? searchError ? "No matches in conversation titles or opening prompts." : "No matching conversations."
      : archived ? "No archived conversations." : "No CLI conversations found."}</p>}
    {(!!result.groups.size || !!result.messages.length) && <div className="import-list" key={result.page}>
      {!!result.messages.length && <section aria-label="Messages">
        <div className="browser-folder"><h3>Messages</h3></div>
        {result.messages.map(m => <div className="import-row" key={m.sessionId}>
          <button type="button" className="browser-result browser-message" disabled={!!busy || !client} onClick={() => {
            useWorkspace.getState().select(m.sessionId, undefined, { sessionId: m.sessionId, itemId: m.itemId, query: messageQuery });
            onClose();
          }}>
            <HarnessLogo harness={m.harness} />
            <span className="import-text">
              <span className="import-title">{m.title}</span>
              <span className="import-meta">{m.preview}</span>
            </span>
          </button>
        </div>)}
      </section>}
      {[...result.groups].map(([cwd, rows]) => {
        const path = shownPath(cwd);
        return <section key={cwd} aria-label={path}>
          <div className="browser-folder"><div className="import-text">
            <h3>{cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? cwd}</h3>
            <div className="browser-path">{path && <PathText path={path} />}</div>
          </div></div>
          {rows.map(r => {
            const key = JSON.stringify([r.harness, r.nativeId]);
            const description = metadataId + encodeURIComponent(key);
            const action = actionFor(r);
            const pin = !r.archived && !r.otherReason && r.action !== "Bring back" &&
              !projects.some(p => p.path === cwd && p.pinned && !p.hidden);
            return <div className="import-row" key={key}>
              <button type="button" className="browser-result" aria-label={`Read ${r.title}`} aria-describedby={description} disabled={!!busy || !client}
                onClick={() => setPreview(r)}>
                <HarnessLogo harness={r.harness} />
                <span className="import-text">
                  <span className="import-title" title={r.title}>{r.title}</span>
                  <span className="import-meta" id={description}>{harnessName(r.harness)} · {date.format(r.updatedAt)}
                    {r.branch && r.branch !== "HEAD" && ` · ${r.branch}`}
                    {r.otherReason && ` · ${reasonLabel[r.otherReason]}`}
                    {r.folderMissing && " · Folder missing"}{busy === key && " · Working…"}</span>
                </span>
              </button>
              {(action || pin) && <Popover align="end" trigger={({ open, toggle }) =>
                <IconButton icon={Ellipsis} label={`Actions for ${r.title}`} aria-haspopup="menu" aria-expanded={open}
                  disabled={!!busy || !client} onClick={toggle} />}>
                {close => <Menu role="menu" items={[...(action ? [{ id: "open", label: action }] : []),
                  ...(pin ? [{ id: "pin", label: "Pin folder to top" }] : [])]} onSelect={id => {
                  close();
                  void act(key, async () => {
                    if (id === "pin") {
                      if (client && await confirmFolder(client, cwd) && active.current)
                        await client.request("project.add", { path: cwd, pin: true });
                    }
                    else await open(r);
                  });
                }} />}
              </Popover>}
            </div>;
          })}
        </section>;
      })}
    </div>}
    {result.pages > 1 && <div className="browser-pages">
      <Button disabled={!result.page} onClick={() => setPage(result.page - 1)}>Previous</Button>
      <span>Page {result.page + 1} of {result.pages}</span>
      <Button disabled={result.page + 1 >= result.pages} onClick={() => setPage(result.page + 1)}>Next</Button>
    </div>}
  </Sheet>;
}

function ConversationPreview({ row }: { row: BrowserConversation }) {
  const client = useConnection(s => s.client);
  const [history, setHistory] = useState<ResultOf<"nativeSessions.preview">>();
  const [error, setError] = useState("");
  useRequest([client, row], () => client ? client.request("nativeSessions.preview", { harness: row.harness, cwd: row.cwd, nativeId: row.nativeId }) : undefined,
    setHistory, setError);
  if (error) return <p role="alert" className="sheet-error">{error}</p>;
  if (!history?.items.length) return <p role="status" className="sheet-note">{history ? "No messages yet." : "Loading conversation…"}</p>;
  return <div className="browser-preview content">
    <Transcript transcriptId={JSON.stringify([row.harness, row.nativeId])} harness={row.harness} cwd={row.cwd}
      view={{ ...emptyView({ model: null, effort: null, mode: "default", planMode: false }), ...history }} unavailable />
  </div>;
}
