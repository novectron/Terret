import { errorText } from "../../shared/error-text.ts";
import { applySessionEvent, type HistoryIndex, type HistoryUpdate, type NotificationOf, type ParamsOf, type SessionSnapshot, type SessionView } from "@terret/protocol";
import { useRef } from "react";
import { create } from "zustand";
import { useConnection } from "./connection.ts";
import { useWorkspace } from "./workspace.ts";

type ViewStore = {
  sessionId: string | null;
  view: SessionView | null;
  seq: number;
  error: string | null;
  history: HistoryIndex | null;
  snapshotSeq: number;
  start: number;
  /** Earliest changed position. Keep the reminder until that page has actually been read. */
  changed: number | null;
  childrenWithItems: Set<string>;
  loadedChildren: Set<string>;
};

const empty = { sessionId: null, view: null, seq: 0, error: null, history: null,
  snapshotSeq: -1, start: 0, changed: null, childrenWithItems: new Set<string>(), loadedChildren: new Set<string>() };
export const useSessionView = create<ViewStore>()(() => empty);

export function activeCatalog(view: SessionView | null) {
  return view?.status === "closed" || view?.status === "error" ? undefined : view?.catalog;
}

function fromSnapshot(snap: SessionSnapshot): ViewStore {
  return { ...empty, sessionId: snap.summary.id, view: snap.view, seq: snap.seq,
    history: snap.history, snapshotSeq: snap.seq, start: snap.start, childrenWithItems: new Set(snap.childrenWithItems) };
}

function updateIndex(index: HistoryIndex | null, patch?: HistoryUpdate) {
  if (!index || !patch) return index;
  let turns = index.turns;
  if (patch.turns?.length || patch.removedTurn) {
    const updated = new Map(turns.map(turn => [turn.turnId, turn]));
    if (patch.removedTurn) updated.delete(patch.removedTurn);
    for (const turn of patch.turns ?? []) {
      const old = updated.get(turn.turnId);
      const first = turn.first ?? old?.first;
      if (first === undefined) continue;
      updated.set(turn.turnId, { first, promptActions: false, forkAfter: false, ...old, ...turn,
        prompt: ("prompt" in turn ? turn.prompt : old?.prompt) ?? undefined,
        promptId: ("promptId" in turn ? turn.promptId : old?.promptId) ?? undefined });
    }
    turns = [...updated.values()].sort((a, b) => a.first - b.first);
  }
  let reviews = index.reviews;
  if (patch.reviews) {
    reviews = { ...reviews, ...patch.reviews };
    for (const [id, refs] of Object.entries(patch.reviews)) if (!refs.length) delete reviews[id];
  }
  return { turns, reviews, facts: patch.facts ?? index.facts, compacted: patch.compacted ?? index.compacted };
}

export function applyViewEvent(s: ViewStore, { sessionId, seq, event, position, history }: NotificationOf<"session.event">): Partial<ViewStore> {
  if (!s.view || sessionId !== s.sessionId || seq <= s.seq) return {};
  if (position !== undefined && position < s.start)
    return { seq, history: updateIndex(s.history, history), changed: Math.min(s.changed ?? position, position) };
  return { seq, view: applySessionEvent(s.view, event), history: updateIndex(s.history, history) };
}

export function applyPage(s: ViewStore, page: NotificationOf<"session.page">): Partial<ViewStore> {
  if (!s.view || s.sessionId !== page.sessionId || s.snapshotSeq !== page.snapshotSeq) return {};
  const { target, start, items } = page;
  if (target.kind === "child") {
    return { loadedChildren: new Set(s.loadedChildren).add(target.childId),
      view: { ...s.view, children: s.view.children.map(c => c.id === target.childId ? { ...c, items } : c) } };
  }
  if (s.start !== target.before || start + items.length !== target.before) return {};
  return { start, changed: s.changed !== null && s.changed < start ? s.changed : null,
    view: { ...s.view, items: [...items, ...s.view.items] } };
}

export async function loadPage(sessionId: string, target: ParamsOf<"session.loadPage">["target"]) {
  const state = useSessionView.getState(), client = useConnection.getState().client;
  if (!client || state.sessionId !== sessionId) throw new Error("The conversation is disconnected");
  await client.request("session.loadPage", { sessionId, snapshotSeq: state.snapshotSeq, target });
}

/** Only the selected session owns a transcript. Reconnect and selection both start a new subscription. */
export function bindSessionView(): () => void {
  const client = useConnection.getState().client;
  if (!client) return () => {};
  let current: string | null = null, generation = 0;
  type Update = (s: ViewStore) => Partial<ViewStore>;
  let buffered: Update[] | null = null;
  let restoring: ViewStore | null = null;

  function receive(sessionId: string, update: Update) {
    if (sessionId !== current) return;
    if (buffered) buffered.push(update);
    else if (restoring) restoring = { ...restoring, ...update(restoring) };
    else useSessionView.setState(update);
  }

  const subscribe = async (sessionId: string | null) => {
    const previous = current, request = ++generation;
    const reader = useSessionView.getState();
    const retain = reader.sessionId === sessionId ? reader.view : null;
    current = sessionId;
    buffered = [];
    restoring = null;
    if (previous && previous !== sessionId) void client.request("session.unsubscribe", { sessionId: previous }).catch(() => {});
    if (!retain) useSessionView.setState({ ...empty, sessionId });
    if (!sessionId) { buffered = null; return; }
    try {
      const snap = await client.request("session.subscribe", { sessionId });
      if (request !== generation) return;
      if (!useWorkspace.getState().sessions[sessionId]) {
        useWorkspace.setState(s => ({ sessions: { ...s.sessions, [sessionId]: snap.summary } }));
      }
      await restore(sessionId, snap, retain, request);
    } catch (err) {
      if (request === generation) useSessionView.setState({ ...(restoring ?? {}), error: errorText(err) });
    } finally {
      if (request === generation) { buffered = null; restoring = null; }
    }
  };

  /**
   * Replace the transcript with a fresh snapshot without losing the reader's place: reload the older pages
   * the old view had, then swap. Open child histories reload themselves when their rows mount.
   */
  async function restore(sessionId: string, snap: SessionSnapshot, retain: SessionView | null, request: number) {
    restoring = fromSnapshot(snap);
    for (const update of buffered ?? []) restoring = { ...restoring, ...update(restoring) };
    buffered = null;
    // Keep the mounted viewport until its fresh suffix and expanded children can replace it together.
    const first = retain?.items[0];
    if (first) {
      const marker = restoring.history?.turns.find(t => t.turnId === first.turnId);
      while (restoring.snapshotSeq === snap.seq && restoring.start &&
        (marker ? restoring.start > marker.first : !restoring.view?.items.some(i => i.id === first.id))) {
        const before = restoring.start;
        await client!.request("session.loadPage", { sessionId, snapshotSeq: snap.seq, target: { kind: "older", before } });
        if (request !== generation) return;
        if (restoring.start >= before) break;
      }
    }
    useSessionView.setState(restoring);
  }

  /** A turn reorder resends the whole chat: keep loaded pages instead of resetting to the tail. */
  async function resnapshot(snap: SessionSnapshot) {
    const state = useSessionView.getState();
    if (snap.summary.id !== current || snap.seq <= state.seq) return;
    if (buffered || restoring) { receive(snap.summary.id, s => snap.seq > s.seq ? fromSnapshot(snap) : {}); return; }
    const request = ++generation;
    buffered = [];
    try { await restore(snap.summary.id, snap, state.view, request); }
    catch (err) { if (request === generation) useSessionView.setState({ error: errorText(err) }); }
    finally { if (request === generation) { buffered = null; restoring = null; } }
  }
  const offs = [
    client.on("session.event", e => receive(e.sessionId, s => applyViewEvent(s, e))),
    client.on("session.olderChanged", e => receive(e.sessionId, s => {
      if (!s.view || e.seq <= s.seq) return {};
      return { seq: e.seq, changed: Math.min(s.changed ?? e.position, e.position), history: updateIndex(s.history, e.history),
        view: e.completion ? applySessionEvent(s.view, { type: "turn.completed", error: null, ...e.completion }) : s.view };
    })),
    client.on("session.childHasItems", e => receive(e.sessionId, s => {
      if (!s.view || e.seq <= s.seq) return {};
      return { seq: e.seq, childrenWithItems: new Set(s.childrenWithItems).add(e.childId) };
    })),
    client.on("session.page", page => {
      if (!buffered) receive(page.sessionId, s => applyPage(s, page));
    }),
    client.on("session.metadata", e => receive(e.sessionId, s => {
      if (!s.view || e.seq <= s.seq) return {};
      return { seq: e.seq, view: { ...s.view, ...(e.cliAttached !== undefined && { cliAttached: e.cliAttached || undefined }),
        ...(e.turnChanges && { turnChanges: e.turnChanges }) } };
    })),
    client.on("session.snapshot", snap => void resnapshot(snap)),
    useWorkspace.subscribe((state, prev) => {
      if (state.selectedSessionId !== prev.selectedSessionId) void subscribe(state.selectedSessionId);
    }),
  ];
  void subscribe(useWorkspace.getState().selectedSessionId);
  return () => { generation++; current = null; buffered = null; offs.forEach(off => off()); };
}

/** True until the given session's snapshot has arrived, as on a chat switch. */
export function useViewLoading(sessionId: string | undefined) {
  return useSessionView(s => !!sessionId && (s.sessionId !== sessionId || !s.view));
}

/** Keeps the last value shown while `hold` is true, so a chat switch does not blink through empty states. */
export function useHeld<T>(value: T, hold: boolean): T {
  const shown = useRef(value);
  if (!hold) shown.current = value;
  return shown.current;
}
