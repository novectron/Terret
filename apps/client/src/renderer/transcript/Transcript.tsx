import { promptActionsAllowed } from "@terret/acf-agent";
import { hasRunningTurn, type ChildTranscript, type Item, type SessionView } from "@terret/protocol";
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { clearPendingPrompt, usePendingPrompts } from "../state/pending-prompts.ts";
import { useSessionView } from "../state/session-view.ts";
import { TranscriptIdContext, openChoice, setOpen, useChoices } from "../state/transcript-state.ts";
import { ConversationNavigation } from "./ConversationNavigation.tsx";
import { HistoryLoader } from "./HistoryLoader.tsx";
import { ReplySelectionToolbar, type QuoteActions } from "./ReplySelectionToolbar.tsx";
import { RowView, type RowProps } from "./Rows.tsx";
import { Scroller, type ScrollerHandle } from "./Scroller.tsx";
import { turnBoundaries, useTranscriptActions } from "./actions.ts";
import { memberChatView } from "./member-chat.ts";
import { buildRows, visibleRows, workKey, type Row } from "./model.ts";

export type TranscriptNavigation = { scrollToItem(id: string): boolean };
type Jump = { id: string; match?: (row: HTMLElement) => Range | null | false; missing?: () => void; prepared?: boolean };

const isOwnPrompt = (item: Item) => item.kind === "user_message" && item.origin !== "agent" && item.origin !== "fabric";

export function hasPromptEcho(items: readonly Item[], dispatchId: string) {
  return items.some(item => item.kind === "user_message" && item.dispatchId === dispatchId);
}

/** Shared by solo conversations, team members and previews of native conversations. */
export function Transcript({ view: historyView, transcriptId, sessionId, harness, cwd, teamMember, compacted, unavailable, quote, ref }: {
  view: SessionView; transcriptId: string; sessionId?: string; harness?: string; cwd?: string; teamMember?: boolean;
  ref?: Ref<TranscriptNavigation>; compacted?: ReadonlySet<string>; unavailable?: boolean;
  quote?: QuoteActions;
}) {
  const view = useMemo(() => memberChatView(historyView), [historyView]);
  const root = useRef<HTMLDivElement>(null);
  const [jump, setJump] = useState<Jump>();
  const scroller = useRef<ScrollerHandle>(null);
  const actions = useTranscriptActions();
  const { fork, rewind, historySessionId } = actions;
  const ownsHistory = (s: { sessionId: string | null }) => !!historySessionId && s.sessionId === historySessionId;
  const start = useSessionView(s => ownsHistory(s) ? s.start : 0);
  const markers = useSessionView(s => ownsHistory(s) ? s.history?.turns : undefined);
  const markerByTurn = useMemo(() => new Map(markers?.map(t => [t.turnId, t])), [markers]);
  const choices = useChoices(transcriptId);
  const turnRunning = hasRunningTurn(view);

  // Show a prompt in an idle chat immediately, then replace it in place with its echo.
  const pending = usePendingPrompts(s => sessionId ? s.prompts[sessionId] : undefined);
  const echoed = !!pending && hasPromptEcho(view.items, pending.dispatchId);
  useEffect(() => { if (echoed && sessionId) clearPendingPrompt(sessionId, pending.dispatchId); }, [echoed, sessionId, pending]);

  const boundaries = useMemo(() => turnBoundaries(view.items, view.activeTurnId), [view.items, view.activeTurnId]);
  const { roots, settledTasks } = useMemo(() => {
    const byId = new Map(view.children.map(child => [child.id, child]));
    const active = new Set<string>();
    for (const child of view.children) {
      if (child.detached || child.status !== "in_progress") continue;
      // A finished parent can still contain a running subagent.
      for (let next = byId.get(child.id); next && !active.has(next.id); next = byId.get(next.parentId)) active.add(next.id);
    }
    // A settled child belongs with its unloaded parent, while active background work stays reachable.
    const earlier = new Set(markers?.filter(t => t.first < start).map(t => t.turnId));
    const roots = view.children.filter(child => !byId.has(child.parentId) &&
      (!child.rootTurnId || !earlier.has(child.rootTurnId) || active.has(child.id)));
    return { roots, settledTasks: roots.filter(child => child.backgrounded && !active.has(child.id)) };
  }, [view.children, markers, start]);

  const lastTurn = view.items.at(-1)?.turnId;
  const startingWork = !view.activeTurnId && view.status === "working" && !view.requests.length &&
    (!lastTurn || !view.turnCompletions?.[lastTurn] || !!view.nativeFollowUp);
  const pendingInput = !echoed ? pending : undefined;
  const rows = useMemo(() => buildRows({ view, boundaries, roots, settledTasks, cwd, startingWork, pending: pendingInput }),
    [view, boundaries, roots, settledTasks, cwd, startingWork, pendingInput]);
  const shown = useMemo(() => visibleRows(rows, key => choices?.[key]), [rows, choices]);
  const entering = useEntering(transcriptId, shown);

  // A turn that finishes while the reader is up in its steps stays open under them.
  const previousActive = useRef(view.activeTurnId);
  useLayoutEffect(() => {
    const finished = previousActive.current;
    previousActive.current = view.activeTurnId;
    if (!finished || finished === view.activeTurnId || openChoice(transcriptId, workKey(finished)) !== undefined) return;
    if (scroller.current?.isFollowing() === false) setOpen(transcriptId, workKey(finished), true);
  }, [view.activeTurnId, transcriptId]);

  // Sending a prompt follows the end again.
  const lastPrompt = view.items.findLast(isOwnPrompt)?.id;
  const sent = useRef(lastPrompt);
  useLayoutEffect(() => { if (pendingInput) scroller.current?.follow(); }, [pendingInput]);
  useLayoutEffect(() => {
    if (lastPrompt !== sent.current && sent.current !== undefined) scroller.current?.follow();
    sent.current = lastPrompt;
  }, [lastPrompt]);

  const toggle = useCallback((key: string, open: boolean) => setOpen(transcriptId, key, open), [transcriptId]);

  const rowFor = (id: string) => rows.find(row => row.kind === "item" ? row.item.id === id : row.kind === "group" && row.calls.some(call => call.id === id));
  function scrollToItem(id: string) {
    if (!rowFor(id)) return false;
    setJump({ id });
    return true;
  }
  useLayoutEffect(() => {
    if (!jump) return;
    if (!jump.prepared) {
      const row = rowFor(jump.id);
      if (row) {
        if ("under" in row && row.under) setOpen(transcriptId, row.under, true);
        if (row.kind === "group") setOpen(transcriptId, row.key, true);
        if (jump.match && row.kind === "item" && row.item.kind === "user_message") setOpen(transcriptId, "more:" + jump.id, true);
        setJump({ ...jump, prepared: true });
        return;
      }
    }
    const target = root.current?.querySelector<HTMLElement>('[data-item-id="' + CSS.escape(jump.id) + '"]');
    if (target) {
      const match = jump.match?.(target);
      if (match !== false) {
        scroller.current?.reveal(match ?? target);
        if (!jump.match) target.focus({ preventScroll: true });
      }
    } else jump.missing?.();
    setJump(undefined);
  }, [jump, shown]);
  useImperativeHandle(ref, () => ({ scrollToItem }));

  const childrenByItem = useMemo(() => {
    const map = new Map<string, ChildTranscript[]>();
    for (const child of roots) if (child.parentItemId) map.set(child.parentItemId, [...map.get(child.parentItemId) ?? [], child]);
    return map;
  }, [roots]);

  function rowProps(row: Row): RowProps {
    const props: RowProps = { row, harness };
    const attached = (items: readonly Item[]) => {
      const work = items.flatMap(item => childrenByItem.get(item.id) ?? []);
      return work.length ? work : undefined;
    };
    if (row.kind === "work") { props.open = choices?.[row.key] ?? row.defaultOpen; props.onToggle = toggle; }
    if (row.kind === "group") { props.work = attached(row.calls); if (props.work) props.all = view.children; }
    if (row.kind === "tasks") props.all = view.children;
    if (row.kind === "changes") {
      const turnId = row.turnId;
      const settled = turnId !== view.activeTurnId && !!sessionId;
      const opening = boundaries.prompts.get(turnId), marker = markerByTurn.get(turnId);
      props.turnRunning = turnRunning;
      props.changesSessionId = sessionId ?? historySessionId;
      if (settled && teamMember) props.restore = "team";
      else if (settled && !turnRunning && rewind) {
        props.restore = "rewind";
        props.restoreInput = marker ? (marker.promptActions ? marker.prompt : undefined) : promptActionsAllowed(opening) ? opening?.input : undefined;
      }
    }
    if (row.kind !== "item") return props;
    const { item } = row, turnId = item.turnId;
    props.work = attached([item]);
    if (props.work) props.all = view.children;
    if (item.kind === "question") {
      if (sessionId || !teamMember) props.question = { sessionId, activeTurnId: view.activeTurnId, unavailable: unavailable || teamMember };
      return props;
    }
    if (item.kind === "memory_change") { props.suggestionSessionId = unavailable ? undefined : sessionId; return props; }
    if (item.kind === "team_suggestion") { props.suggestionSessionId = unavailable || teamMember ? undefined : sessionId; return props; }
    if (item.kind === "assistant_message" && boundaries.retainedReplies.has(item.id)) props.final = true;
    if (!turnId || turnId === view.activeTurnId || compacted?.has(turnId)) return props;
    const opening = boundaries.prompts.get(turnId), marker = markerByTurn.get(turnId);
    props.prompt = item.kind === "user_message" && (teamMember ? promptActionsAllowed(item) :
      marker ? marker.promptActions && marker.promptId === item.id : promptActionsAllowed(opening) && opening?.id === item.id);
    props.canFork = !!fork && !teamMember && boundaries.replies.get(turnId) === item.id;
    return props;
  }

  return (
    <TranscriptIdContext.Provider value={transcriptId}>
      <div ref={root} className="transcript-focus">
        {historySessionId && <ConversationNavigation key={transcriptId} sessionId={historySessionId} onJump={(id, match, missing) => setJump({ id, match, missing })} />}
        <Scroller ref={scroller} chatId={transcriptId} prependKey={start} label="Conversation">
          {historySessionId && <HistoryLoader sessionId={historySessionId} onBeforeLoad={() => scroller.current?.keepAnchor()}
            onFocusFirst={() => root.current?.querySelector<HTMLElement>(".transcript-row")?.focus({ preventScroll: true })} />}
          <div className="transcript-rows" role="list" aria-label="Transcript messages">
            {shown.map(row => <div key={row.key} role="listitem" tabIndex={-1} className={"transcript-row row-" + row.kind + (row.kind === "item" ? " is-" + row.item.kind : "") + (entering.has(row.key) ? " is-entering" : "")}
              data-key={row.key} data-item-id={row.kind === "item" ? row.item.id : undefined}>
              <RowView {...rowProps(row)} />
            </div>)}
          </div>
        </Scroller>
        {!teamMember && !unavailable && quote && <ReplySelectionToolbar key={transcriptId} root={root} actions={quote} />}
      </div>
    </TranscriptIdContext.Provider>
  );
}

/**
 * New steps, opened turns and completed turn headers ease in while the reader watches.
 * Opening a chat and loading earlier pages show their rows at once.
 */
function useEntering(chatId: string, rows: readonly Row[]) {
  const state = useRef({ chatId, painted: false, previous: new Set<string>(), entering: new Set<string>() });
  if (state.current.chatId !== chatId) state.current = { chatId, painted: false, previous: new Set(), entering: new Set() };
  const { painted, previous, entering } = state.current;
  if (painted) {
    const first = rows.findIndex(row => previous.has(row.key));
    // A step that gains a sibling becomes a group: the same line, so it does not ease in again.
    const continued = (key: string) => key.startsWith("group:") && previous.has("item:" + key.slice(6));
    rows.forEach((row, index) => {
      if (first >= 0 && index > first && !previous.has(row.key) && !continued(row.key)) entering.add(row.key);
    });
  }
  useLayoutEffect(() => {
    const current = state.current;
    current.painted = true;
    current.previous = new Set(rows.map(row => row.key));
    // A row that left (a closed turn) eases in again when it returns.
    for (const key of current.entering) if (!current.previous.has(key)) current.entering.delete(key);
  });
  return entering;
}
