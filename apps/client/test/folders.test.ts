import type { TerretClient } from "@terret/client-sdk";
import { CHATS_PROJECT_ID, Project, SessionSummary } from "@terret/protocol";
import React, { createElement, type MouseEvent, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, onTestFinished, vi } from "vitest";
import { DeleteFolderSheet } from "../src/renderer/shell/FolderMenu.tsx";
import { Sidebar } from "../src/renderer/shell/Sidebar.tsx";
import { useConnection } from "../src/renderer/state/connection.ts";
import { useWorkspace } from "../src/renderer/state/workspace.ts";
import * as ui from "../src/renderer/ui/primitives.tsx";

vi.mock("react-dom", async original => ({ ...await original<typeof import("react-dom")>(), createPortal: (body: ReactNode) => body }));

function setup() {
  const workspace = useWorkspace.getState(), connection = useConnection.getState();
  vi.stubGlobal("document", { body: {} });
  vi.spyOn(React, "useSyncExternalStore").mockImplementation((_subscribe, read) => read());
  onTestFinished(() => {
    useWorkspace.setState(workspace, true);
    useConnection.setState(connection, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
}
const project = Project.parse({ id: "project", path: "C:/work", name: "Work folder", createdAt: 1, pinned: true });

it("shows both harnesses' chats below the folders and leaves hidden folders out", async () => {
  setup();
  const session = (id: string, projectId: string, harness: string) => SessionSummary.parse({ id, projectId, harness, title: id, cwd: "folder",
    nativeId: id, pendingRequests: 0, status: "idle", settings: { model: null, effort: null, mode: "ask", planMode: false },
    createdAt: 1, updatedAt: 2, archived: false });
  const claude = session("Claude chat", CHATS_PROJECT_ID, "claude"), codex = session("Codex chat", CHATS_PROJECT_ID, "codex");
  useWorkspace.setState({ projects: [project, { ...project, id: "hidden", name: "Hidden folder", hidden: true }],
    sessions: { a: claude, b: codex, c: session("Visible session", project.id, "codex"), d: session("Hidden session", "hidden", "claude") } });
  const sidebar = renderToStaticMarkup(createElement(Sidebar, { onNewSession: vi.fn() }));
  expect(sidebar).toContain(">Chats<");
  for (const chat of [claude, codex]) {
    expect(sidebar).toContain(chat.title);
    expect(sidebar.indexOf(chat.title)).toBeGreaterThan(sidebar.indexOf("Visible session"));
  }
  expect(sidebar).toContain("Visible session");
  expect(sidebar).not.toContain("Hidden folder");
  expect(sidebar).not.toContain("Hidden session");
  const request = vi.fn(async () => claude);
  useConnection.setState({ client: { request } as unknown as TerretClient });
  useWorkspace.getState().updateDraft({ projectId: project.id, workspace: "worktree" });
  useWorkspace.getState().newSession(null);
  await useWorkspace.getState().startSession([{ type: "text", text: "hello" }]);
  expect(request).toHaveBeenCalledWith("session.create", expect.objectContaining({ projectId: null, workspace: "local" }));
});

it("names every team in Delete folder and submits exactly the confirmed teams", () => {
  setup();
  const request = vi.fn(async () => ({ ok: true }));
  useConnection.setState({ client: { request } as unknown as TerretClient });
  const buttons = vi.spyOn(ui, "Button");
  const teams = [{ id: "a", name: "Research" }, { id: "b", name: "Release" }];
  const html = renderToStaticMarkup(createElement(DeleteFolderSheet, { project, teams, onClose: vi.fn() }));
  expect(html).toContain("Research</li>");
  expect(html).toContain("Release</li>");
  expect(html).toContain(">Cancel</button>");
  expect(request).not.toHaveBeenCalled();
  const remove = buttons.mock.calls.find(([p]) => p.variant === "destructive")![0];
  remove.onClick!({} as MouseEvent<HTMLButtonElement>);
  expect(request).toHaveBeenCalledWith("project.delete", { projectId: project.id, confirmedTeamIds: ["a", "b"] });
});
