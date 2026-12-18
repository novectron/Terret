import { useAction } from "../ui/use-action.ts";
import { IconButton } from "../ui/primitives.tsx";
import { useRequest } from "../state/use-request.ts";
import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { binding, type ResultOf } from "@terret/protocol";
import { useWorkspace } from "../state/workspace.ts";
import { useConnection } from "../state/connection.ts";
import { useShortcutOverrides, useWindowShortcuts } from "../state/shortcuts.ts";
import { highlightMatch } from "./highlight-match.ts";
import { loadPage, useSessionView } from "../state/session-view.ts";

type Match = ResultOf<"session.find">[number];

export function ConversationNavigation({ sessionId, onJump }: { sessionId: string; onJump(id: string, match: ((row: HTMLElement) => Range | null | false) | undefined, missing: () => void): void }) {
  const overrides = useShortcutOverrides();
  const client = useConnection(s => s.client);
  const snapshotSeq = useSessionView(s => s.sessionId === sessionId ? s.snapshotSeq : -1);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<Match[]>([]);
  const [prompts, setPrompts] = useState<Match[]>([]);
  const [index, select] = useState(-1);
  const { pending: busy, cancel, error, setError, act: perform } = useAction();
  const [revision, refresh] = useState(0);
  const [promptRevision, refreshPrompts] = useState(0);
  const search = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const jump = useRef(onJump);
  jump.current = onJump;
  const request = useRef(0);

  useEffect(() => {
    request.current++;
    cancel();
    return () => { request.current++; };
  }, [snapshotSeq]);
  useEffect(() => {
    if (!client) return;
    const off = client.on("session.event", e => {
      if (e.sessionId !== sessionId) return;
      if ("item" in e.event && e.event.item.kind === "user_message") refreshPrompts(n => n + 1);
      if (open && (e.event.type === "item.completed" || e.event.type === "turn.completed")) refresh(n => n + 1);
    });
    const older = client.on("session.olderChanged", e => {
      if (e.sessionId === sessionId) { refreshPrompts(n => n + 1); refresh(n => n + 1); }
    });
    return () => { off(); older(); };
  }, [client, sessionId, open]);
  // The rail loads in the background and retries when the snapshot sequence changes.
  useRequest([client, sessionId, snapshotSeq, promptRevision],
    () => snapshotSeq >= 0 ? client?.request("session.find", { sessionId, snapshotSeq, query: "" }) : undefined, setPrompts);
  // A new query starts over; new output only refreshes the list and keeps the selected match.
  useEffect(() => { setMatches([]); select(-1); }, [query, open, snapshotSeq]);
  const target = useWorkspace(s => s.messageTarget?.sessionId === sessionId ? s.messageTarget : undefined);
  const pendingTarget = useRef(target);
  // A source link already identifies its message, even when the excerpt contains Markdown.
  useRequest([client, sessionId, snapshotSeq, target], () => target && !target.query && snapshotSeq >= 0
    ? client?.request("session.find", { sessionId, snapshotSeq, query: "", itemId: target.itemId }) : undefined, ([hit]) => {
    pendingTarget.current = undefined;
    useWorkspace.setState({ messageTarget: undefined });
    if (hit) void land(hit, false);
    else setError("This message is no longer available.");
  }, setError);
  useEffect(() => {
    if (!target?.query) return;
    pendingTarget.current = target;
    useWorkspace.setState({ messageTarget: undefined });
    setOpen(true);
    setQuery(target.query);
    refresh(n => n + 1);
  }, [target]);
  const selectedId = useRef<string>(undefined);
  selectedId.current = matches[index]?.id;
  useRequest([client, sessionId, snapshotSeq, query, open, revision],
    () => open && snapshotSeq >= 0 && query.trim() ? client?.request("session.find", { sessionId, snapshotSeq, query }) : undefined,
    result => {
      setMatches(result);
      const pending = pendingTarget.current;
      pendingTarget.current = undefined;
      if (pending && query === pending.query) {
        const i = result.findIndex(match => match.id === pending.itemId);
        if (i < 0) return setError("The message has changed. Search again.");
        select(i);
        void land(result[i]!, true);
        return;
      }
      const kept = selectedId.current;
      if (kept !== undefined) select(result.findIndex(match => match.id === kept));
    }, setError, { delay: 100 });
  useWindowShortcuts({ find: () => { setOpen(true); search.current?.select(); } });
  useEffect(() => { if (open) search.current?.focus(); }, [open]);

  useEffect(() => () => { CSS.highlights.delete("conversation-find"); }, [open, query, snapshotSeq]);

  async function land(match: Match, keepSearch: boolean) {
    await perform(async () => {
      const generation = ++request.current;
      let state = useSessionView.getState();
      while (state.start > match.position) {
        const before = state.start;
        await loadPage(sessionId, { kind: "older", before });
        state = useSessionView.getState();
        if (state.sessionId !== sessionId || state.snapshotSeq !== snapshotSeq || generation !== request.current) return;
        if (state.start >= before) throw new Error("Earlier messages could not be loaded.");
      }
      const matchRange = keepSearch ? (row: HTMLElement) => {
        const field = search.current;
        if (generation !== request.current || field?.value !== query) return false as const;
        field.focus({ preventScroll: true });
        return highlightMatch(row, query) ?? null;
      } : undefined;
      jump.current(match.id, matchRange, () => {
        if (generation === request.current) setError("The message has changed. Search again.");
      });
    });
  }
  function step(direction: number) {
    if (!matches.length || busy) return;
    const i = index < 0 ? direction > 0 ? 0 : matches.length - 1 : (index + direction + matches.length) % matches.length;
    select(i); void land(matches[i]!, true);
  }
  const close = () => { pendingTarget.current = undefined; request.current++; cancel(); setOpen(false); trigger.current?.focus(); };
  return <>
    <div className="conversation-find">
      <IconButton ref={trigger} icon={Search} size={14} label="Find in conversation" shortcut={binding("find", overrides)}
        aria-expanded={open} onClick={() => open ? close() : setOpen(true)} />
      {open && <div role="search" onKeyDown={e => { if (e.key === "Escape") { e.preventDefault(); close(); } }}>
        <input ref={search} type="search" aria-label="Find in conversation" value={query} onChange={e => setQuery(e.target.value)}
          onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); step(e.shiftKey ? -1 : 1); } }} />
        <span role="status">{query.trim() && (index < 0 ? matches.length + " matches" : <>{index + 1} of {matches.length}
          <span className="visually-hidden"> {matches[index]?.preview}</span></>)}</span>
        <IconButton icon={ChevronUp} size={14} label="Previous match" disabled={busy || !matches.length} onClick={() => step(-1)} />
        <IconButton icon={ChevronDown} size={14} label="Next match" disabled={busy || !matches.length} onClick={() => step(1)} />
        <IconButton icon={X} size={14} label="Close find" onClick={close} />
      </div>}
    </div>
    {prompts.length > 1 && <PromptRail prompts={prompts} choose={m => void land(m, false)} />}
    {error && <div role="alert">{error}</div>}
  </>;
}

function PromptRail({ prompts, choose }: { prompts: Match[]; choose(match: Match): void }) {
  const [index, select] = useState(0);
  const [preview, show] = useState(false);
  const i = Math.min(index, prompts.length - 1);
  const at = (e: React.MouseEvent<HTMLElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return Math.max(0, Math.min(prompts.length - 1, Math.floor((e.clientY - rect.top) / rect.height * prompts.length)));
  };
  const label = `Prompt ${i + 1} of ${prompts.length}: ${prompts[i]!.preview}`;
  const first = Math.max(0, i - 2);
  return <div className="prompt-rail" style={{ height: Math.min(360, prompts.length * 12), backgroundSize: `6px ${100 / prompts.length}%` }} role="slider"
    tabIndex={0} aria-label="Conversation prompts" aria-orientation="vertical" aria-valuemin={1} aria-valuemax={prompts.length}
    aria-valuenow={i + 1} aria-valuetext={label} title="Choose a prompt with the arrow keys, then press Enter"
    onMouseMove={e => { select(at(e)); show(true); }} onMouseLeave={() => show(false)}
    onFocus={() => show(true)} onBlur={() => show(false)} onClick={e => { const n = at(e); select(n); choose(prompts[n]!); }}
    onKeyDown={e => {
      if (e.key === "ArrowDown") select(Math.min(i + 1, prompts.length - 1));
      else if (e.key === "ArrowUp") select(Math.max(0, i - 1));
      else if (e.key === "Home") select(0);
      else if (e.key === "End") select(prompts.length - 1);
      else if (e.key === "Enter" || e.key === " ") choose(prompts[i]!);
      else return;
      e.preventDefault();
    }}>
    {preview && prompts.slice(first, i + 3).map((p, n) => <span key={p.id} aria-hidden="true" style={{
      top: (first + n + 0.5) / prompts.length * 100 + "%", width: 15 - 3 * Math.abs(first + n - i) }} />)}
    {preview && <div aria-hidden="true" className="prompt-rail-preview" style={{ top: (i + 0.5) / prompts.length * 100 + "%" }}>{label}</div>}
  </div>;
}
