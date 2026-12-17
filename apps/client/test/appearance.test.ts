import { draftStore } from "../src/renderer/state/composer-drafts.ts";
import { applySettingsPatch, CHATS_PROJECT_ID, defaultSettings, emptyView, SessionSummary, Settings, TeamDetail } from "@terret/protocol";
import { readFileSync } from "node:fs";
import React, { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, onTestFinished, vi } from "vitest";
import { Main } from "../src/renderer/shell/Main.tsx";
import { AppearanceFields, NotificationField } from "../src/renderer/shell/SettingsFields.tsx";
import { TITLEBAR } from "../src/shared/bridge.ts";
import { AutoResumeSwitch, StatusIndicator } from "../src/renderer/shell/SessionBits.tsx";
import { Sidebar } from "../src/renderer/shell/Sidebar.tsx";
import { TitleBar } from "../src/renderer/shell/TitleBar.tsx";
import { useConnection } from "../src/renderer/state/connection.ts";
import { useSessionView } from "../src/renderer/state/session-view.ts";
import { useWorkspace } from "../src/renderer/state/workspace.ts";
import { ThreadPane } from "../src/renderer/teams/ThreadPane.tsx";
import { SidebarTeam } from "../src/renderer/teams/SidebarTeam.tsx";
import { harnessBranding } from "../src/renderer/harness-presentation.ts";
import { Sheet } from "../src/renderer/ui/primitives.tsx";
import { Transcript } from "../src/renderer/transcript/Transcript.tsx";

vi.mock("react-dom", async original => ({ ...await original<typeof import("react-dom")>(), createPortal: (body: ReactNode) => body }));

const palettes = readFileSync(new URL("../src/renderer/ui/palettes.css", import.meta.url), "utf8");

it.each(["claude", "codex"])("scopes %s team-member colors to the chat when enabled", harness => {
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
  const session = SessionSummary.parse({ id: "s", projectId: "p", harness, nativeId: "id", title: "Team member", cwd: "C:/work",
    teamMember: true, status: "idle", pendingRequests: 0, createdAt: 1, updatedAt: 2, archived: false,
    settings: { model: null, effort: null, mode: "ask", planMode: false } });
  const view = emptyView(session.settings);
  view.items.push({ kind: "assistant_message", id: "reply", turnId: "turn", text: "Ready.", status: "completed", startedAt: 1, completedAt: 2 });
  useSessionView.setState({ sessionId: session.id, view });
  useWorkspace.setState({ selectedSessionId: session.id, sessions: { s: session } });
  const main = () => renderToStaticMarkup(createElement(Main));
  const titlebar = () => renderToStaticMarkup(createElement(TitleBar, { title: session.title }));
  const settings = defaultSettings();
  for (const dynamic of [false, true]) {
    useConnection.setState({ settings: { ...settings, appearance: { ...settings.appearance, dynamic } } });
    expect(main().includes(`<main class="content" data-chat-harness="${harness}"`)).toBe(dynamic);
    expect(titlebar().includes(`<header class="titlebar drag" data-chat-harness="${harness}"`)).toBe(dynamic);
    expect(main()).toContain("Ready.");
  }
  expect(renderToStaticMarkup(createElement(Sidebar, { onNewSession: vi.fn() }))).not.toContain("data-chat-harness");
  expect(renderToStaticMarkup(createElement(Sheet, { title: "Settings", onClose: vi.fn(), children: null }))).not.toContain("data-chat-harness");
  useWorkspace.setState({ sessions: { s: { ...session, harness: "other" } } });
  expect(main()).not.toContain("data-chat-harness");
  useWorkspace.getState().select(null);
  draftStore.setState({ launch: { projectId: null, harness } });
  expect(main()).toContain(`<main class="content" data-chat-harness="${harness}"`);
  expect(titlebar()).toContain(`<header class="titlebar drag" data-chat-harness="${harness}"`);
  useConnection.setState({ settings });
  expect(main()).not.toContain("data-chat-harness");
  expect(titlebar()).not.toContain("data-chat-harness");
});

it("shows Harness colors and reads the existing saved setting, off by default", () => {
  const field = (value: Settings["appearance"]) => renderToStaticMarkup(createElement(AppearanceFields, { value, onChange: vi.fn() }));
  const saved = applySettingsPatch(defaultSettings(), { appearance: { dynamic: true } });
  expect(defaultSettings().appearance.dynamic).toBe(false);
  expect(field(defaultSettings().appearance)).toMatch(/aria-label="Harness colors"[^>]*?(?<!checked="")\/>/);
  expect(field(saved.appearance)).toMatch(/role="switch" aria-label="Harness colors"[^>]*checked=""/);
  expect(field(saved.appearance)).toContain("working indicators in the sidebar");
  expect(field(saved.appearance)).not.toContain('aria-label="Dynamic"');
});

it.each([true, false])("scopes busy solo and team-member accents with Harness colors %s", dynamic => {
  const connection = useConnection.getState(), workspace = useWorkspace.getState();
  onTestFinished(() => {
    useConnection.setState(connection, true);
    useWorkspace.setState(workspace, true);
    vi.restoreAllMocks();
  });
  vi.spyOn(React, "useSyncExternalStore").mockImplementation((_subscribe, read) => read());
  const settings = defaultSettings();
  useConnection.setState({ settings: { ...settings, appearance: { ...settings.appearance, dynamic } } });
  const sessions = ["claude", "codex"].map(harness => SessionSummary.parse({ id: harness, projectId: CHATS_PROJECT_ID,
    harness, nativeId: harness, title: harness, cwd: "C:/work", status: "working", pendingRequests: 0, createdAt: 1,
    updatedAt: 2, archived: false, settings: { model: null, effort: null, mode: "ask", planMode: false } }));
  useWorkspace.setState({ sessions: Object.fromEntries(sessions.map(session => [session.id, session])) });
  const team = TeamDetail.parse({ id: "team", projectId: "p", name: "Team", createdAt: 1, state: "active",
    goal: { text: "A goal", state: "active" }, defaultWorkspace: "shared", teamMode: "normal", planningThreads: [], threads: [],
    members: [{ sessionId: "member", harness: "claude", displayName: "Member", presence: "working", held: false }] });

  const sidebar = renderToStaticMarkup(createElement(Sidebar, { onNewSession: vi.fn() }));
  const members = renderToStaticMarkup(createElement(SidebarTeam, { team }));
  for (const [html, harnesses] of [[sidebar, ["claude", "codex"]], [members, ["claude"]]] as const) {
    expect(html).not.toContain("data-chat-harness");
    expect(html).not.toContain('role="status"');
    const marks = html.match(/<span class="working-indicator"[^>]+>/g)!;
    expect(marks).toHaveLength(harnesses.length);
    expect(html.match(/--accent:/g) ?? []).toHaveLength(dynamic ? harnesses.length : 0);
    for (const mark of marks) expect(mark).toContain('role="img" aria-label="Working" title="Working"');
    for (const harness of harnesses) {
      const { light, dark } = harnessBranding[harness]!;
      expect(marks.some(mark => mark.includes(`--accent:light-dark(${light.accent}, ${dark.accent})`))).toBe(dynamic);
    }
  }
  const starting = renderToStaticMarkup(createElement(StatusIndicator, { status: "starting", harness: "claude" }));
  expect(starting).toContain('class="spinner"');
  expect(starting).toContain('aria-label="Starting"');
});

it("keeps one decorative live row before and during streaming", () => {
  const view = { ...emptyView({ model: null, effort: null, mode: "ask", planMode: false }), status: "working" as const };
  const render = () => renderToStaticMarkup(createElement(Transcript, { view, transcriptId: "turn" }));
  for (const text of [undefined, "", "Streaming text."]) {
    if (text !== undefined) {
      view.activeTurnId = "turn";
      view.items = [{ kind: "assistant_message", id: "reply", turnId: "turn", text, status: "in_progress", startedAt: 1, completedAt: null }];
    }
    const html = render();
    expect(html.match(/class="live-mark"[^>]+>/g)).toEqual(['class="live-mark" viewBox="-12 -12 24 24" aria-hidden="true">']);
    expect(html).toMatch(text === undefined ? /class="live-activity"[^>]*>Working</ : /class="live-activity"[^>]*>Writing</);
  }
});

it("uses the focused member's colors in a private thread and keeps the team overview neutral", () => {
  const previous = useConnection.getState();
  onTestFinished(() => { useConnection.setState(previous, true); vi.restoreAllMocks(); });
  vi.spyOn(React, "useSyncExternalStore").mockImplementation((_subscribe, read) => read());
  const team = TeamDetail.parse({ id: "team", projectId: "p", name: "Team", createdAt: 1, state: "active",
    goal: { text: "A goal", state: "active" }, defaultWorkspace: "shared", teamMode: "normal", planningThreads: [],
    members: ["claude", "codex"].map(harness => ({ sessionId: harness, harness, displayName: harness, presence: "idle", held: false })),
    threads: [{ name: "dm", source: "agent", creatorId: "claude", dm: true, closed: false, planning: false,
      members: ["claude", "codex"], unreadCount: 0 }] });
  const render = (harness?: string) => renderToStaticMarkup(createElement(ThreadPane, {
    team, harness, thread: team.threads[0]!, decisions: [], draft: "", change: vi.fn(), openThread: vi.fn(),
    openDecision: vi.fn(), openFile: vi.fn(),
  }));
  const settings = defaultSettings();
  useConnection.setState({ settings: { ...settings, appearance: { ...settings.appearance, dynamic: true } } });
  for (const member of team.members) expect(render(member.harness)).toContain(`data-chat-harness="${member.harness}"`);
  expect(render()).not.toContain("data-chat-harness");
  useConnection.setState({ settings });
  expect(render("claude")).not.toContain("data-chat-harness");
});

it.each([true, false])("renders notification and auto-resume switches with the saved state %s", checked => {
  const notification = renderToStaticMarkup(createElement(NotificationField, { value: checked, onChange: vi.fn() }));
  const resume = renderToStaticMarkup(createElement(AutoResumeSwitch, { checked, change: vi.fn() }));
  for (const html of [notification, resume]) {
    expect(html).toContain('role="switch"');
    expect(html.includes('checked=""')).toBe(checked);
  }
  expect(notification).toContain('aria-label="Notify me"');
  expect(resume).toMatch(/<label[^>]*>Resume automatically[^<]*<input/);
});

function luminance(hex: string): number {
  const [r, g, b] = hex.slice(1).match(/../g)!.map(byte => {
    const c = parseInt(byte, 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function checkContrast(fg: string, bg: string, minimum: number) {
  const [dark, light] = [luminance(fg), luminance(bg)].sort((a, b) => a - b);
  expect((light + 0.05) / (dark + 0.05), `${fg} on ${bg}`).toBeGreaterThanOrEqual(minimum);
}

for (const [harness, colors] of Object.entries(harnessBranding)) {
  it.each(["light", "dark"] as const)(`checks ${harness} %s prompt, link, button and focus contrast`, theme => {
    const { accent, buttonText, bubble, bubbleText } = colors[theme];
    const block = palettes.split(`[data-palette="quartz"][data-theme="${theme}"] {`)[1]!.split("}")[0]!;
    const surface = (name: string) => name === "window" ? TITLEBAR.background[theme] : new RegExp(`--bg-${name}: (#[\\da-f]{6});`, "i").exec(block)![1]!;
    checkContrast(bubbleText, bubble, 4.5);
    checkContrast(buttonText, accent, 4.5);
    checkContrast(accent, surface("window"), 4.5);
    checkContrast(accent, surface("input"), 3);
  });
}
