import { EventEmitter } from "node:events";
import type { TerretClient } from "@terret/client-sdk";
import { SessionSummary, SyncedConversation } from "@terret/protocol";
import React, { createElement, useState, type MouseEvent, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, onTestFinished, vi } from "vitest";
import { ArchiveScreen } from "../src/renderer/shell/ArchiveScreen.tsx";
import { DeleteSessionSheet } from "../src/renderer/shell/DeleteSessionSheet.tsx";
import { Sidebar } from "../src/renderer/shell/Sidebar.tsx";
import * as worktree from "../src/renderer/shell/WorktreeRemoval.tsx";
import * as history from "../src/renderer/shell/use-sidebar-history.ts";
import { useConnection } from "../src/renderer/state/connection.ts";
import { useUi } from "../src/renderer/state/ui.ts";
import { bindWorkspace, useWorkspace } from "../src/renderer/state/workspace.ts";
import * as ui from "../src/renderer/ui/primitives.tsx";

vi.mock("react-dom", async original => ({ ...await original<typeof import("react-dom")>(), createPortal: (body: ReactNode) => body }));
vi.mock("react", async original => {
  const react = await original<typeof import("react")>();
  return { ...react, useState: vi.fn(react.useState) };
});

it("lists archived sessions from both CLIs, restores to the sidebar and confirms deletion from Terret", async () => {
  const project = { id: "p", name: "Project", path: "C:/project", createdAt: 1 };
  const session = (id: string, harness: string, archived: boolean, updatedAt: number) => SessionSummary.parse({
    id, harness, archived, updatedAt, projectId: "p", title: id, cwd: project.path, status: "idle", nativeId: id, pendingRequests: 0,
    settings: { model: null, effort: null, mode: "ask", planMode: false }, createdAt: 1,
  });
  const active = session("Active chat", "claude", false, 3), restore = session("Old Claude chat", "claude", true, 2);
  const remove = { ...session("Old Codex chat", "codex", true, 1), worktree: { path: "C:/checkout", branch: "topic" } };
  const notifications = new EventEmitter();
  const request = vi.fn(async (method: string, params?: { sessionId?: string; includeArchived?: boolean; archived?: boolean }) => {
    if (method === "harness.list") return [["claude", "Claude Code"], ["codex", "Codex"]].map(([id, displayName]) => ({ id, displayName, capabilities: {}, terminalCommands: { interactive: [], login: [] } }));
    if (method === "project.list") return [project];
    if (method === "session.list") return params?.includeArchived ? [active, remove, restore] : [active];
    if (method === "session.archive") notifications.emit("session.updated", { ...restore, archived: params?.archived });
    if (method === "session.canDeleteNative") return true;
    if (method === "session.delete") {
      notifications.emit("session.deleted", params);
      return { ok: true, keptFolder: remove.worktree.path };
    }
    return { ok: true };
  });
  const workspace = useWorkspace.getState(), connection = useConnection.getState();
  vi.stubGlobal("document", { body: {} });
  vi.stubGlobal("window", { terret: { onOpenSession: () => () => {} } });
  vi.spyOn(React, "useSyncExternalStore").mockImplementation((_subscribe, read) => read());
  const buttons = vi.spyOn(ui, "Button");
  const click = (label: string) => {
    const props = buttons.mock.calls.find(([p]) => p.children === label)?.[0];
    expect(props?.onClick).toBeTypeOf("function");
    props!.onClick!({} as MouseEvent<HTMLButtonElement>);
  };
  const onClose = vi.fn();
  const archive = () => {
    buttons.mockClear();
    return renderToStaticMarkup(createElement(ArchiveScreen));
  };
  const sidebar = () => renderToStaticMarkup(createElement(Sidebar, { onNewSession: vi.fn() }));
  const on: TerretClient["on"] = (method, listener) => {
    notifications.on(method, listener);
    return () => { notifications.off(method, listener); };
  };
  useConnection.setState({ state: "open", client: { request, on } as unknown as TerretClient });
  const unbind = bindWorkspace();
  onTestFinished(() => {
    unbind();
    useUi.setState({ keptWorktree: null });
    useWorkspace.setState(workspace, true);
    useConnection.setState(connection, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  await vi.waitFor(() => expect(useWorkspace.getState().loaded).toBe(true));
  expect(request).toHaveBeenCalledWith("session.list", { includeArchived: true });
  expect(sidebar()).toContain(">Archive<");
  expect(sidebar()).not.toContain(restore.title);
  const html = archive();
  expect(html).not.toContain(active.title);
  expect(html).toContain(restore.title);
  expect(html.indexOf(restore.title)).toBeLessThan(html.indexOf(remove.title));
  click("Restore");
  expect(request).toHaveBeenCalledWith("session.archive", { sessionId: restore.id, archived: false });
  expect(sidebar()).toContain(restore.title);
  expect(archive()).not.toContain(restore.title);
  click("Delete…");
  expect(request).toHaveBeenCalledWith("session.canDeleteNative", { sessionId: remove.id });
  expect(request).not.toHaveBeenCalledWith("session.delete", expect.anything());
  buttons.mockClear();
  const preview = { users: 1, changes: { count: 2, ignored: [".env"], fingerprint: "reviewed" } };
  vi.spyOn(worktree, "useWorktreeRemoval").mockReturnValue({
    preview, failed: false, remove: false, setChoice: vi.fn(), loading: false,
    params: worktree.worktreeRemovalParams(preview, undefined, true), refresh: vi.fn(),
  });
  const confirm = renderToStaticMarkup(createElement(DeleteSessionSheet, { session: remove, canDeleteNative: true, onClose }));
  expect(confirm).toContain(remove.title);
  expect(confirm).toContain("discard changes to 2 files");
  expect(confirm).toContain(".env");
  expect(confirm).toContain("1 other session uses this folder");
  expect(confirm).toContain("Also delete from Codex");
  expect(confirm).not.toContain('checked=""');
  expect(confirm).toContain(">Cancel</button>");
  click("Delete");
  expect(request).toHaveBeenCalledWith("session.delete", { sessionId: remove.id, deleteNative: false, removeWorktree: false });
  await vi.waitFor(() => expect(useUi.getState().keptWorktree).toEqual({ path: remove.worktree.path, deleted: true }));
  expect(archive()).toContain("No archived chats or teams.");
  expect(useWorkspace.getState().sessions[active.id]).toEqual(active);
});

it.each([false, true])("only authorizes dirty removal when selected (remove clean by default=%s)", removeClean => {
  const dirty = { users: 2, changes: { count: 1, ignored: [".env"], fingerprint: "reviewed" } };
  expect(worktree.worktreeRemovalParams(dirty, undefined, removeClean)).toEqual({ removeWorktree: false });
  expect(worktree.worktreeRemovalParams(dirty, true, removeClean)).toEqual({
    removeWorktree: true, confirmedWorktreeUsers: 2, confirmedChanges: "reviewed",
  });
  expect(worktree.worktreeRemovalParams(null, true, removeClean)).toEqual({ removeWorktree: false });
  const clean = { users: 0, changes: { count: 0, ignored: [], fingerprint: "clean" } };
  expect(worktree.worktreeRemovalParams(clean, undefined, removeClean)).toEqual({ removeWorktree: removeClean });
});

it("opens or restores synced archives on demand and hides stale rows after restoration", async () => {
  const workspace = useWorkspace.getState(), connection = useConnection.getState();
  const synced = SyncedConversation.parse({ harness: "codex", nativeId: "old", projectId: "p", cwd: "C:/project",
    archived: true, hidden: false, removedAt: null, sessionId: null, title: "Synced archive", customTitle: null, createdAt: 1, updatedAt: 2 });
  const imported = SessionSummary.parse({ ...synced, id: "imported", status: "idle", pendingRequests: 0,
    settings: { model: null, effort: null, mode: "ask", planMode: false } });
  const request = vi.fn().mockResolvedValueOnce(imported).mockResolvedValueOnce({ ok: true });
  vi.stubGlobal("document", { body: {} });
  vi.stubGlobal("window", { terret: { onOpenSession: () => () => {} } });
  vi.spyOn(React, "useSyncExternalStore").mockImplementation((_subscribe, read) => read());
  vi.spyOn(history, "useSyncedHistory").mockReturnValue({ catalog: [synced, { ...synced, nativeId: "removed", title: "Removed archive", removedAt: 3 }], error: "", loading: false });
  const buttons = vi.spyOn(ui, "Button");
  useConnection.setState({ state: "open", client: { request } as unknown as TerretClient });
  useWorkspace.setState({ sessions: {} });
  onTestFinished(() => {
    useWorkspace.setState(workspace, true);
    useConnection.setState(connection, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const render = () => renderToStaticMarkup(createElement(ArchiveScreen));
  const html = render();
  expect(html).toContain(synced.title);
  expect(html).not.toContain("Removed archive");
  expect(request).not.toHaveBeenCalled();
  const restore = buttons.mock.calls.find(([props]) => props.children === "Restore")?.[0];
  expect(restore?.onClick).toBeTypeOf("function");
  restore!.onClick!({} as MouseEvent<HTMLButtonElement>);
  await vi.waitFor(() => expect(request.mock.calls).toEqual([
    ["nativeSessions.open", { harness: "codex", nativeId: synced.nativeId }],
    ["session.archive", { sessionId: imported.id, archived: false }],
  ]));
  useWorkspace.setState({ sessions: { [imported.id]: { ...imported, archived: false } } });
  expect(render()).not.toContain(synced.title);

  useWorkspace.setState({ sessions: {} });
  request.mockReset().mockResolvedValueOnce(imported);
  buttons.mockClear();
  render();
  const open = buttons.mock.calls.find(([props]) => props.children === "Open")?.[0];
  expect(open?.onClick).toBeTypeOf("function");
  open!.onClick!({} as MouseEvent<HTMLButtonElement>);
  await vi.waitFor(() => expect(useWorkspace.getState().selectedSessionId).toBe(imported.id));
  expect(request.mock.calls).toEqual([["nativeSessions.open", { harness: "codex", nativeId: synced.nativeId }]]);
  expect(useWorkspace.getState().sessions[imported.id]?.archived).toBe(true);
});

it.each([["claude", "Claude Code"], ["codex", "Codex"]])("warns about recent activity and confirms deleting from %s too", (harness, cli) => {
  const workspace = useWorkspace.getState();
  useWorkspace.setState({ harnesses: [{ id: harness, displayName: cli, capabilities: {}, terminalCommands: { interactive: [], login: [] } }] });
  onTestFinished(() => useWorkspace.setState(workspace, true));
  const now = 1_000_000;
  vi.spyOn(Date, "now").mockReturnValue(now);
  const connection = useConnection.getState();
  const request = vi.fn().mockResolvedValue({ ok: true });
  vi.stubGlobal("document", { body: {} });
  vi.spyOn(React, "useSyncExternalStore").mockImplementation((_subscribe, read) => read());
  useConnection.setState({ client: { request } as unknown as TerretClient });
  onTestFinished(() => { useConnection.setState(connection, true); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  const session = SessionSummary.parse({ id: "s", projectId: "p", harness, nativeId: "native", cwd: "cwd", title: "Working draft",
    status: "idle", pendingRequests: 0, createdAt: 1, updatedAt: now - 5 * 60_000, archived: false,
    settings: { model: null, effort: null, mode: "ask", planMode: false } });
  const render = (patch: Partial<SessionSummary> = {}, canDeleteNative = true) =>
    renderToStaticMarkup(createElement(DeleteSessionSheet, { session: { ...session, ...patch }, canDeleteNative, onClose: vi.fn() }));
  expect(render({}, false)).not.toContain("Also delete");
  expect(render()).toContain("recently active");
  expect(render({ updatedAt: session.updatedAt - 1 })).not.toContain("recently active");
  expect(render({ status: "working", updatedAt: 1 })).toContain("close the running session first");
  for (const patch of [{ nativeGone: true } as const, { nativeId: null }]) {
    expect(render(patch)).not.toContain("Also delete");
  }
  const initial = render();
  expect(initial).toContain(`Also delete from ${cli}`);
  expect(initial).not.toContain("can’t be undone");
  expect(initial).not.toContain('checked=""');
  vi.mocked(useState).mockImplementationOnce(() => [true, vi.fn()]);
  const buttons = vi.spyOn(ui, "Button");
  const checked = render();
  expect(checked).toContain('checked=""');
  expect(checked).toContain(`deletes the conversation and its subagent history from ${cli}. This can’t be undone.`);
  buttons.mock.calls.find(([p]) => p.children === "Delete")![0].onClick!({} as MouseEvent<HTMLButtonElement>);
  expect(request).toHaveBeenCalledExactlyOnceWith("session.delete", { sessionId: "s", deleteNative: true });
});
