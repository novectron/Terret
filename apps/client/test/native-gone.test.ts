import type { TerretClient } from "@terret/client-sdk";
import { emptyView, SessionSummary } from "@terret/protocol";
import React, { createElement, type MouseEvent, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, onTestFinished, vi } from "vitest";
import { Main } from "../src/renderer/shell/Main.tsx";
import { DeleteSessionSheet } from "../src/renderer/shell/DeleteSessionSheet.tsx";
import { ChatPanels } from "../src/renderer/shell/ChatPanels.tsx";
import { TitleBar } from "../src/renderer/shell/TitleBar.tsx";
import { Sidebar } from "../src/renderer/shell/Sidebar.tsx";
import { ArchiveScreen } from "../src/renderer/shell/ArchiveScreen.tsx";
import { nativeGoneLabel } from "../src/renderer/shell/NativeGone.tsx";
import { useConnection } from "../src/renderer/state/connection.ts";
import { useSessionView } from "../src/renderer/state/session-view.ts";
import { useWorkspace } from "../src/renderer/state/workspace.ts";
import * as ui from "../src/renderer/ui/primitives.tsx";

vi.mock("react-dom", async original => ({ ...await original<typeof import("react-dom")>(), createPortal: (body: ReactNode) => body }));
vi.mock("../src/renderer/panels/TerminalPanel.tsx", () => ({ TerminalPanel: () => null }));

it.each([["claude", "Claude Code"], ["codex", "Codex"]])("keeps %s history readable and replaces the composer with confirmed removal", (harness, name) => {
  const workspace = useWorkspace.getState(), connection = useConnection.getState(), previous = useSessionView.getState();
  onTestFinished(() => {
    useWorkspace.setState(workspace, true);
    useConnection.setState(connection, true);
    useSessionView.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  vi.stubGlobal("document", { body: {} });
  vi.spyOn(React, "useSyncExternalStore").mockImplementation((_subscribe, read) => read());
  const request = vi.fn(async () => ({ ok: true }));
  useConnection.setState({ state: "open", client: { request } as unknown as TerretClient });
  const session = SessionSummary.parse({ id: "s", projectId: "p", harness, nativeId: "id", title: "Saved history", cwd: "C:/work",
    sharedWorktree: { path: "C:/work", branch: "feature/shared" },
    status: "idle", pendingRequests: 0, createdAt: 1, updatedAt: 2, archived: false,
    settings: { model: null, effort: null, mode: "ask", planMode: false } });
  const view = emptyView(session.settings);
  view.items.push({ id: "item", turnId: "turn", kind: "user_message", startedAt: 1, completedAt: 2, status: "completed",
    input: [{ type: "text", text: "A saved message" }] });
  useSessionView.setState({ sessionId: session.id, view });
  useWorkspace.setState({ harnesses: [{ id: harness, displayName: name, capabilities: {}, terminalCommands: { interactive: [], login: [] } }], selectedSessionId: session.id, sessions: { s: session },
    projects: [{ id: "p", path: "C:/project", name: "Project", pinned: true, hidden: false, createdAt: 1 }] });
  const main = () => renderToStaticMarkup(createElement(Main));
  expect(nativeGoneLabel(session)).toBeNull();
  expect(main()).toContain("<textarea");
  expect(renderToStaticMarkup(createElement(TitleBar, { title: session.title }))).toContain("Project · feature/shared");
  expect(renderToStaticMarkup(createElement(Sidebar, { onNewSession: vi.fn() }))).toContain('Worktree on feature/shared');
  expect(renderToStaticMarkup(createElement(ChatPanels))).toContain('<dt>Branch</dt><dd class="mono">feature/shared</dd>');
  expect(renderToStaticMarkup(createElement(DeleteSessionSheet, { session, canDeleteNative: false, onClose: vi.fn() }))).not.toContain("uncommitted changes");
  const gone = { ...session, nativeGone: true as const };
  useWorkspace.setState({ sessions: { s: gone } });
  const html = main();
  expect(nativeGoneLabel(gone)).toBe("No longer in " + name);
  expect(html).toContain("No longer in " + name);
  expect(html).toContain("A saved message");
  expect(html).toContain(">Delete…</button>");
  expect(html).not.toContain("<textarea");
  useWorkspace.setState({ sessions: { s: { ...gone, archived: true } } });
  const archive = renderToStaticMarkup(createElement(ArchiveScreen));
  expect(archive).toContain(">Open</button>");
  expect(archive).not.toContain(">Restore</button>");
  const buttons = vi.spyOn(ui, "Button");
  const sheet = renderToStaticMarkup(createElement(DeleteSessionSheet, { session: gone, canDeleteNative: false, onClose: vi.fn() }));
  expect(sheet).toContain(name + " no longer has this conversation");
  expect(sheet).not.toContain("uncommitted changes");
  expect(sheet).toContain("can’t be undone");
  expect(sheet).toContain(">Cancel</button>");
  expect(request).not.toHaveBeenCalled();
  buttons.mock.calls.find(([p]) => p.variant === "destructive")![0].onClick!({} as MouseEvent<HTMLButtonElement>);
  expect(request).toHaveBeenCalledWith("session.delete", { sessionId: gone.id, deleteNative: false });
});
