import { harnessInfo } from "./harness-fixture.ts";
import { emptyView, HarnessCatalog, HarnessProbe, Item, SessionSummary, type SessionGoal, type ThreadGoal } from "@terret/protocol";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { Main } from "../src/renderer/shell/Main.tsx";
import { ChatPanels } from "../src/renderer/shell/ChatPanels.tsx";
import { useSessionView } from "../src/renderer/state/session-view.ts";
import { useUi } from "../src/renderer/state/ui.ts";
import { useWorkspace } from "../src/renderer/state/workspace.ts";
import { modelReadiness } from "../src/renderer/state/model-readiness.ts";

vi.mock("../src/renderer/panels/TerminalPanel.tsx", () => ({ TerminalPanel: () => null }));

it("reports the candidate model check without replacing the selected model", () => {
  const catalog = HarnessCatalog.parse({ models: [{ id: "old", label: "Old" }, { id: "new", label: "New" }],
    modes: [], commands: [], });
  const settings = { model: "old", mode: "default", effort: null, planMode: false } as const;
  const context = { settings, catalog, model: catalog.models[0], draft: true, team: false };
  expect(modelReadiness(context, harnessInfo.claude, "Claude Code", undefined, false, undefined, "New").reason).toBe("Checking New…");
  expect(modelReadiness(context, harnessInfo.claude, "Claude Code", undefined, false, undefined, undefined).reason).toBeUndefined();
});

it("blocks sending below the supported version and accepts the tested floor", () => {
  const catalog = HarnessCatalog.parse({ models: [], modes: [], commands: [], });
  const settings = { model: null, mode: "default", effort: null, planMode: false } as const;
  const context = { settings, catalog, draft: true, team: false };
  const below = HarnessProbe.parse({ installed: true, version: "2.1.331", path: null,
    auth: { state: "signed-in" }, team: { capable: false }, versionStatus: "below-minimum",
    testedVersions: { minimum: "2.1.332", latest: "2.1.333" } });
  const reason = (probe: HarnessProbe) => modelReadiness(context, harnessInfo.claude, "Claude Code", probe, true, undefined, undefined).reason;
  expect(reason(below)).toBe("Update Claude Code to 2.1.332 or later.");
  expect(reason({ ...below, version: "2.1.332", versionStatus: "tested" })).toBeUndefined();
});

it("shares Goal with Claude before its first prompt and keeps provider actions and status distinct", () => {
  const workspace = useWorkspace.getState(), ui = useUi.getState(), state = useSessionView.getState();
  vi.spyOn(React, "useSyncExternalStore").mockImplementation((_subscribe, read) => read());
  const settings = { model: null, mode: "ask", planMode: false, effort: null } as const;
  const active: ThreadGoal = { threadId: "t", objective: "Finish the report", status: "active", tokenBudget: null,
    tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 2 };
  const items = [Item.parse({ id: "prompt", turnId: "first", kind: "user_message", status: "completed",
    startedAt: 1, completedAt: 1, input: [{ type: "text", text: "Begin the work" }] })];
  function render(harness: string, goal?: SessionGoal | null, cliAttached?: true, teamMember = false) {
    const summary = SessionSummary.parse({ id: "s", harness, title: "Session", projectId: "p", cwd: "work", settings,
      status: "idle", nativeId: "t", pendingRequests: 0, createdAt: 1, updatedAt: 1, archived: false, teamMember: teamMember || undefined });
    useWorkspace.setState({ harnesses: Object.values(harnessInfo), selectedSessionId: "s", sessions: { s: summary } });
    useSessionView.setState({ sessionId: "s", view: { ...emptyView(settings), items: harness === "claude" ? [] : items, goal, cliAttached } });
    useUi.setState({ panelTab: "goal" });
    return renderToStaticMarkup(createElement(ChatPanels));
  }
  try {
    expect(render("codex", null)).toMatch(/>Goal<.*Set goal/s);
    expect(render("codex", active)).toMatch(/Active.*Finish the report.*>Edit<.*>Pause<.*>Clear</s);
    expect(render("codex", { ...active, status: "paused" })).toMatch(/Paused.*>Resume</s);
    const inCli = render("codex", active, true);
    expect(inCli).toMatch(/>Goal<.*Active.*Finish the report.*read-only.*may change/s);
    for (const html of [inCli, render("codex", null, true)]) expect(html).not.toMatch(/textarea|>(Set goal|Edit|Pause|Clear)</);
    expect(render("claude", null)).toMatch(/>Goal<.*Set goal/s);
    const claude = render("claude", { source: "condition", status: "active", objective: "Finish the report", checks: 1, lastReason: "A check remains" });
    expect(claude).toMatch(/Finish the report.*1 turn evaluated.*A check remains.*>Replace<.*>Clear</s);
    expect(claude).not.toMatch(/>(Pause|Resume|Edit)</);
    for (const html of [render("claude", undefined), render("claude", null, undefined, true), render("codex", undefined)]) {
      expect(html).not.toMatch(/>Goal<|Set goal|Finish the report|>Pause</);
      expect(html).toMatch(/<h2>Details<.*aria-selected="true"[^>]*aria-label="Details"/s);
    }
    render("codex", active);
    const main = () => renderToStaticMarkup(createElement(Main));
    expect(main()).not.toContain("continuing this goal");
    const followUp = { ...emptyView(settings, "working"), items, activeTurnId: "auto", nativeFollowUp: true as const };
    useSessionView.setState({ view: { ...followUp, goal: active } });
    expect(main()).toMatch(/continuing this goal.*>Pause</);
    useSessionView.setState({ view: { ...followUp, goal: { ...active, status: "paused" } } });
    expect(main()).not.toContain("continuing this goal");
  } finally {
    useWorkspace.setState(workspace, true);
    useSessionView.setState(state, true);
    useUi.setState(ui, true);
    vi.restoreAllMocks();
  }
});
