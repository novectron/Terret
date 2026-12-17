import type { TerretClient } from "@terret/client-sdk";
import { mergeDraft, type DraftChange, type DraftSave, type EditorEdit } from "@terret/protocol";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetModules(); });

it("keeps the first-prompt submission id when editing or removing its budget", async () => {
  const { stageGoal, draftStore } = await import("../src/renderer/state/composer-drafts.ts");
  stageGoal("new", "Ship", 100);
  const id = draftStore.getState().drafts.new!.goal!.id;
  stageGoal("new", "Ship", 200);
  expect(draftStore.getState().drafts.new?.goal).toEqual({ id, objective: "Ship", tokenBudget: 200 });
  stageGoal("new", "Ship", null);
  expect(draftStore.getState().drafts.new?.goal).toMatchObject({ id, objective: "Ship" });
  expect(draftStore.getState().drafts.new?.goal?.tokenBudget).toBeUndefined();
});

function peer(rows: DraftChange[], compose?: (params: unknown) => Promise<EditorEdit>) {
  let receive: (change: DraftChange) => void = () => {};
  const request = vi.fn(async (method: string, edit?: DraftSave) => {
    if (method === "draft.list") return rows;
    if (method === "editors.compose") return compose?.(edit);
    if (method === "editors.composeResolve") return { ok: true };
    const draft = mergeDraft(rows.find(row => row.id === edit!.id)?.draft ?? null, edit!);
    const saved = { id: edit!.id, draft };
    rows = [...rows.filter(row => row.id !== saved.id), saved];
    return saved;
  });
  const client = { state: "open", request, on: (_event: string, listener: typeof receive) => {
    receive = listener;
    return () => { receive = () => {}; };
  } };
  return { client: client as unknown as TerretClient, request, notify: (change: DraftChange) => {
    rows = [...rows.filter(row => row.id !== change.id), change];
    receive(change);
  },
    disconnect: () => { client.state = "closed"; } };
}

async function windowState(storage = new Map<string, string>()) {
  const events = new EventTarget();
  let flushWindow!: () => Promise<void>;
  const close = vi.fn();
  vi.stubGlobal("localStorage", { get length() { return storage.size; }, key: (i: number) => [...storage.keys()][i],
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, value: string) => storage.set(k, value), removeItem: (k: string) => storage.delete(k) });
  vi.stubGlobal("window", { addEventListener: events.addEventListener.bind(events), localStorage,
    terret: { onCloseWindow: (flush: () => Promise<void>) => { flushWindow = flush; } } });
  const { watchDrafts, connectDrafts, flushDrafts } = await import("../src/renderer/state/draft-sync.ts");
  const { draftStore, setDrafts, addReviewComment, addTerminalSelection, revisePlan, restoreComposerInput } = await import("../src/renderer/state/composer-drafts.ts");
  const { useWorkspace } = await import("../src/renderer/state/workspace.ts");
  watchDrafts();
  return { connectDrafts, flushDrafts, draftStore, setDrafts, useWorkspace, addReviewComment, addTerminalSelection, revisePlan,
    restoreComposerInput, close, closeWindow: () => flushWindow().then(close), unload: () => events.dispatchEvent(new Event("beforeunload")), storage };
}

const saved = { text: "existing", attachments: [], mentions: {} };

it("checkpoints pre-editor text before launch and imports into the originating draft", async () => {
  const state = await windowState();
  const { openExternalEditor } = await import("../src/renderer/shell/use-external-editor.ts");
  const { useConnection } = await import("../src/renderer/state/connection.ts");
  const respond = Promise.withResolvers<EditorEdit>();
  const open = vi.fn((_params: unknown) => respond.promise);
  const server = peer([{ id: "s", draft: saved }], open);
  await state.connectDrafts(server.client);
  useConnection.setState({ state: "open", client: server.client });
  state.setDrafts({ s: { ...saved, text: "last keystroke" } });
  const editing = openExternalEditor("s");
  await vi.waitFor(() => expect(open).toHaveBeenCalledWith({ id: "s", text: "last keystroke", intent: undefined }));
  expect(await server.client.request("draft.list")).toEqual([{ id: "s", draft: { ...saved, text: "last keystroke" } }]);
  state.useWorkspace.setState({ selectedSessionId: "other" });
  state.addTerminalSelection("s", "added during edit");
  respond.resolve({ token: "editor-receipt", original: "last keystroke", text: "saved in editor" });
  await editing;
  expect(await server.client.request("draft.list")).toEqual([{ id: "s", draft: { ...saved, text: "saved in editor",
    terminalSelections: [{ text: "added during edit" }] } }]);
  expect(server.request.mock.calls.slice(-3).map(([method]) => method)).toEqual(["draft.save", "editors.composeResolve", "draft.list"]);
  expect(state.draftStore.getState().drafts.other).toBeUndefined();
});
it("hydrates every composer before a panel seeds it and persists edits together after the debounce", async () => {
  const state = await windowState();
  vi.useFakeTimers();
  const first = peer([{ id: "s", draft: saved }, { id: "new", draft: { ...saved, launch: {
    harness: "codex", projectId: "p", planMode: true }, commandIntent: { prefix: "/goal", source: "literal" } } }]);
  await state.connectDrafts(first.client);
  expect(state.draftStore.getState().launch).toMatchObject({ harness: "codex", planMode: true });
  expect(state.draftStore.getState().drafts.new?.commandIntent?.source).toBe("literal");
  state.restoreComposerInput({ id: "s", cwd: "work", harness: "claude" }, [{ type: "text", text: "restored" }]);
  state.addTerminalSelection("s", "selection");
  state.addReviewComment("s", { paths: ["line"], label: "line", text: "review" });
  state.revisePlan("s", "plan");
  expect(first.request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(200);
  expect(first.request.mock.calls[1]).toMatchObject(["draft.save", { id: "s", draft: { text: "restored\n\nexisting",
    terminalSelections: [{ text: "selection" }], reviewComments: [{ text: "review" }], plan: { planAction: "revise" } } }]);
  first.notify({ id: "s", draft: null });
  await vi.advanceTimersByTimeAsync(250);
  expect(state.draftStore.getState().drafts.s?.text).toBe("");
  expect(first.request).toHaveBeenCalledTimes(2);
});

it("reconnects with local edits and accepts changes to other drafts during the snapshot", async () => {
  const state = await windowState(), first = peer([]);
  await state.connectDrafts(first.client);
  first.disconnect();
  state.addTerminalSelection("local", "offline");
  const second = peer([{ id: "local", draft: saved }, { id: "remote", draft: saved }]);
  const loading = state.connectDrafts(second.client);
  second.notify({ id: "remote", draft: { ...saved, text: "later" } });
  await loading;
  expect(state.draftStore.getState().drafts.remote?.text).toBe("later");
  await state.flushDrafts();
  expect(second.request.mock.calls[1]).toMatchObject(["draft.save", { id: "local", draft: { terminalSelections: [{ text: "offline" }] } }]);
  second.disconnect();
  state.addTerminalSelection("new", "offline close");
  state.unload();
  expect(state.storage.get("terret.unsavedDraft.new.terminalSelections")).toContain("offline close");
  vi.resetModules();
  const reopened = await windowState(state.storage);
  const third = peer([]);
  await reopened.connectDrafts(third.client);
  expect(reopened.draftStore.getState().drafts.new?.terminalSelections).toEqual([{ text: "offline close" }]);
  await reopened.flushDrafts();
  expect(state.storage.has("terret.unsavedDraft.new.terminalSelections")).toBe(false);
});

it("closes after the last save receipt, including an edit made during a previous write", async () => {
  const state = await windowState(), first = peer([]);
  await state.connectDrafts(first.client);
  const write = Promise.withResolvers<DraftChange>();
  first.request.mockImplementationOnce(() => write.promise);
  state.addTerminalSelection("s", "one");
  const flushing = state.flushDrafts();
  state.addTerminalSelection("s", "two");
  const closing = state.closeWindow();
  expect(state.close).not.toHaveBeenCalled();
  write.resolve({ id: "s", draft: { ...saved, terminalSelections: [{ text: "one" }] } });
  await flushing;
  await closing;
  expect(state.close).toHaveBeenCalledOnce();
  expect(first.request.mock.calls.at(-1)?.[1]?.draft?.terminalSelections).toEqual([{ text: "one" }, { text: "two" }]);
});

it("discards a previous restore generation's offline edits after reloading on the refusal screen", async () => {
  const state = await windowState(), first = peer([]);
  await state.connectDrafts(first.client, "before-restore");
  first.disconnect();
  state.addTerminalSelection("new", "offline");
  state.unload();
  vi.resetModules();
  const reopened = await windowState(state.storage);
  const restored = peer([{ id: "new", draft: saved }]);
  await reopened.connectDrafts(restored.client, "after-restore");
  expect(reopened.draftStore.getState().drafts.new).toEqual(saved);
  expect(restored.request.mock.calls.map(([method]) => method)).toEqual(["draft.list"]);
  reopened.unload();
  expect(state.storage.has("terret.unsavedDraft.new.terminalSelections")).toBe(false);
});

it("keeps incoming text while an attachment from this window is waiting to save", async () => {
  const state = await windowState(), first = peer([{ id: "new", draft: saved }]);
  await state.connectDrafts(first.client);
  const attachments = [{ id: "photo", part: { type: "image" as const, path: "photo.png" } }];
  state.setDrafts({ new: { ...saved, attachments } });
  first.notify({ id: "new", draft: { ...saved, text: "other window" } });
  expect(state.draftStore.getState().drafts.new).toMatchObject({ text: "other window", attachments });
  await state.flushDrafts();
  expect(first.request.mock.calls[1]?.[1]).toMatchObject({ fields: ["attachments"] });
  expect(state.draftStore.getState().drafts.new).toMatchObject({ text: "other window", attachments });
});

it("recovers independent edits when two disconnected windows close during the debounce", async () => {
  const storage = new Map<string, string>();
  const left = await windowState(storage), first = peer([{ id: "new", draft: saved }]);
  await left.connectDrafts(first.client);
  vi.resetModules();
  const right = await windowState(storage), second = peer([{ id: "new", draft: saved }]);
  await right.connectDrafts(second.client);
  first.disconnect();
  second.disconnect();
  left.setDrafts({ new: { ...saved, text: "left" } });
  right.addTerminalSelection("new", "right");
  left.unload();
  right.unload();
  vi.resetModules();
  const reopened = await windowState(storage);
  await reopened.connectDrafts(peer([{ id: "new", draft: saved }]).client);
  await reopened.flushDrafts();
  expect(reopened.draftStore.getState().drafts.new).toMatchObject({ text: "left", terminalSelections: [{ text: "right" }] });
});

it("merges simultaneous attachment additions and respects both windows' removals", async () => {
  const image = (path: string) => ({ id: path, part: { type: "image" as const, path } });
  const a = image("a"), b = image("b");
  const left = { ...image("shared.png"), id: "left" }, right = { ...image("shared.png"), id: "right" };
  const state = await windowState(), server = peer([{ id: "s", draft: { ...saved, attachments: [a, b] } }]);
  await state.connectDrafts(server.client);
  // This window removed a and added left. The other window removed b and added right.
  state.setDrafts({ s: { ...saved, attachments: [b, left] } });
  server.notify({ id: "s", draft: { ...saved, attachments: [a, right] } });
  await state.flushDrafts();
  expect(state.draftStore.getState().drafts.s?.attachments).toEqual([right, left]);
  expect(await server.client.request("draft.list")).toEqual([{ id: "s", draft: { ...saved, attachments: [right, left] } }]);
});

it("journals both windows' attachment edits through an offline close and reload", async () => {
  const storage = new Map<string, string>();
  const original = { id: "original", part: { type: "image" as const, path: "old.png" } };
  const added = { id: "added", part: { type: "image" as const, path: "added.png" } };
  const row = { id: "s", draft: { ...saved, attachments: [original] } };
  const left = await windowState(storage), first = peer([row]);
  await left.connectDrafts(first.client);
  vi.resetModules();
  const right = await windowState(storage), second = peer([row]);
  await right.connectDrafts(second.client);
  first.disconnect();
  second.disconnect();
  left.setDrafts({ s: { ...saved, attachments: [original, added] } });
  right.setDrafts({ s: { ...saved, attachments: [] } });
  left.unload();
  right.unload();
  vi.resetModules();
  const reopened = await windowState(storage), server = peer([row]);
  await reopened.connectDrafts(server.client);
  await reopened.flushDrafts();
  expect(await server.client.request("draft.list")).toEqual([{ id: "s", draft: { ...saved, attachments: [added] } }]);
});

it("skips malformed journal rows and retries a failed replay after attaching", async () => {
  vi.useFakeTimers();
  const bad = "terret.unsavedDraft.broken.text";
  const good = "terret.unsavedDraft.new.text";
  const storage = new Map([[bad, "{bad json"], [good, JSON.stringify({ id: "new", draft: saved, fields: ["text"], generation: "" })]]);
  const state = await windowState(storage), server = peer([]);
  server.request.mockImplementationOnce(server.request.getMockImplementation()!).mockRejectedValueOnce(new Error("Outbox unavailable"));
  const report = vi.fn();
  await state.connectDrafts(server.client, "", report);
  expect(state.draftStore.getState().drafts.new?.text).toBe(saved.text);
  expect(storage.has(bad)).toBe(false);
  await vi.advanceTimersByTimeAsync(0);
  expect(report).toHaveBeenLastCalledWith("Outbox unavailable");
  expect(storage.has(good)).toBe(true);
  await vi.advanceTimersByTimeAsync(2000);
  expect(report).toHaveBeenLastCalledWith(undefined);
  expect(storage.has(good)).toBe(false);
  expect(await server.client.request("draft.list")).toEqual([{ id: "new", draft: saved }]);
});

it("consumes the submitted chips after a remote refresh and keeps later duplicates", async () => {
  const { draftStore, connectDrafts } = await windowState();
  const { removeSentDraft } = await import("../src/renderer/shell/composer-input.ts");
  const id = "refresh-in-flight";
  const server = peer([{ id, draft: { ...saved,
    quotes: [{ text: "quote" }], terminalSelections: [{ text: "selection" }],
    reviewComments: [{ id: "review", paths: ["diff"], label: "diff", text: "review" }],
    plan: { type: "text", text: "plan", planAction: "revise" },
  } }]);
  await connectDrafts(server.client);
  const sent = draftStore.getState().drafts[id]!;
  server.notify({ id, draft: structuredClone({ ...sent, text: "next",
    quotes: [...sent.quotes!, { text: "quote" }],
    terminalSelections: [...sent.terminalSelections!, { text: "selection" }],
  }) });
  const current = draftStore.getState().drafts[id]!;
  const remaining = removeSentDraft(current, sent);
  expect(remaining).toMatchObject({
    text: "next", quotes: [{ text: "quote" }], terminalSelections: [{ text: "selection" }], reviewComments: [],
  });
  expect(remaining.plan).toBeUndefined();
  expect(remaining.quotes?.[0]).toBe(current.quotes?.[1]);
  expect(remaining.terminalSelections?.[0]).toBe(current.terminalSelections?.[1]);
});
