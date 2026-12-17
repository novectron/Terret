import { outputStyleChoices } from "../src/renderer/state/composer-adapters.ts";
import { useWorkspace } from "../src/renderer/state/workspace.ts";
import type { TerretClient } from "@terret/client-sdk";
import { defaultSettings, HarnessProbe, SessionSummary } from "@terret/protocol";
import React, { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, onTestFinished, vi } from "vitest";
import { OutputStyleMenu } from "../src/renderer/shell/OutputStyleMenu.tsx";
import { SessionMenu } from "../src/renderer/shell/SessionMenu.tsx";
import { TeamSuggestion } from "../src/renderer/transcript/TeamSuggestion.tsx";
import { useConnection } from "../src/renderer/state/connection.ts";
import { useUi } from "../src/renderer/state/ui.ts";
import * as popovers from "../src/renderer/ui/Popover.tsx";

const session = SessionSummary.parse({ id: "s", projectId: "p", harness: "claude", nativeId: "id", title: "Work", cwd: "folder",
  status: "idle", pendingRequests: 0, createdAt: 1, updatedAt: 1, archived: false, settings: { model: null, effort: null,
    mode: "default", planMode: false, adapterOptions: { outputStyle: "Brief" }, availableOutputStyles: ["default", "Brief"] } });

it("opens output styles from a solo Claude session menu and refreshes them on open", () => {
  const workspace = useWorkspace.getState();
  useWorkspace.setState({ harnesses: [{ id: "claude", displayName: "Claude Code", capabilities: {}, sessionOptions: ["outputStyle"], terminalCommands: { interactive: [], login: [] } }] });
  onTestFinished(() => useWorkspace.setState(workspace, true));
  const connection = useConnection.getState(), request = vi.fn().mockResolvedValue(session.settings);
  onTestFinished(() => { useConnection.setState(connection, true); vi.restoreAllMocks(); });
  useConnection.setState({ client: { request } as unknown as TerretClient });
  vi.spyOn(React, "useSyncExternalStore").mockImplementation((_subscribe, read) => read());
  vi.spyOn(popovers, "PopupSurface").mockImplementation(({ children }) => createElement(Fragment, null, children(vi.fn())));
  const menus = vi.spyOn(popovers, "Menu");
  const ui = useUi.getState();
  const anchor = { classList: { contains: () => false } } as unknown as HTMLButtonElement;
  useUi.setState({ sessionMenu: { id: session.id, anchor, opener: anchor } });
  onTestFinished(() => useUi.setState(ui, true));
  const render = (patch: Partial<SessionSummary>) => {
    useWorkspace.setState({ sessions: { [session.id]: { ...session, ...patch } } });
    return renderToStaticMarkup(createElement(SessionMenu));
  };
  expect(render({})).toContain("Output style");
  menus.mock.lastCall![0].onSelect("outputStyle", anchor);
  expect(request).toHaveBeenCalledWith("session.reloadOutputStyles", { sessionId: "s" });
  expect(render({ harness: "codex" })).not.toContain("Output style");
  expect(render({ teamMember: true })).not.toContain("Output style");
  expect(render({ settings: { ...session.settings, availableOutputStyles: undefined } })).not.toContain("Output style");
});

it("checks the active style and explains where the CLI saves the choice", () => {
  const markup = renderToStaticMarkup(createElement(OutputStyleMenu, { choices: outputStyleChoices(session.settings, session.settings.availableOutputStyles)!, onBack: vi.fn(), onSelect: vi.fn() }));
  const choices = markup.split('role="menuitemradio"').slice(1);
  expect(choices).toHaveLength(2);
  expect(choices[0]).toMatch(/aria-checked="false".*>Default</);
  expect(choices[1]).toMatch(/aria-checked="true".*>Brief</);
  expect(markup).toContain("Saved in local settings for this project folder.");
});

it.each(["claude", "codex"] as const)("hides team creation actions for a delegated %s chat", harness => {
  const workspace = useWorkspace.getState(), connection = useConnection.getState(), ui = useUi.getState();
  onTestFinished(() => {
    useWorkspace.setState(workspace, true);
    useConnection.setState(connection, true);
    useUi.setState(ui, true);
    vi.restoreAllMocks();
  });
  useConnection.setState({ settings: defaultSettings() });
  const probe = HarnessProbe.parse({ installed: true, path: null, version: "1", auth: { state: "signed-in" }, team: { capable: true } });
  useWorkspace.setState({ probes: { [harness]: probe } });
  useUi.setState({ sessionMenu: { id: session.id, anchor: {} as HTMLButtonElement, opener: {} as HTMLButtonElement } });
  vi.spyOn(React, "useSyncExternalStore").mockImplementation((_subscribe, read) => read());
  vi.spyOn(popovers, "PopupSurface").mockImplementation(({ children }) => createElement(Fragment, null, children(vi.fn())));
  const render = (delegatedBy?: string) => {
    useWorkspace.setState({ sessions: { [session.id]: { ...session, harness, delegatedBy } } });
    return renderToStaticMarkup(createElement(SessionMenu));
  };
  const suggestion = () => renderToStaticMarkup(createElement(TeamSuggestion, { sessionId: session.id, item: {
    id: "suggestion", kind: "team_suggestion", turnId: null, status: "completed", startedAt: null, completedAt: null,
    agent: "Mira", reason: "Ask another agent to review.", state: "open",
  } }));
  expect(render()).toContain("Add agent…");
  expect(suggestion()).toContain(">Review<");
  expect(render("parent")).not.toContain("Add agent…");
  expect(suggestion()).not.toContain(">Review<");
  expect(suggestion()).toContain(">Dismiss<");
  useWorkspace.setState({ probes: { [harness]: { ...probe, team: { capable: false } } } });
  const unsupported = render();
  for (const action of ["Add agent…", "Hooks…", "Fork", "Compact", "Rewind"]) expect(unsupported).not.toContain(action);
});
