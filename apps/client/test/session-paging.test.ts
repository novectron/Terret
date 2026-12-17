import type { TerretClient } from "@terret/client-sdk";
import { useConnection } from "../src/renderer/state/connection.ts";
import { useWorkspace } from "../src/renderer/state/workspace.ts";
import { emptyView, type SessionSummary, type SessionSnapshot, type Item, type NotificationOf } from "@terret/protocol";
import { expect, it, vi } from "vitest";
import { applyPage, applyViewEvent, bindSessionView, useSessionView } from "../src/renderer/state/session-view.ts";

const row = (id: string, text: string): Item => ({ kind: "assistant_message", id, turnId: id, text,
  status: "completed", startedAt: null, completedAt: null });
const initial = { ...useSessionView.getState(), sessionId: "s", snapshotSeq: 3, start: 2, seq: 3,
  view: { ...emptyView({ model: null, effort: null, mode: "ask", planMode: false }), items: [row("head", "Writing")] } };
const page: NotificationOf<"session.page"> = { sessionId: "s", snapshotSeq: 3, target: { kind: "older", before: 2 },
  start: 0, items: [row("a", "first"), row("b", "second")] };

it("prepends to the current streaming suffix and rejects duplicate or superseded page deliveries", () => {
  const event: NotificationOf<"session.event"> = { sessionId: "s", seq: 4, position: 2,
    event: { type: "item.delta", itemId: "head", field: "text", delta: " more" } };
  const streamed = { ...initial, ...applyViewEvent(initial, event) };
  const loaded = { ...streamed, ...applyPage(streamed, page) };
  expect(loaded.view?.items).toEqual([...page.items, row("head", "Writing more")]);
  expect(loaded.seq).toBe(4);
  expect(applyPage(loaded, page)).toEqual({});
  expect(applyPage({ ...initial, snapshotSeq: 4 }, page)).toEqual({});
  expect(applyPage({ ...initial, sessionId: "other" }, page)).toEqual({});
  const appended = applyViewEvent(loaded, { ...event, seq: 5, position: 3, event: { type: "item.started", item: row("new", "live") } });
  expect(appended.view?.items.at(-1)?.id).toBe("new");
});

it("defends the first loaded position even when an old upsert arrives with a new sequence", () => {
  const old = applyViewEvent(initial, { sessionId: "s", seq: 4, position: 0,
    event: { type: "item.completed", item: row("a", "updated") } });
  expect(old.view).toBeUndefined();
  expect(old.changed).toBe(0);
  const state = { ...initial, ...old };
  const intermediate = { ...state, ...applyPage(state, { ...page, start: 1, items: [page.items[1]!] }) };
  expect(intermediate.changed).toBe(0);
  const first = applyPage(intermediate, { ...page, target: { kind: "older", before: 1 }, items: [row("a", "updated")] });
  expect(first.changed).toBeNull();
  expect(first.view?.items.map(i => i.id)).toEqual(["a", "b", "head"]);
});

it("replays events racing a subscribe reply and drops the old transcript on selection", async () => {
  const prior = useSessionView.getState(), workspace = useWorkspace.getState(), connection = useConnection.getState();
  const pending = new Map<string, (snap: SessionSnapshot) => void>();
  const listeners = new Map<string, (value: unknown) => void>();
  const client = { on(name: string, listener: (value: unknown) => void) {
    listeners.set(name, listener);
    return () => listeners.delete(name);
  }, request: async (method: string, { sessionId }: { sessionId: string }) => {
    if (method === "session.subscribe") return new Promise<SessionSnapshot>(resolve => pending.set(sessionId, resolve));
  } } as unknown as TerretClient;
  useWorkspace.setState({ selectedSessionId: "s" });
  useConnection.setState({ client });
  const unbind = bindSessionView();
  try {
    const summary = { id: "s" } as SessionSummary;
    const snap: SessionSnapshot = { seq: 3, start: 2, summary, view: initial.view, childrenWithItems: [], history: {
      turns: [], compacted: [], reviews: { a: [{ paths: ["old.ts"] }] }, facts: { documentBytes: 0, documentPages: 0, hasReply: true, hasModelPrompt: false },
    } };
    listeners.get("session.event")!({ sessionId: "s", seq: 4, position: 2,
      event: { type: "item.delta", itemId: "head", field: "text", delta: " live" } });
    pending.get("s")!(snap);
    await vi.waitFor(() => expect(useSessionView.getState().view?.items).toEqual([row("head", "Writing live")]));
    listeners.get("session.olderChanged")!({ sessionId: "s", seq: 5, position: 0, history: { compacted: ["old"], reviews: { a: [] } } });
    expect(useSessionView.getState().changed).toBe(0);
    expect(useSessionView.getState().history?.compacted).toEqual(["old"]);
    expect(useSessionView.getState().history?.reviews).toEqual({});
    listeners.get("session.snapshot")!({ ...snap, seq: 6, start: 0, view: { ...initial.view, items: [] } });
    listeners.get("session.page")!(page);
    expect(useSessionView.getState().view?.items).toEqual([]);
    expect(useSessionView.getState().changed).toBeNull();
    useWorkspace.setState({ selectedSessionId: "other" });
    expect(useSessionView.getState().view).toBeNull();
    expect(useSessionView.getState().history).toBeNull();
    listeners.get("session.snapshot")!({ ...snap, seq: 7 });
    expect(useSessionView.getState().sessionId).toBe("other");
    expect(useWorkspace.getState().sessions.s).toEqual(summary);
  } finally {
    unbind();
    useConnection.setState(connection, true);
    useWorkspace.setState(workspace, true);
    useSessionView.setState(prior, true);
  }
});

it("keeps the reader mounted on metadata changes and replaces its page atomically on reconnect, leaving open children to reload themselves", async () => {
  const prior = useSessionView.getState(), workspace = useWorkspace.getState(), connection = useConnection.getState();
  const listeners = new Map<string, (value: unknown) => void>();
  let reconnect = false;
  const child = { id: "child", parentId: "s", kind: "task" as const, status: "completed" as const,
    title: "Child", rootTurnId: "a", parentTurnId: "a", items: [] };
  const snap: SessionSnapshot = { summary: { id: "s" } as SessionSummary, seq: 3, start: 2, childrenWithItems: ["child"],
    view: { ...initial.view, children: [child] }, history: { compacted: [], reviews: {},
      facts: { hasModelPrompt: false, hasReply: true, documentBytes: 0, documentPages: 0 },
      turns: [{ first: 0, turnId: "a", forkAfter: true, promptActions: false }] } };
  const childPage = { ...page, target: { kind: "child", childId: child.id }, items: [row("nested", "old")] };
  const seen: string[] = [];
  const client = { on(name: string, listener: (value: unknown) => void) {
    listeners.set(name, listener); return () => listeners.delete(name);
  },
  async request(method: string, params: NotificationOf<"session.page">) {
    if (method === "session.subscribe") return { ...snap, seq: reconnect ? 17 : 3 };
    if (method === "session.loadPage") {
      seen.push(params.target.kind);
      expect(useSessionView.getState().view?.items[0]).toEqual(row("a", "first"));
      const fresh = params.target.kind === "child" ? { ...childPage, items: [row("nested", "fresh child")] }
        : { ...page, items: [row("a", "fresh first"), row("b", "second")] };
      listeners.get("session.page")!({ ...fresh, snapshotSeq: 17 });
      if (params.target.kind === "older") listeners.get("session.event")!({ sessionId: "s", seq: 18, position: 2,
        event: { type: "item.delta", itemId: "head", field: "text", delta: " live" } });
    }
  } } as unknown as TerretClient;
  useWorkspace.setState({ selectedSessionId: "s" });
  useConnection.setState({ client });
  let off = bindSessionView();
  try {
    await vi.waitFor(() => expect(useSessionView.getState().snapshotSeq).toBe(3));
    listeners.get("session.page")!(page);
    listeners.get("session.page")!(childPage);
    const reader = useSessionView.getState();
    for (const event of [{ seq: 4, cliAttached: true }, { seq: 5, turnChanges: {} }, { seq: 6, cliAttached: false }]) {
      listeners.get("session.metadata")!({ sessionId: "s", ...event });
      expect(useSessionView.getState()).toMatchObject({ snapshotSeq: 3, start: 0, seq: event.seq });
      expect(useSessionView.getState().view?.items).toBe(reader.view?.items);
      expect(useSessionView.getState().view?.children).toBe(reader.view?.children);
    }
    reconnect = true;
    off();
    useConnection.setState({ client: { ...client } as TerretClient });
    off = bindSessionView();
    expect(useSessionView.getState().view?.items).toBe(reader.view?.items);
    await vi.waitFor(() => expect(useSessionView.getState().snapshotSeq).toBe(17));
    expect(seen).toEqual(["older"]);
    expect(useSessionView.getState().view?.items).toEqual([row("a", "fresh first"), row("b", "second"), row("head", "Writing live")]);
    // An open child history reloads when its row mounts (ChildHistory), so reconnect does not wait for it.
    expect(useSessionView.getState().loadedChildren.size).toBe(0);
  } finally {
    off();
    useConnection.setState(connection, true);
    useWorkspace.setState(workspace, true);
    useSessionView.setState(prior, true);
  }
});
