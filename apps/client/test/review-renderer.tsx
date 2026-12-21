import "../src/renderer/layout-tokens.ts";
import { conversationHtml } from "../src/renderer/shell/conversation-html.tsx";
import { ConversationReuseSheet } from "../src/renderer/shell/ConversationReuse.tsx";
import { BrowserPanel } from "../src/renderer/panels/BrowserPanel.tsx";
import { RequestItem } from "../src/renderer/teams/RequestItem.tsx";
import { FileBrowser } from "../src/renderer/panels/FileBrowser.tsx";
import { GitActions } from "../src/renderer/panels/GitActions.tsx";
import { ScriptsSheet } from "../src/renderer/panels/ProjectScripts.tsx";
import { ChatBrowserApproval } from "../src/renderer/panels/BrowserApproval.tsx";
import { useBrowserActivity } from "../src/renderer/state/browser.ts";
import type { TerretClient } from "@terret/client-sdk";
import { applySettingsPatch, applySessionEvent, CHATS_PROJECT_ID, defaultSettings, emptyView, Item, PALETTES, PendingRequest, Project, SessionSummary,
  SessionView, SyncedConversation, type HarnessInfo, type ParamsOf, type SessionSnapshot } from "@terret/protocol";
import { createRef, useState, type ComponentProps, type ReactNode } from "react";
import { HarnessCatalog, HarnessProbe, RpcError, SettingsPatch, TeamDetail, type TeamDecision, type TeamThread } from "@terret/protocol";
import { CommitFiles } from "../src/renderer/panels/CommitFiles.tsx";
import { AgentDefinition } from "../src/renderer/shell/AgentDefinition.tsx";
import { HandoffBackupActions } from "../src/renderer/panels/HandoffBackupActions.tsx";
import { Presets } from "../src/renderer/shell/Presets.tsx";
import { Extensions } from "../src/renderer/shell/Extensions.tsx";
import { McpSettings } from "../src/renderer/shell/McpSettings.tsx";
import { HooksSettings } from "../src/renderer/shell/HooksSettings.tsx";
import { MemoryProposal } from "../src/renderer/transcript/MemoryProposal.tsx";
import { InstructionSheet } from "../src/renderer/shell/InstructionSheet.tsx";
import { UpdateSettings } from "../src/renderer/shell/UpdateSettings.tsx";
import { OnboardingSheet } from "../src/renderer/shell/OnboardingSheet.tsx";
import { focusPane } from "../src/renderer/ui/control-focus.ts";
import { HandoffSheet } from "../src/renderer/panels/HandoffSheet.tsx";
import { WorkspaceFolders } from "../src/renderer/shell/WorkspaceOptions.tsx";
import { TerminalPanel } from "../src/renderer/panels/TerminalPanel.tsx";
import { useTerminalLayouts } from "../src/renderer/state/terminal-layout.ts";
import { ContextUsagePopover } from "../src/renderer/panels/ContextUsagePopover.tsx";
import { RevisionFiles } from "../src/renderer/panels/RevisionFiles.tsx";
import { McpSection } from "../src/renderer/panels/McpSection.tsx";
import { RestoreFilesAction } from "../src/renderer/transcript/RestoreFiles.tsx";
import { RequestCard } from "../src/renderer/transcript/RequestCard.tsx";
import { TranscriptActivity } from "../src/renderer/transcript/TranscriptActivity.tsx";
import { Menu, Popover } from "../src/renderer/ui/Popover.tsx";
import { Button, FormRow, Sheet } from "../src/renderer/ui/primitives.tsx";
import { PrivatePath } from "../src/renderer/ui/Disclosure.tsx";
import { ChangesPanel } from "../src/renderer/panels/ChangesPanel.tsx";
import { showSessionChanges } from "../src/renderer/panels/changes-target.ts";
import { PlanActions } from "../src/renderer/transcript/PlanActions.tsx";
import { GoalPanel } from "../src/renderer/panels/GoalPanel.tsx";
import { ChangedFiles } from "../src/renderer/panels/ChangedFiles.tsx";
import { EditorSettings } from "../src/renderer/shell/EditorSettings.tsx";
import { TranscriptDiff } from "../src/renderer/transcript/TranscriptDiff.tsx";
import { Subagents } from "../src/renderer/panels/Subagents.tsx";
import { CheckpointsPanel } from "../src/renderer/panels/CheckpointsPanel.tsx";
import { changesKey } from "../src/renderer/panels/changes-target.ts";
import { UsageScreen } from "../src/renderer/usage/UsageScreen.tsx";
import { ChatPanels } from "../src/renderer/shell/ChatPanels.tsx";
import { useUi } from "../src/renderer/state/ui.ts";
import { NewTeamSheet } from "../src/renderer/teams/NewTeamSheet.tsx";
import { ThreadPane } from "../src/renderer/teams/ThreadPane.tsx";
import { TeamView } from "../src/renderer/teams/TeamView.tsx";
import { useTeams } from "../src/renderer/state/teams.ts";
import { AccentPicker } from "../src/renderer/shell/AccentPicker.tsx";
import { paletteProblems, readPalette } from "../src/renderer/ui/palette-colors.ts";
import { CustomPalettes } from "../src/renderer/shell/CustomPalettes.tsx";
import { restoreAppearance, useAppearance } from "../src/renderer/state/appearance.ts";
import { AgentSettings } from "../src/renderer/shell/AgentSettings.tsx";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ChildHistory, ChildItem } from "../src/renderer/transcript/ChildHistory.tsx";
import { ItemView } from "../src/renderer/transcript/ItemView.tsx";
import { Markdown } from "../src/renderer/transcript/Markdown.tsx";
import { Composer, type ComposerHandle } from "../src/renderer/shell/Composer.tsx";
import { emptyDraft } from "../src/renderer/shell/composer-input.ts";
import { ComposerPicker } from "../src/renderer/shell/ComposerPicker.tsx";
import { modelChoices } from "../src/renderer/state/composer-adapters.ts";
import { SessionMenu } from "../src/renderer/shell/SessionMenu.tsx";
import { TitleBar } from "../src/renderer/shell/TitleBar.tsx";
import { SessionRow } from "../src/renderer/shell/SessionRow.tsx";
import { Sidebar } from "../src/renderer/shell/Sidebar.tsx";
import { ConversationBrowser } from "../src/renderer/shell/ConversationBrowser.tsx";
import { SchedulesScreen } from "../src/renderer/shell/SchedulesScreen.tsx";
import { SettingsSheet } from "../src/renderer/shell/SettingsSheet.tsx";
import { StartupFailure } from "../src/renderer/shell/StartupFailure.tsx";
import { Main } from "../src/renderer/shell/Main.tsx";
import { App } from "../src/renderer/App.tsx";
import { applyPage, bindSessionView, useSessionView } from "../src/renderer/state/session-view.ts";
import { useConnection } from "../src/renderer/state/connection.ts";
import { useWindowShortcuts } from "../src/renderer/state/shortcuts.ts";
import { draftStore, setDrafts } from "../src/renderer/state/composer-drafts.ts";
import { useWorkspace } from "../src/renderer/state/workspace.ts";
import { harnessBranding } from "../src/renderer/harness-presentation.ts";
import { Transcript, type TranscriptNavigation } from "../src/renderer/transcript/Transcript.tsx";
import { TranscriptActionsContext, type TranscriptActions } from "../src/renderer/transcript/actions.ts";
import { TranscriptIdContext, useTranscriptState } from "../src/renderer/state/transcript-state.ts";
import { Scroller } from "../src/renderer/transcript/Scroller.tsx";
import "@fontsource-variable/noto-sans/wght.css";
import "../src/renderer/ui/tokens.css";
import "../src/renderer/ui/palettes.css";
import "../src/renderer/ui/base.css";
import "../src/renderer/ui/primitives.css";
import "../src/renderer/ui/popover.css";
import "../src/renderer/transcript/transcript.css";
import "../src/renderer/panels/panels.css";
import "../src/renderer/shell/shell.css";
import "../src/renderer/teams/teams.css";

const settings = { mode: "ask", model: null, effort: null, planMode: false } as const;
const turnId = "turn";
const item = (id: string, fields: object) => Item.parse({ id, turnId, status: "completed", startedAt: 1, completedAt: 2, ...fields });
const prompt = item("prompt", { kind: "user_message", input: [{ type: "text", text: "Start" }] });
const tool = item("tool", { kind: "tool", name: "Bash", tool: "shell", title: "Tool", output: "output" });
const reasoning = item("think", { kind: "reasoning", text: "Checking" });
const nativeKey = (name: string) => (window as unknown as { pressKey(key: string): Promise<void> }).pressKey(name);
const button = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!;
const menuItem = (text: string) => [...document.querySelectorAll<HTMLButtonElement>(".menu-item")]
  .find(row => row.textContent?.trim() === text && !row.closest("[hidden], [inert]"));
const key = (key: string) => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
const check: (value: unknown, message: string) => asserts value = (value, message) => { if (!value) throw new Error(message); };
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function waitForUi(ready: () => boolean, message: string) {
  const deadline = performance.now() + 3_000;
  while (!ready()) {
    if (performance.now() >= deadline) throw new Error(message);
    await wait(10);
  }
}
/** Scroll as a reader does: an input event first, which ends any hold, then the scroll. */
const readerScroll = (port: HTMLElement, top: number) => {
  port.dispatchEvent(new WheelEvent("wheel", { deltaY: top - port.scrollTop, bubbles: true }));
  port.scrollTop = top;
  port.dispatchEvent(new Event("scroll"));
};
const renderTranscript = (render: (children: ReactNode) => void, view: SessionView) =>
  render(<Transcript view={view} transcriptId="fixture" sessionId="fixture" />);
const complete = (view: SessionView) => applySessionEvent(view,
  { type: "turn.completed", turnId, outcome: "completed", error: null, durationMs: 5000 });
const connect = (request: (method: string, params?: unknown) => unknown = () => undefined, editors: { label: string; path: string | null }[] = []) => {
  const off = () => () => {};
  useConnection.setState({ state: "open", client: { state: "open", on: off,
    request: async (method: string, params?: unknown) => method === "editors.list" ? editors : await request(method, params) ?? (["promptHistory.list", "session.search", "session.find", "session.queue.list"].includes(method) ? [] : undefined) } as unknown as TerretClient });
};

let fixtureHarnesses: Record<string, HarnessInfo>;

/** The title bar with the menu that App keeps for it and the sidebar. */
function SessionHeader(props: ComponentProps<typeof TitleBar>) {
  return <><TitleBar {...props} /><SessionMenu /></>;
}

function registerClaude() {
  useWorkspace.setState({ harnesses: [{ id: "claude", displayName: "Claude Code", sessionOptions: ["outputStyle"],
    goalPolicy: fixtureHarnesses.claude?.goalPolicy, nativeSettings: fixtureHarnesses.claude?.nativeSettings,
    terminalCommands: { interactive: [], login: [] }, capabilities: {
    presentation: fixtureHarnesses.claude?.capabilities.presentation,
    steer: false, fork: false, rewindConversation: false, rewindFiles: false, compact: false, planMode: true,
  } }] });
}

const catalog = HarnessCatalog.parse({ models: ["Old", "New"].map((label, i) => ({
  id: label, label, isDefault: !i, efforts: [{ id: "low", label: "Low" }, { id: "high", label: "High" }],
})), modes: [], defaultMode: "default", commands: [{ name: "goal", description: "Set goal", kind: "command" }] });
const probe = (signedIn = true) => HarnessProbe.parse({ installed: true, version: "1", path: null,
  team: { capable: true }, auth: { state: signedIn ? "signed-in" : "signed-out" } });
function draftWorkspace() {
  registerClaude();
  draftStore.setState({ launch: { harness: "claude", projectId: null } });
  useWorkspace.setState({ probesChecked: true, projects: [], sessions: {}, selectedSessionId: null,
    catalogs: { "claude|": { catalog } }, probes: { claude: probe() } });
}

function menuSession(id: string, harness = "claude", props: Partial<SessionSummary> = {}) {
  return SessionSummary.parse({ id, title: id, projectId: "p", cwd: "C:/repo", harness, status: "idle", settings, nativeId: null,
    pendingRequests: 0, createdAt: 1, updatedAt: 1, archived: false, ...props });
}

function menuWorkspace(selected: SessionSummary | null, ...others: SessionSummary[]) {
  draftWorkspace();
  const [claude] = useWorkspace.getState().harnesses;
  const capabilities = { ...claude!.capabilities, compact: true, resumeInTerminal: true };
  useWorkspace.setState({ harnesses: [{ ...claude!, capabilities }, { ...fixtureHarnesses.codex!, capabilities: { ...capabilities, presentation: fixtureHarnesses.codex?.capabilities.presentation } }],
    sessions: Object.fromEntries((selected ? [selected, ...others] : others).map(s => [s.id, s])),
    selectedSessionId: selected?.id ?? null, selectedRequestId: null, selectedTeamId: null });
}

const sessionMenu = () => button('.session-actions-popup:not([inert]) [role="menu"]');
const actionButton = (session: SessionSummary) => `.session-more[aria-label="Actions for ${session.title}"]`;
const sessionRow = (session: SessionSummary) => <SessionRow key={session.id} session={session} title={session.title}
  harness={session.harness} selected={useWorkspace.getState().selectedSessionId === session.id} />;
const commandApproval = (id: string, defaultToNo = false) => PendingRequest.parse({ id, defaultToNo, denialFeedback: true, kind: "command",
  turnId, itemId: null, command: id, cwd: null, choices: [{ id: "deny", label: "Deny" }] });
function edit(selector: string, value: string) {
  const el = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  el.focus();
  const prototype = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(el, value);
  flushSync(() => el.dispatchEvent(new Event("input", { bubbles: true })));
}
const draftComposer = <Composer target={{ kind: "new" }} onSend={async () => {}} onGoal={async () => useUi.getState().openPanel("goal")} onSettings={() => {}} />;
const click = (selector: string) => flushSync(() => {
  const target = button(selector);
  check(target, "Missing control " + selector);
  target.click();
});
const pickNew = () => {
  click('[title="Model and effort"]');
  flushSync(() => menuItem("New")!.click());
};

async function referenceJump(render: (children: ReactNode) => void) {
  connect(method => method === "team.readThread" ? [1, 2].map(number => ({ number, text: "Post " + number,
    kind: "post", sender: { kind: "user" }, refs: number === 2 ? ["#1"] : [] })) : undefined);
  render(<ThreadPane team={{ id: "team", members: [] } as unknown as TeamDetail}
    thread={{ name: "review", closed: true } as TeamThread} decisions={[]} draft="" change={() => {}}
    openThread={() => {}} openDecision={() => {}} openFile={() => {}} composerRef={{ current: null }} />);
  await wait(30);
  click(".post-reply-header");
  const post = button("#post-1");
  check(document.activeElement === post, "Message reference did not focus its target");
  check(!post.getAnimations().length, "Reduced motion animated a message reference");
}

async function run(commandItem: Item, harnesses: Record<string, HarnessInfo>) {
  // The test preload only exposes pressKey. Settings and Sidebar also read the desktop bridge.
  Object.assign(window, { terret: { updates: { getState: async () => undefined, onStateChanged: () => () => {} } } });
  fixtureHarnesses = harnesses;
  const results: Record<string, string | null> = {};
  const test = async (name: string, exercise: (render: (children: ReactNode) => void) => void | Promise<void>) => {
    const root = createRoot(document.getElementById("root")!);
    const render = (children: ReactNode) => flushSync(() => root.render(children));
    try { await exercise(render); results[name] = null; }
    catch (error) { results[name] = String(error); }
    finally { root.unmount(); useConnection.setState({ client: undefined }); useTranscriptState.setState({ chats: {} }); }
  };


  await test("shared notes can be edited without native files and proposals require approval", async render => {
    draftWorkspace();
    const session = menuSession("project", "other");
    const note = { category: "Project", title: "Keyboard navigation", body: "Restore focus to the field that opened the sheet." };
    const writes: unknown[] = [];
    connect((method, params) => {
      if (method === "memory.list") return { entries: [{ id: "one", ...note }], invalid: [] };
      if (method === "memory.read") return { id: "one", version: "first", ...note };
      if (method === "memory.save" || method === "memory.review") { writes.push(params); return { conflict: null }; }
      throw new Error(method);
    });
    useConnection.setState({ settings: defaultSettings() });
    render(<InstructionSheet client={useConnection.getState().client!} session={session} onClose={() => {}} />);
    await waitForUi(() => !!button(".shared-memory .instruction-file"), "Missing shared note");
    click(".shared-memory .instruction-file");
    await waitForUi(() => !!button(".shared-note textarea"), "Missing note editor");
    edit(".shared-note textarea", "Restore focus on close.");
    await nativeKey("Tab");
    check(document.activeElement?.textContent === "Delete…", "Note editor lost keyboard focus");
    click(".shared-memory .btn-filled");
    await wait(25);
    check(JSON.stringify(writes).includes("Restore focus on close."), "Missing edited body");
    const card = item("change", { kind: "memory_change", projectId: "p", state: "pending",
      change: { id: "08da92ec-c77e-4725-9bba-3dc21601da07", before: null, after: note } });
    if (card.kind !== "memory_change") throw new Error("Missing proposal");
    render(<MemoryProposal item={card} sessionId={session.id} />);
    check(writes.length === 1, "Proposal saved automatically");
    click(".team-suggestion .btn-filled");
    await wait(15);
    check(JSON.stringify(writes).includes('"accept"'), "Approval was not sent");
  });

  await test("project files restore keyboard selection and scripts require an explicit save", async render => {
    draftWorkspace();
    const project = { id: "p", path: "C:/browse", name: "Folder", createdAt: 1, pinned: true, hidden: false };
    useWorkspace.setState({ projects: [project] });
    draftStore.setState({ launch: { harness: "claude", projectId: project.id } });
    let saved = "";
    connect((method, params) => {
      if (method === "files.list") {
        const request = params as ParamsOf<"files.list">;
        check("projectId" in request.root && request.root.projectId === project.id, "Missing project root");
        return { entries: request.directory ? [{ path: "src/file.ts", directory: false }] : [{ path: "src", directory: true }], truncated: false };
      }
      if (method === "files.read") return { path: "src/file.ts", first: 1, lines: ["sample"], total: 1, notice: "" };
      if (method === "project.scripts") return { saved: {}, suggested: { dev: "npm run dev", test: "npm test" } };
      if (method === "project.setScripts") saved = (params as ParamsOf<"project.setScripts">).scripts.dev ?? "";
    });
    const before = document.documentElement.dataset.theme;
    try {
      render(<FileBrowser />);
      await waitForUi(() => !!document.querySelector('.file-list [data-path="src"]'), "Project folder missing");
      click('.file-list [data-path="src"]');
      await waitForUi(() => !!document.querySelector('.file-list [data-path="src/file.ts"]'), "Project file missing");
      click('.file-list [data-path="src/file.ts"]');
      await waitForUi(() => !!document.querySelector(".file-source")?.textContent?.includes("sample"), "File preview missing");
      click("#root > button");
      await waitForUi(() => document.activeElement?.getAttribute("data-path") === "src/file.ts", "Focus did not return to the file");
      for (const theme of ["light", "dark"]) {
        document.documentElement.dataset.theme = theme;
        const row = document.querySelector(".file-list button")!;
        check(row.getBoundingClientRect().height >= 24, "File row collapsed in " + theme);
      }
      render(<ScriptsSheet projectId={project.id} close={() => {}} />);
      await waitForUi(() => !!document.querySelector(".script-command button"), "Command suggestion missing");
      const fields = [...document.querySelectorAll<HTMLInputElement>(".script-command input")];
      const sheet = button(".sheet").getBoundingClientRect();
      const aligned = () => fields.length === 3 && fields.every(field => {
        const rect = field.getBoundingClientRect();
        return rect.width === fields[0]!.getBoundingClientRect().width && Math.abs(rect.left + rect.right - sheet.left - sheet.right) < 1;
      });
      check(aligned(), "Project commands are not centered with mixed suggestions");
      click(".script-command button");
      check(aligned() && document.activeElement === fields[0], "Accepting a suggestion shifted the fields or lost focus");
      check(!saved, "Suggestion saved automatically");
      click("dialog .btn-filled");
      await waitForUi(() => saved === "npm run dev", "Script not saved");
    } finally { document.documentElement.dataset.theme = before; draftWorkspace(); }
  });

  await test("Git actions display the reviewed destination and require confirmation", async render => {
    const calls: string[] = [];
    connect(method => {
      calls.push(method);
      if (method === "git.pullRequest") return { repository: "sample/repo", title: "Changes", base: "main", body: "First\nSecond\nThird", existing: null };
      return { branch: "feature", head: "a".repeat(40), remotes: ["origin"], remote: "origin", destination: "feature",
        targetId: "id", ahead: 1, behind: 0, tracks: true, published: false, github: true };
    });
    render(<GitActions session={menuSession("git")} revision={0} changed={() => {}} />);
    await wait(20);
    click(".git-row button");
    const push = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(el => el.textContent?.includes("Push"));
    check(push, "Missing push action");
    flushSync(() => push.click());
    check(document.querySelector("dialog")?.textContent?.includes("origin/feature") && !calls.includes("git.push"), "Missing confirmation");
    click("dialog .btn-filled");
    await wait(20);
    check(calls.filter(c => c === "git.push").length === 1, "Expected a single push request");
    click(".git-row button");
    flushSync(() => menuItem("Create pull request…")!.click());
    await wait(20);
    const body = document.querySelector<HTMLTextAreaElement>("dialog textarea")!;
    check(body.clientHeight >= body.scrollHeight && body.clientHeight > button("dialog input").clientHeight * 2,
      "Pull request description collapsed to one line");
    check(document.querySelector<HTMLInputElement>('dialog [role="switch"]')?.checked, "Draft should be on by default");
  });

  await test("HTML export preserves formatted messages without active or remote content", render => {
    for (const plainText of [true, false]) {
      render(<ConversationReuseSheet key={String(plainText)} action="export" sessionId="s" plainText={plainText} close={() => {}} />);
      const formats = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Format"] [role="radio"]')];
      check(formats.length === (plainText ? 3 : 2) && formats[0]?.textContent === (plainText ? "Plain text" : "Markdown") &&
        formats[0].ariaChecked === "true", "Wrong export formats or default");
      flushSync(() => formats.at(-1)!.click());
      check(button("dialog .sheet-actions button").textContent === "Copy HTML", "HTML option did not update the copy action");
    }
    const html = conversationHtml("# First\n\n**café**\n\n    <activity>\n\n<script>alert(1)</script>\n\n![abc](https://example.org/image)\n\n[local](file:///test)\n\n[bad](javascript:alert)\n\n## Last");
    const doc = new DOMParser().parseFromString(html, "text/html");
    check(doc.querySelector("strong")?.textContent === "café" && doc.querySelector("pre")?.textContent?.includes("<activity>") === true &&
      doc.querySelector("h2")?.textContent === "Last", "formatted text missing");
    check(!doc.querySelector("script,img,iframe,[src],[href]") && html.includes("default-src 'none'"), "active content in export");
  });

  await test("approval buttons preserve the offered option IDs", async render => {
    const ids = ["allow", "deny", "cancel", "only-once"];
    const request = PendingRequest.parse({ kind: "tool", id: "tool", turnId, itemId: null, name: "lookup", title: "Lookup",
      input: { query: "needle" }, reason: "Find text", defaultToNo: true, choices: ids.map(id => ({ id, label: id })) });
    const sent: string[] = [];
    render(<RequestCard request={request} queued={0} onRespond={async r => { if (r.kind === "approval_choice") sent.push(r.id); }} />);
    check(button(".request-command").textContent?.includes("needle") && button(".request-reason").textContent === "Find text", "Missing tool details");
    for (const button of document.querySelectorAll<HTMLButtonElement>(".approval-actions button")) {
      button.click();
      await wait(20);
    }
    check(sent.join() === ids.join(), "A choice was converted to a decision");
  });

  await test("approval and question failures stay visible with their input intact", async render => {
    const approval = commandApproval("approval", true);
    const question = PendingRequest.parse({ id: "question", kind: "question", turnId, itemId: null,
      questions: [{ id: "choice", header: "", question: "Which target?", options: [{ label: "Preset" }], allowOther: true }] });
    const response = Promise.withResolvers<void>();
    let attempts = 0;
    render(<RequestCard request={approval} queued={0} onRespond={() => ++attempts === 1 ? response.promise : Promise.resolve()} />);
    click(".approval-actions button");
    check(button(".approval-actions button").disabled, "Submitting did not disable the approval");
    response.reject(new Error("Request expired"));
    await wait(20);
    check(button(".request-card [role=alert]")?.textContent === "Request expired", "Approval error was hidden");
    click(".approval-actions button");
    await wait(20);
    check(attempts === 2 && !button(".request-card [role=alert]"), "Retry did not clear the old error");

    const sent: unknown[] = [];
    render(<RequestCard key="question" request={question} queued={0} onRespond={async answer => {
      sent.push(answer);
      throw new Error("Disconnected");
    }} />);
    const field = '.question-other input[type="text"]';
    click('.question-option input[type="radio"]');
    edit(field, "Custom");
    const options = [...document.querySelectorAll<HTMLInputElement>('fieldset input[type="radio"]')];
    check(!options[0]?.checked && options[1]?.checked, "Typing Other left the preset selected");
    click('.request-card button[type="submit"]');
    await wait(20);
    check(JSON.stringify(sent) === '[{"kind":"answers","answers":{"choice":["Custom"]}}]', "Question submitted conflicting choices");
    check(document.querySelector<HTMLInputElement>(field)?.value === "Custom" &&
      button(".request-card [role=alert]")?.textContent === "Disconnected", "Question lost its input or error");
    click('.question-option input[type="radio"]');
    click('.request-card button[type="submit"]');
    await wait(20);
    check(JSON.stringify(sent.at(-1)) === '{"kind":"answers","answers":{"choice":["Preset"]}}', "Selecting a preset still sent the Other answer");
  });

  await test("the visible delegated request is announced even after another command approval", async render => {
    const draw = (id?: string, source?: string) => render(<>
      <TranscriptActivity view={emptyView(settings)} displayedRequest={id ? { id, kind: "command", source } : undefined} />
      {id && <RequestCard key={id} request={commandApproval(id)} queued={0} onRespond={async () => {}}
        source={source ? { title: source, harness: "codex", open() {} } : undefined} />}
    </>);
    draw(); draw("one");
    await wait(20);
    const live = () => button('[aria-live="polite"]').textContent;
    const first = live();
    check(first?.includes("run a command"), "The visible approval was not announced");
    draw("two");
    await wait(20);
    check(live() !== first, "Successive approvals had the same announcement");
    draw("three", "Worker");
    await wait(20);
    check(live()?.includes("Worker"), "Delegated request omitted its source");
  });

  await test("command menus name and focus an item, fit the window and let Tab leave", async render => {
    render(<div style={{ position: "fixed", bottom: 0, right: 0 }}>
      <Popover side="bottom" width={290} trigger={({ open, toggle }) =>
        <Button aria-expanded={open} aria-haspopup="menu" onClick={toggle}>Actions</Button>}>
        {() => <Menu role="menu" items={Array.from({ length: 30 }, (_, n) => ({ id: String(n), label: "Command " + n }))}
          onSelect={() => {}} />}
      </Popover>
      <Button id="after-menu">After</Button>
    </div>);
    const trigger = button('[aria-haspopup="menu"]');
    trigger.focus();
    await nativeKey("Enter");
    await wait(250);
    const menu = button('[role="menu"]');
    const item = document.getElementById(menu.getAttribute("aria-activedescendant")!);
    check(document.activeElement === menu && menu.getAttribute("aria-label") === "Actions" && item?.textContent === "Command 0",
      "Command menu opened without a named active item");
    check(getComputedStyle(item!).outlineStyle === "solid" && getComputedStyle(menu).outlineStyle === "none", "Menu should show one focus ring");
    const surface = menu.closest(".popover")!;
    const bounds = surface.getBoundingClientRect();
    check(bounds.left >= 0 && bounds.right <= innerWidth && bounds.top >= 0 && bounds.bottom <= innerHeight &&
      surface.scrollHeight > surface.clientHeight, "Tall menu overflowed instead of scrolling inside the window");
    await nativeKey("Tab");
    await wait(240);
    check(document.activeElement === button("#after-menu") && !document.querySelector(".popover:popover-open"), "Tab did not leave and dismiss the menu");
  });

  await test("collapsed prompts remove hidden controls and restore the disclosure focus", render => {
    const long = item("long", { kind: "user_message", input: [{ type: "text",
      text: "First paragraph. ".repeat(90) + "\n\n[Hidden link](https://example.test)\n\n~~~\ncode\n~~~" }] });
    render(<ItemView item={long} />);
    const more = button(".user-more");
    check(!!button(".user-preview") && !button(".user-content a") && !button('[aria-label="Wrap code"]'), "Collapsed prompt left interactive content mounted");
    click(".user-more");
    check(button(".user-content a") && button('[aria-label="Wrap code"]'), "Expanded prompt lost interactive content");
    button(".user-content a").focus();
    click(".user-more");
    check(document.activeElement === more && !button(".user-content a"), "Collapse did not return focus to the disclosure");
  });

  await test("revision refresh keeps the selection and does not fetch an obsolete patch", async render => {
    let files = ["one", "two"];
    const reads: (string | undefined)[] = [];
    connect((method, args) => {
      if (method !== "team.revisionDiff") return;
      const file = (args as ParamsOf<"team.revisionDiff">).file;
      reads.push(file);
      const entry = (path: string) => ({ path, movePath: null, kind: "add", diff: "+" + path });
      return file ? { change: entry(file) } : { files: files.map(entry) };
    });
    const draw = (refresh: number) => render(<RevisionFiles teamId="team" id="revision" refresh={refresh} layout="unified" />);
    draw(0); await wait(20);
    check(reads.length === 1 && !button(".review-diff"), "Revision eagerly fetched a patch");
    click('.changes-list .change-heading:nth-child(2) button');
    await wait(20);
    draw(1); await wait(20);
    check(button('[aria-pressed="true"]')?.textContent?.includes("two") && reads.filter(path => path === "two").length === 2,
      "Revision refresh changed the selected file");
    files = ["one"];
    draw(2); await wait(20);
    check(!button('[aria-pressed="true"]') && !button(".review-diff") && reads.at(-1) === undefined &&
      reads.filter(path => path === "two").length === 2, "Revision refreshed a removed file");
  });

  await test("context usage never borrows the previous session's reading", async render => {
    const prior = useSessionView.getState();
    const view = { ...emptyView(settings), usage: { contextTokens: 50, contextWindow: 100, cost: { amount: 1, currency: "USD" } } };
    try {
      useSessionView.setState({ sessionId: "a", view });
      const draw = (sessionId: string) => render(<ContextUsagePopover sessionId={sessionId} harness="codex" />);
      draw("a");
      check(button(".titlebar-context").ariaLabel === "Context usage " + new Intl.NumberFormat(undefined, { style: "percent" }).format(0.5), "First session's reading was missing");
      click(".titlebar-context"); await wait(15);
      check(button(".context-usage")?.textContent?.includes("1 USD"), "The reported cost was missing");
      draw("b");
      check(button(".titlebar-context").ariaLabel === "Context usage", "New session displayed the previous reading");
    } finally { useSessionView.setState(prior, true); }
  });

  await test("team restore preserves selected files while a new turn runs", async render => {
    connect(method => method === "session.checkpointPaths" ? ["one", "two"] : undefined);
    const draw = (turnRunning: boolean) => render(<RestoreFilesAction sessionId="team" turnId={turnId} turnRunning={turnRunning} />);
    draw(false);
    click("button.btn");
    await wait(20);
    click('input[type="checkbox"]');
    draw(true);
    check(!!button("dialog[open]") && !document.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked,
      "A new turn closed restore or reset the selection");
    check(button("dialog .sheet-actions button:last-child").disabled, "Restore could run during a turn");
    draw(false);
    check(!button("dialog .sheet-actions button:last-child").disabled &&
      !document.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked, "The restored sheet lost its selection");
  });

  await test("both MCP views share status and open actions in the server inspector", async render => {
    let reads = 0;
    let changes = 0;
    const pending = Promise.withResolvers<void>();
    connect((method) => {
      if (method === "session.mcpStatus") {
        reads++;
        return [{ name: "Calendar", status: "failed", tools: 1, enabled: true, reconnect: "all", detail: "Access expired" }];
      }
      if (method === "session.mcpToggle") { changes++; return pending.promise; }
      if (method === "mcp.inspect") return { tools: [{ name: "events" }] };
    });
    render(<>{["first", "second"].map(id => <div key={id} id={id}>
      <McpSection sessionId="shared" harness="codex" sessionStatus="working" />
    </div>)}</>);
    await wait(20);
    check(reads === 1 && button("#first .mcp-row") && button("#second .mcp-row"), "MCP views made independent status reads");
    check(!button("#first .mcp-row .btn"), "MCP row contained multiple action controls");
    click("#first .mcp-row"); click("#second .mcp-row");
    await wait(20);
    const toggle = (id: string) => [...document.querySelectorAll<HTMLButtonElement>("#" + id + " button")].find(b => b.textContent === "Turn off")!;
    check(button("#first [role=alert]")?.textContent === "Access expired" && button("#first").textContent!.includes("events") &&
      button("#first").textContent!.includes("Reload all MCP servers"), "Inspector lost the recovery details or inventory");
    flushSync(() => toggle("first").click());
    await wait(10);
    check(toggle("second").disabled && changes === 1, "MCP views did not share their operation lock");
    pending.resolve();
    await wait(20);
    check(reads === 2, "MCP operation did not refresh both views once");
  });

  await test("choice popup hover leaves keyboard selection on the named choice and Tab dismisses", async render => {
    let chosen: string | undefined;
    render(<><Popover trigger={({ toggle }) => <Button onClick={toggle}>Choose layout</Button>}>
      {close => <Menu header="Layout" items={[{ id: "one", label: "Unified", selected: true }, { id: "two", label: "Split" }]}
        onSelect={id => { chosen = id; close(); }} />}
      </Popover><Button id="after-layout">After</Button></>);
    click(".popover-anchor button");
    const list = button('[role="listbox"][aria-label="Layout"]');
    const hover = list.querySelectorAll('[role="option"]')[1]!;
    flushSync(() => hover.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
    flushSync(() => key("Enter"));
    check(chosen === "one", "Pointer hover changed the keyboard choice");
    click(".popover-anchor button");
    await nativeKey("Tab");
    check(document.activeElement === button("#after-layout") && !button(".popover:popover-open"), "Tab did not dismiss the listbox");
  });

  await test("guardian retry keeps the confirmation available after a failure", async render => {
    let attempts = 0;
    const notice = (state: "available" | "used") => ({ kind: "notice" as const, level: "warning" as const, text: "Command blocked",
      guardianRetry: { actionId: "retry", state, cwd: "C:/test" } });
    const draw = (consumed: boolean) => render(<TranscriptActionsContext.Provider value={{
      async retryGuardianDenial() { if (++attempts === 1) throw new Error("Disconnected"); },
    }}><ChildItem item={item("guardian", notice(consumed ? "used" : "available"))} /></TranscriptActionsContext.Provider>);
    draw(false);
    click(".item-notice button");
    click("dialog .btn-filled");
    await wait(20);
    check(button("dialog [role=alert]")?.textContent === "Disconnected" && !button("dialog .btn-filled").disabled, "Retry failure closed or disabled the confirmation");
    click("dialog .btn-filled");
    await wait(20);
    check(attempts === 2 && !button("dialog[open]") && button(".item-notice button"), "The user could not retry");
    draw(true);
    check(!button(".item-notice button"), "The consumed retry still had an action");
  });

  await test("the plan Copy action sends the exact Markdown to the clipboard", render => {
    const original = navigator.clipboard.writeText;
    const source = "# Plan\r\n\r\nKeep **formatting**.\r\n";
    let copied = "";
    navigator.clipboard.writeText = async value => { copied = value; };
    try {
      render(<PlanActions markdown={source} />);
      click(".request-actions button");
      check(copied === source, "The plan Copy button altered its source");
    } finally { navigator.clipboard.writeText = original; }
  });

  await test("MCP configuration refreshes both views and failed reconnect stops polling", async render => {
    const session = menuSession("mcp-config");
    menuWorkspace(session);
    let receive: ((event: { harness: string }) => void) | undefined;
    let reads = 0, name = "Old";
    const original = useConnection.getState();
    const client = { on(event: string, handler: typeof receive) { if (event === "harness.changed") receive = handler; return () => {}; },
      async request(method: string) {
        if (method === "session.mcpStatus") { reads++; return [{ name, status: "failed", reconnect: "all" }]; }
        if (method === "mcp.inspect") return { tools: [] };
      },
    } as unknown as TerretClient;
    useConnection.setState({ client, state: "open" });
    try {
      render(<>{["left", "right"].map(id => <div key={id} id={id}>
        <McpSection sessionId={session.id} sessionStatus="working" />
      </div>)}</>);
      await wait(20);
      check(reads === 1, "Initial MCP read was duplicated");
      name = "Updated";
      receive?.({ harness: session.harness });
      await wait(20);
      check(Number(reads) === 2 && button("#left .mcp-name")?.textContent === name && button("#right .mcp-name")?.textContent === name,
        "Configuration notification did not refresh both views together");
      click("#left .mcp-row");
      const reconnect = [...document.querySelectorAll<HTMLButtonElement>("#left button")].find(control => control.textContent === "Reload all MCP servers")!;
      const setTimer = window.setTimeout;
      let polls = 0;
      window.setTimeout = (handler, delay, ...args) => {
        if (delay === 2000) polls++;
        return setTimer(handler, delay, ...args);
      };
      try {
        flushSync(() => reconnect.click());
        await wait(20);
        check(Number(reads) === 3 && !polls, "A failed reconnect continued reading after its final refresh");
      } finally { window.setTimeout = setTimer; }
    } finally { render(null); useConnection.setState(original, true); }
  });

  await test("F6 cycles visible panes in both directions from text and terminal controls", render => {
    function Panes({ sidebar }: { sidebar: boolean }) {
      useWindowShortcuts({ nextPane: () => focusPane(1), previousPane: () => focusPane(-1) }, true);
      return <>
        {sidebar && <nav className="sidebar"><button className="session-row" aria-current="true" /></nav>}
        <div className="app-body">
          <main className="content">
            <div className="transcript-focus"><div className="transcript" tabIndex={0} /></div>
            <div className="composer"><textarea className="composer-input" /></div>
          </main>
          <aside className="panel"><button className="panel-tab" aria-selected="true" /><textarea className="xterm-helper-textarea" /></aside>
        </div>
      </>;
    }
    render(<Panes sidebar />);
    button(".xterm-helper-textarea").focus();
    for (const selector of [".session-row", ".transcript", ".composer-input", ".panel-tab"]) {
      key("F6");
      check(document.activeElement === button(selector), "F6 skipped " + selector);
    }
    render(<Panes sidebar={false} />);
    for (const selector of [".composer-input", ".transcript", ".panel-tab"]) {
      document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "F6", shiftKey: true, bubbles: true, cancelable: true }));
      check(document.activeElement === button(selector), "Shift+F6 skipped " + selector);
    }
  });

  await test("MCP server editor keeps partial results, retries only failures and restores focus", async render => {
    const agents = Object.values(fixtureHarnesses).filter(h => h.capabilities.presentation?.mcp?.transports.includes("http"));
    const [first, second] = agents;
    check(first && second, "Expected two compatible agents");
    const before = useWorkspace.getState().harnesses;
    const writes: string[] = [];
    try {
      useWorkspace.setState({ harnesses: agents });
      connect((method, args) => {
        if (method === "mcp.config") return { rows: [], scopes: ["user"] };
        if (method === "mcp.change") {
          const { harness } = args as ParamsOf<"mcp.change">;
          writes.push(harness);
          if (harness === second.id && writes.length === 2) throw Error("Unavailable");
          return { message: "Added" };
        }
      });
      render(<McpSettings harness={first.id} manager={{ agents, revision: 0, refresh() {} }} />);
      await waitForUi(() => !!button('[aria-label^="Add server for"]'), "Missing add action");
      const trigger = button('[aria-label^="Add server for"]');
      trigger.focus();
      flushSync(() => trigger.click());
      await waitForUi(() => !!button(".mcp-destination input:not(:disabled)"), "Missing second destination");
      check(document.activeElement?.closest("dialog:modal"), "Focus stayed outside the editor");
      for (const agent of agents) {
        const row = [...document.querySelectorAll(".mcp-destination label")].find(el => el.textContent === agent.displayName);
        check(row?.querySelector(".harness-logo"), "A destination lost its name or icon");
      }
      edit('[aria-label="Server name"]', "docs");
      edit('[aria-label="Endpoint"]', "https://docs.example.invalid");
      click(".mcp-destination input:not(:disabled)");
      click(".mcp-editor .btn-filled");
      await waitForUi(() => button(".mcp-editor .btn-filled")?.textContent === "Retry failed", "Missing retry");
      check(document.querySelectorAll(".mcp-editor [role=status]").length === 2, "Missing per-agent outcomes");
      click(".mcp-editor .btn-filled");
      await waitForUi(() => !button(".mcp-editor"), "Editor stayed open after retry");
      check(writes.join() === [first.id, second.id, second.id].join(), "Replayed a completed write");
      check(document.activeElement === trigger, "Focus did not return to the add action");
    } finally { useWorkspace.setState({ harnesses: before }); }
  });

  await test("destructive confirmations default to Cancel and restore invoking focus", async render => {
    let writes = 0;
    const session = menuSession("demo", "codex");
    menuWorkspace(session);
    useWorkspace.setState({ harnesses: [fixtureHarnesses.codex!] });
    connect((method, args) => {
      if (method === "presets.list") return { version: "v1", presets: [{ slot: 1, input: "Example" }] };
      if (method === "extensions.list") return { rows: [{ id: "one", name: "A", scope: "user", enabled: true, details: true, toggle: true }],
        marketplaces: [{ name: "Demo", editable: true }] };
      if (method === "extensions.agentRead") return { version: "v1", text: "Example" };
      if (method === "extensions.inspect") return { details: [], options: [] };
      if (method === "mcp.config") return { rows: [{ name: "Example", scope: "user", transport: "http", credentialsSet: false, version: "v1", editable: true }], scopes: [] };
      if (method === "hooks.list") return { rows: [{ id: "one", event: "Stop", editable: true, enabled: true }], notices: [], types: [], runs: [] };
      if (method === "memory.list") return { entries: [], invalid: [] };
      if (method === "instructions.list") return [{ id: "doc", scope: "user", path: "Notes", edit: {} }];
      if (method === "instructions.read") return { version: "v1", text: "Example" };
      if (method === "session.memory" && (args as ParamsOf<"session.memory">).action.kind === "status") return { canReset: true, consolidatedThreads: 1 };
      writes++;
    });
    const press = (label: string) => {
      const trigger = [...document.querySelectorAll("button")].find(b => b.textContent === label)!;
      check(trigger, "Missing " + label);
      trigger.focus();
      flushSync(() => trigger.click());
      return trigger;
    };
    const cancel = (label: string, title: string) => {
      const trigger = press(label);
      const dialog = document.activeElement?.closest("dialog");
      check(dialog?.matches(":modal") && dialog.ariaLabel?.includes(title) && dialog.querySelector(".sheet-actions .btn-destructive"),
        "Missing confirmation for " + title);
      check(document.activeElement?.textContent === "Cancel", "Unsafe initial focus for " + title);
      flushSync(() => (document.activeElement as HTMLButtonElement).click());
      check(document.activeElement === trigger && !writes, "Cancel lost focus or performed " + title);
    };
    render(<HandoffBackupActions sessionId="demo" backup={{ id: "one", path: "C:/backup" }} />);
    cancel("Discard…", "Discard backup");
    render(<Presets harness="codex" />); await wait(15);
    cancel("Delete…", "Delete preset");
    render(<Extensions harness="codex" kind="plugins" cwd="C:/repo" close={() => {}} />); await wait(15);
    cancel("Remove…", "marketplace");
    press("Details"); await wait(15);
    cancel("Remove…", "plugin");
    render(<AgentDefinition harness="codex" row={{ id: "review", name: "Review", scope: "user", agentFile: "review.toml" }} close={() => {}} />);
    await wait(15);
    cancel("Delete…", "review.toml");
    render(<McpSettings harness="codex" />); await wait(15);
    cancel("Remove…", "configuration");
    render(<HooksSettings harness="codex" sessionId="demo" close={() => {}} />); await wait(15);
    press("Inspect");
    cancel("Remove…", "hook");
    render(<InstructionSheet client={useConnection.getState().client!} session={session} onClose={() => {}} />); await wait(15);
    cancel("Reset memories…", "Reset memories");
    click(".instruction-file"); await wait(15);
    edit(".instruction-editor", "Draft");
    cancel("Back to files", "Discard");
    check(button(".instruction-editor").value === "Draft", "Canceled discard lost edits");

    const bridge = window.terret;
    const installs: boolean[] = [];
    try {
      window.terret = { ...bridge, updates: { ...bridge.updates, getState: async () => ({
        phase: "downloaded", current: "1", downloaded: "2", available: "3", canInstall: true, work: { turns: 1, teams: 0, terminals: 0 },
      }), install: async stop => { installs.push(stop); } } };
      render(<UpdateSettings policies={defaultSettings().updates} save={async () => true} onTerminal={() => {}} beforeInstall={async () => true} />); await wait(15);
      check(document.activeElement?.textContent === "Cancel" && button("dialog").textContent?.includes("1 agent turn"), "Missing running work alert");
      press("Cancel");
      check(!installs.length && !button("dialog"), "Cancel attempted to install");
      check(document.body.innerText.includes("Terret 2 is ready") && document.body.innerText.includes("Latest available 3"),
        "A newer release hid the staged installer");
      press("Restart and install"); await wait(15);
      press("Stop work and install"); await wait(15);
      check(installs.join() === "false,true" && !button("dialog"), "Update did not wait for explicit permission to stop work");
    } finally { window.terret = bridge; }
  });

  await test("CLI updates confirm new work, restore focus and leave manual checks available", async render => {
    const previous = useConnection.getState(), workspace = useWorkspace.getState(), ui = useUi.getState();
    const agent = fixtureHarnesses.codex!;
    const preview = { target: agent.id, path: "C:/fixture/agent.exe", version: "1.0.0", selection: "checked",
      work: [{ sessionId: "solo", title: "Solo chat" }] };
    const calls: ParamsOf<"terminal.open">[] = [];
    let checked = false, opened = false;
    const settings = defaultSettings();
    const changes: SettingsPatch[] = [];
    connect((method, params) => {
      if (method === "updates.check") checked = true;
      if (method === "updates.preflight") return preview;
      if (method === "terminal.open") {
        calls.push(params as ParamsOf<"terminal.open">);
        if (calls.length === 1) throw new RpcError(409, "Review", { ...preview, work: [...preview.work,
          { sessionId: "member", title: "Team chat", team: { id: "team", name: "Crew", displayName: "Scout" } }] });
        return { terminalId: "test" };
      }
    });
    useWorkspace.setState({ harnesses: [agent] });
    useConnection.setState({ settings, server: { ...previous.server!, dataDir: "C:/fixture" }, updates: [{
      id: agent.id, kind: "harness", current: preview.version, installed: true, testedVersion: "1.1.0", comparison: "older",
      status: "available", latest: "1.2.0", latestBeyondTested: true, policy: "off", action: { kind: "open-cli" },
    }] });
    const press = (text: string) => flushSync(() => [...document.querySelectorAll("button")].find(b => b.textContent === text)!.click());
    try {
      render(<UpdateSettings policies={{ app: "off", harnesses: { [agent.id]: "off" } }}
        save={async patch => { changes.push(patch); return true; }} onTerminal={() => { opened = true; }} beforeInstall={async () => true} />);
      await wait(20);
      check(document.body.innerText.includes("Older than tested") && document.body.innerText.includes("Newer than tested"),
        "Missing tested release context");
      check(document.body.innerText.includes("starts the updater in Terret’s terminal"), "Missing CLI launch guidance");
      const label = getComputedStyle(button(".update-row")).color;
      check(getComputedStyle(button(".update-row h4")).color === label && getComputedStyle(button(".update-row .harness-logo")).fill === label,
        "The agent name and monochrome logo must follow the theme text color");
      press("Check"); await wait(15);
      check(checked, "Off prevented a manual check");
      click(".update-policy input");
      check(changes[0]?.updates?.harnesses?.[agent.id] === "notify", "Switch did not update the selected policy");
      const opener = button(".update-row .btn-gray");
      opener.focus();
      press("Update in CLI"); await wait(20);
      check(document.activeElement?.textContent === "Cancel", "Cancel did not receive focus");
      press("Cancel"); await wait(20);
      check(!calls.length && !button("dialog") && document.activeElement === opener, "Cancel launched a command or lost focus");
      press("Update in CLI"); await wait(20); press("Continue"); await wait(20);
      check(button("dialog").textContent?.includes("Crew · Scout") && !opened, "New work was not confirmed");
      press("Continue"); await wait(20);
      const launch = calls.at(-1)?.launch;
      check(opened && launch?.purpose === "update" && launch.confirmed[1]?.teamId === "team" && !calls.at(-1)?.command,
        "Missing team confirmation or unexpected command");
    } finally {
      render(null);
      useConnection.setState(previous, true);
      useWorkspace.setState(workspace, true);
      useUi.setState(ui, true);
    }
  });

  await test("native sheets trap focus and preserve the original invoker when dismissed", async render => {
    function DialogScene({ busy }: { busy: boolean }) {
      const [open, show] = useState(false);
      return <><Button id="sheet-opener" onClick={() => show(true)}>Open</Button>
        {open && <Sheet title="Preview" busy={busy} onClose={() => show(false)}>
          <FormRow label="New path" help="Used in the new folder"><input /></FormRow>
          <PrivatePath path="C:/Users/Private Account/project" />
        </Sheet>}
      </>;
    }
    render(<DialogScene busy />);
    const trigger = button("#sheet-opener");
    trigger.focus(); click("#sheet-opener");
    check(button("dialog").matches(":modal"), "Sheet did not open as a modal dialog");
    trigger.focus();
    check(document.activeElement?.closest("dialog"), "Background accepted focus under a modal");
    await nativeKey("Escape");
    check(button("dialog").matches("[open]"), "Escape bypassed the pending sheet guard");
    const field = document.querySelector<HTMLInputElement>("dialog .form-row input")!;
    const label = document.querySelector<HTMLLabelElement>("dialog .form-row label")!;
    check(label.control === field && field.getAttribute("aria-describedby") && !button("dialog").innerHTML.includes("Private Account"),
      "The label, help, or private path was exposed incorrectly");
    label.click();
    check(document.activeElement === field, "Visible label did not focus its control");
    const reveal = Array.from(document.querySelectorAll<HTMLButtonElement>("dialog button")).find(control => control.textContent?.startsWith("Show full path"))!;
    flushSync(() => reveal.click());
    click('dialog [role="group"][aria-label="Show full path confirmation"] button:last-child');
    check(button("dialog").textContent?.includes("Private Account"), "Confirmation did not reveal the full path");
    render(<DialogScene busy={false} />);
    await nativeKey("Escape"); await wait(20);
    check(!button("dialog[open]") && document.activeElement === trigger, "Sheet did not restore its invoking focus");
  });

  await test("label, accent text and focus meet contrast in the window and prompt bubbles", render => {
    const root = document.documentElement;
    const previous = root.dataset.theme, palette = root.dataset.palette;
    const style = root.getAttribute("style");
    const canvas = document.createElement("canvas").getContext("2d")!;
    function luminance(color: string) {
      canvas.clearRect(0, 0, 1, 1);
      canvas.fillStyle = color;
      canvas.fillRect(0, 0, 1, 1);
      const [r, g, b] = Array.from(canvas.getImageData(0, 0, 1, 1).data).map(byte => {
        const v = byte / 255;
        return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    }
    function contrast(fg: string, bg: string, minimum: number) {
      const [lower, upper] = [luminance(fg), luminance(bg)].sort((a, b) => a - b);
      check((upper! + 0.05) / (lower! + 0.05) >= minimum, fg + " on " + bg + " missed " + minimum);
    }
    try {
      for (const theme of ["light", "dark"] as const) {
        root.dataset.theme = theme;
        for (const [accent, bubble] of [
          ["#0a84ff", theme === "light" ? "#f2f2f4" : "#303033"],
          ["#777777", theme === "light" ? "#e8e8ed" : "#303033"],
          ["#ffcc00", theme === "light" ? "#f2f2f4" : "#303033"],
          ["#ffffff", theme === "light" ? "#e8e8ed" : "#303033"],
          ["#000000", theme === "light" ? "#f2f2f4" : "#303033"],
          ...Object.values(harnessBranding).map(palette => [palette[theme].accent, palette[theme].bubble]),
        ]) {
          render(<div key={`${theme}:${accent}`} data-chat-harness="test" id="palette-sample" style={{
            "--harness-accent": accent, "--harness-button-text": luminance(accent!) > 0.179 ? "#000" : "#fff",
            "--sample-bubble": bubble, background: "var(--sample-bubble)",
          } as React.CSSProperties}>
            <div className="markdown"><a href="https://example.test">Link</a></div>
            <span id="sample-label" style={{ color: "var(--label-tertiary)" }}>Elapsed</span>
            <Button id="sample-focus" style={{ outline: "2px solid var(--focus-ring)" }}>Control</Button>
            <div className="request-card"><Button variant="filled" id="sample-shortcut">Allow <kbd>Enter</kbd></Button></div>
            <div id="sample-hover" style={{ background: "var(--accent-hover)" }} />
          </div>);
          const shortcut = getComputedStyle(button("#sample-shortcut kbd"));
          contrast(shortcut.color, getComputedStyle(button("#sample-shortcut")).backgroundColor, 4.5);
          contrast(shortcut.color, getComputedStyle(button("#sample-hover")).backgroundColor, 4.5);
          for (const { id } of PALETTES) {
            root.dataset.palette = id;
            const surface = getComputedStyle(document.body).backgroundColor;
            contrast(getComputedStyle(button(".markdown a")).color, surface, 4.5);
            contrast(getComputedStyle(button("#sample-focus")).outlineColor, surface, 3);
          }
          delete root.dataset.palette;
          const surfaces = [getComputedStyle(button("#palette-sample")).backgroundColor, getComputedStyle(document.body).backgroundColor];
          for (const surface of surfaces) {
            contrast(getComputedStyle(button(".markdown a")).color, surface, 4.5);
            contrast(getComputedStyle(button("#sample-label")).color, surface, 4.5);
            contrast(getComputedStyle(button("#sample-focus")).outlineColor, surface, 3);
          }
        }
      }
    } finally {
      root.dataset.theme = previous;
      if (palette) root.dataset.palette = palette; else delete root.dataset.palette;
      if (style === null) root.removeAttribute("style"); else root.setAttribute("style", style);
    }
  });

  await test("reattaching a finished update terminal leaves readiness checks to the server", async render => {
    const previous = useTerminalLayouts.getState();
    const session = menuSession("finished-update");
    menuWorkspace(session);
    const key = "update:" + session.harness;
    const scope = "session:" + session.id;
    let probes = 0;
    connect(method => {
      if (method === "harness.probe") { probes++; return probe(); }
      if (method === "terminal.open") return { terminalId: "finished", buffer: "", exitCode: 0 };
    });
    useTerminalLayouts.setState({ layouts: { [scope]: { active: key, visible: [key], next: 2,
      tabs: [{ key, title: "Update", attachOnly: true, terminalId: "finished" }] } } });
    try {
      render(<div style={{ display: "flex", height: 240 }}><TerminalPanel /></div>);
      await waitForUi(() => !!document.querySelector(".terminal-banner"), "Finished terminal did not attach");
      check(!probes, "The update terminal triggered a sign-in check");
    } finally { render(null); useTerminalLayouts.setState(previous, true); }
  });

  await test("keyboard terminal activation keeps the tab focused and Tab then reaches xterm", async render => {
    const previous = useTerminalLayouts.getState();
    const session = menuSession("terminal-audit");
    menuWorkspace(session);
    connect((method, params) => method === "terminal.open"
      ? { terminalId: (params as ParamsOf<"terminal.open">).key, buffer: "", exitCode: null } : undefined);
    const scope = "session:" + session.id;
    useTerminalLayouts.setState({ layouts: { [scope]: { active: "a", visible: ["a"], next: 3,
      tabs: [{ key: "a", title: "Shell 1" }, { key: "b", title: "Shell 2" }] } } });
    try {
      render(<div style={{ display: "flex", height: 240 }}><TerminalPanel /></div>);
      const tab = () => button('[role="tab"][aria-selected="true"]');
      tab().focus();
      flushSync(() => key("ArrowRight"));
      check(document.activeElement?.textContent === "Shell 2", "Arrow did not move between shell tabs");
      await nativeKey("Enter"); await wait(20);
      check(document.activeElement === tab() && tab().textContent === "Shell 2", "Tab activation moved focus into the shell");
      await nativeKey("Tab");
      check(document.activeElement?.matches(".xterm-helper-textarea"), "Tab did not reach the active shell");
      check(getComputedStyle(button(".terminal-host:has(:focus)")).outlineStyle === "solid" &&
        getComputedStyle(document.activeElement!).outlineStyle === "none", "Keyboard focus did not draw a single visible ring on the terminal");
    } finally { render(null); useTerminalLayouts.setState(previous, true); }
  });

  await test("opening a browser attachment reports a bridge error and is retryable", async render => {
    connect(method => method === "session.attachment" ? { url: "https://example.test/image.png" } : undefined);
    const original = window.terret;
    let calls = 0;
    window.terret = { ...original, openExternal: async () => {
      if (++calls === 1) throw new Error("Browser could not open the link");
    } };
    try {
      const attached = item("remote", { kind: "user_message", input: [{ type: "image", path: "https://example.test/image.png", name: "image.png" }] });
      render(<TranscriptActionsContext.Provider value={{ attachmentSessionId: "fixture" }}><ItemView item={attached} /></TranscriptActionsContext.Provider>);
      click(".user-chip"); await wait(20);
      const action = "dialog .sheet-actions button";
      click(action);
      check(button(action).disabled, "External open was available while pending");
      await wait(20);
      check(button("dialog [role=alert]")?.textContent === "Browser could not open the link", "External open failed silently");
      click(action); await wait(20);
      check(calls === 2 && !button("dialog [role=alert]"), "External open did not allow retry");
    } finally { window.terret = original; }
  });

  const sheet = <NewTeamSheet project={{ id: "p", path: "C:/fixture", name: "Fixture", pinned: true, hidden: false, createdAt: 1 }} onClose={() => {}} />;
  const setCatalog = (value: HarnessCatalog) => useWorkspace.setState({ catalogs: {
    "claude|": { catalog: value }, "claude|c:/fixture": { catalog: value },
  } });
  const defaultRow = () => [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(row =>
    row.textContent?.includes("Default") && !row.closest("[inert]"))!;

  const sessionTarget = { kind: "session", sessionId: "checked", cwd: "C:/fixture",
    harness: "claude", working: false, fabricTurn: false, teamMember: false } as const;

  await test("prompt history walks, searches and restores the draft for both CLIs", async render => {
    draftWorkspace();
    useWorkspace.setState({ catalogs: { "claude|c:/fixture": { catalog }, "codex|c:/fixture": { catalog } } });
    for (const harness of ["claude", "codex"]) {
      connect(method => method === "harness.catalog" ? catalog : method === "promptHistory.list" ? ["First", "Earlier"].map(text => ({ text, mentions: {} })) : undefined);
      render(<Composer key={harness} target={{ ...sessionTarget, harness, sessionId: harness, settings }}
        onSend={async () => {}} onSettings={() => {}} />);
      await wait(10);
      const input = document.querySelector<HTMLTextAreaElement>(".composer-input")!;
      const press = (key: string, ctrlKey = false) => flushSync(() => document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key, ctrlKey, bubbles: true, cancelable: true })));
      check(input, harness + " composer missing");
      input.focus();
      press("ArrowUp"); check(input.value === "First", "Missing newest prompt");
      press("ArrowUp"); check(String(input.value) === "Earlier", "Missing earlier prompt");
      press("ArrowDown"); press("ArrowDown"); check(!input.value, "Down did not restore empty draft");
      edit(".composer-input", "Working draft"); press("c", true);
      check(!input.value, "Clear lost its binding"); press("ArrowUp");
      check(String(input.value) === "Working draft", "Cleared draft was lost");
      press("r", true); await wait(10);
      check(document.activeElement?.getAttribute("aria-label") === "Search earlier prompts", "Search did not take focus");
      edit("input[type=search]", "aRL"); press("Enter"); await wait(35);
      check(String(input.value) === "Earlier", "Search selection was not recalled");
    }
  });

  await test("prompt history clears its read error after retry", async render => {
    draftWorkspace();
    let reads = 0;
    connect(method => {
      if (method === "promptHistory.list") {
        if (++reads === 1) throw new Error("History read failed");
        return [{ text: "A recovered prompt", mentions: {} }];
      }
      if (method === "harness.catalog") return catalog;
    });
    render(<Composer target={{ ...sessionTarget, settings }} onSend={async () => {}} onSettings={() => {}} />);
    await wait(15);
    const field = button(".composer-input");
    field.focus();
    flushSync(() => field.dispatchEvent(new KeyboardEvent("keydown", { key: "r", ctrlKey: true, bubbles: true, cancelable: true })));
    await wait(15);
    const alert = () => button("dialog [role=alert]");
    check(alert()?.textContent?.includes("History read failed"), "The read error did not appear with prompt history");
    click("dialog [role=alert] button");
    await wait(15);
    check(!alert() && !!menuItem("A recovered prompt"), "Retry did not clear the prompt history error");
  });

  await test("composer suggestions keep focus and Escape dismisses the active list", async render => {
    draftWorkspace();
    useWorkspace.setState({ catalogs: { "claude|c:/fixture": { catalog } } });
    connect(method => method === "files.search" ? [{ path: "C:/fixture/file", relative: "file" }] : undefined);
    render(<Composer target={{ ...sessionTarget, settings }} onSend={async () => {}} onSettings={() => {}} />);
    for (const text of ["/pl", "@fi"]) {
      edit(".composer-input", text);
      await wait(100);
      const field = document.querySelector<HTMLTextAreaElement>(".composer-input")!;
      const list = document.getElementById(field.getAttribute("aria-controls")!);
      const option = document.getElementById(field.getAttribute("aria-activedescendant")!);
      check(list?.getAttribute("role") === "listbox" && option?.tabIndex === -1 && list.contains(option), "Missing active option");
      flushSync(() => key("Escape"));
      check(document.activeElement === field && !field.hasAttribute("aria-activedescendant"), "Escape left an active suggestion");
    }
  });

  await test("a pending attachment belongs to the session that started it", async render => {
    const left = menuSession("attachment-left"), right = menuSession("attachment-right");
    menuWorkspace(left, right);
    connect(method => method === "harness.catalog" ? catalog : undefined);
    const bridge = window.terret;
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof bridge.saveAttachment>>>();
    window.terret = { ...bridge, saveAttachment: () => pending.promise };
    try {
      render(<Main />);
      const transfer = new DataTransfer();
      transfer.items.add(new File(["test"], "left.txt", { type: "text/plain" }));
      flushSync(() => document.querySelector(".composer")!.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true })));
      flushSync(() => useWorkspace.getState().select(right.id));
      edit(".composer-input", "Right draft");
      check(!button('[aria-label="Send"]').disabled, "Attachment blocked the other session");
      pending.resolve({ type: "document", path: "C:/fixture/left.txt", name: "left.txt", size: 4, mediaType: "text/plain" });
      await wait(20);
      check(draftStore.getState().drafts[left.id]?.attachments.length === 1 && !draftStore.getState().drafts[right.id]?.attachments.length, "Attachment crossed sessions");
    } finally { window.terret = bridge; }
  });

  await test("a held team member keeps one paused notice while the chat updates", async render => {
    const member = menuSession("held-member", "codex", { teamMember: true, team: { held: true } });
    menuWorkspace(member);
    connect(method => method === "harness.catalog" ? catalog : undefined);
    render(<Main />);
    for (let i = 2; i < 6; i++) {
      flushSync(() => useWorkspace.setState(s => ({ sessions: { ...s.sessions, [member.id]: { ...member, updatedAt: i, status: i % 2 ? "working" : "idle" } } })));
      await wait(10);
    }
    const notices = [...document.querySelectorAll(".composer-notice")].filter(n => n.textContent?.includes("Team deliveries paused"));
    check(notices.length === 1, `Expected one paused notice, found ${notices.length}`);
  });

  await test("switching chats clears the composer sheets and unavailable reads", async render => {
    const left = menuSession("composer-left"), right = menuSession("composer-right");
    menuWorkspace(left, right);
    const [harness, ...other] = useWorkspace.getState().harnesses;
    useWorkspace.setState({ harnesses: [{ ...harness!, capabilities: { ...harness!.capabilities, sideQuestion: true } }, ...other] });
    connect((method, params) => {
      const id = (params as { sessionId?: string } | undefined)?.sessionId;
      if (method === "harness.catalog") return catalog;
      if (method === "session.queue.list") {
        if (id === right.id) throw new Error("Queue unavailable");
        return [{ id: "left-queue", input: [{ type: "text", text: "Left queued draft" }] }];
      }
      if (method === "terminal.command.state") {
        if (id === right.id) throw new Error("Shell unavailable");
        return { running: null, pending: [{ id: "left-output", command: "echo left", text: "Left shell output" }] };
      }
    });
    render(<Main />);
    await wait(30);
    check(!!document.querySelector(".composer-queue") && !!document.querySelector('[aria-label="View output from !echo left"]'), "The first chat did not load");
    const field = button(".composer-input");
    field.focus();
    flushSync(() => field.dispatchEvent(new KeyboardEvent("keydown", { key: ";", ctrlKey: true, bubbles: true, cancelable: true })));
    check(!!document.querySelector("dialog[open]"), "The side question did not open");
    flushSync(() => useWorkspace.getState().select(right.id));
    await wait(30);
    check(!document.querySelector("dialog[open]"), "The first chat's sheet survived navigation");
    check(!document.querySelector(".composer-queue") && !document.querySelector('[aria-label="View output from !echo left"]'), "The first chat's data survived a failed read");
    check(document.querySelector(".composer")?.textContent?.includes("Queue unavailable") &&
      document.querySelector(".composer")?.textContent?.includes("Shell unavailable"), "The active read errors were hidden");
  });

  await test("an unavailable steer shortcut leaves send as a separate action", async render => {
    draftWorkspace();
    connect(() => undefined);
    let sends = 0;
    render(<Composer target={{ ...sessionTarget, working: true, settings }}
      onSend={async () => { sends++; }} onSettings={() => {}} />);
    edit(".composer-input", "Keep typing");
    const field = button(".composer-input");
    flushSync(() => field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true })));
    await wait(10);
    check(sends === 0, "Steer queued a message");
    flushSync(() => field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    await wait(10);
    check(Number(sends) === 1, "Send no longer queues a message");
  });

  await test("a late older page stays with the schedule that requested it", async render => {
    const older = Promise.withResolvers<unknown[]>();
    const at = Date.now();
    const schedules = ["first", "second"].map(id => ({ id, title: id, prompt: id, timezone: "UTC",
      target: { sessionId: id }, at, nextDue: at, paused: false, intervalMinutes: 30 }));
    const page = (id: string) => Array.from({ length: 100 }, (_, i) => ({
      scheduleId: id, due: at - i * 1000, state: "completed", turnId: null, sessionId: null, detail: id + " run",
    }));
    connect((method, input) => {
      if (method === "schedules.list") return { schedules, native: [] };
      if (method === "schedules.history") {
        const { id, before } = input as ParamsOf<"schedules.history">;
        return before === undefined ? page(id) : older.promise;
      }
    });
    render(<SchedulesScreen />);
    await wait(15);
    const pick = (id: string) => flushSync(() => [...document.querySelectorAll<HTMLButtonElement>(".screen-row-main")]
      .find(row => row.querySelector("span > span")!.textContent === id)!.click());
    const more = () => [...document.querySelectorAll<HTMLButtonElement>(".schedule-details button")].find(row => row.textContent === "Older runs");
    pick("first");
    await wait(15);
    flushSync(() => more()!.click());
    pick("second");
    await wait(15);
    older.resolve([{ ...page("first")[0], due: at - 100_000, detail: "First older result" }]);
    await wait(15);
    const inspector = document.querySelector(".schedule-details");
    check(inspector?.getAttribute("aria-label") === "second" && !inspector.textContent?.includes("First older result"),
      "The first schedule's result appeared under the second");
    check(more() && !more()!.disabled, "The first schedule exhausted pagination for the second");
    click(".schedule-details .details-actions button:last-child");
    check(document.activeElement?.textContent === "Cancel" && button("dialog").textContent?.includes("Delete second?"), "Schedule deletion did not confirm the selected schedule");
  });

  await test("settings commit on blur and reject invalid retention", async render => {
    const failed = Promise.withResolvers<void>();
    let writes = 0, setup = false;
    connect(method => {
      if (method === "settings.set" && ++writes === 1) return failed.promise;
    });
    const settings = defaultSettings();
    render(<SettingsSheet settings={settings} onSetup={() => { setup = true; }} onPreviewAppearance={() => {}} />);
    click('input[aria-label="Sync conversations from your CLIs"]');
    edit(".settings-name", "Saved name");
    flushSync(() => [...document.querySelectorAll<HTMLButtonElement>("dialog button")]
      .find(button => button.textContent === "Run setup again")!.click());
    failed.reject(new Error("Could not save the switch"));
    await wait(20);
    check(writes === 2 && setup, "An earlier switch failure blocked the name change");
    click("#tab-Server");
    await wait(10);
    edit(".settings-retention input", "0");
    click("#tab-General");
    await wait(10);
    check(!!document.querySelector(".settings-retention input:invalid") && writes === 2, "Invalid retention was accepted");
    edit(".settings-retention input", "5");
    document.querySelector<HTMLInputElement>(".settings-retention input")!.blur();
    await wait(10);
    check(Number(writes) === 3, "Retention changes should save on blur");
  });

  await test("Vim editing and undo use the shared composer for both CLIs", async render => {
    menuWorkspace(null);
    useWorkspace.setState({ catalogs: { "claude|c:/fixture": { catalog }, "codex|c:/fixture": { catalog } } });
    const prior = useConnection.getState().settings;
    const editor = { preferred: "", executable: "", vim: true };
    connect(method => method === "harness.catalog" ? catalog : undefined);
    useConnection.setState({ settings: { ...defaultSettings(), editor } });
    try {
      for (const harness of ["claude", "codex"]) {
        render(<Composer key={harness} target={{ ...sessionTarget, harness, sessionId: "vim-" + harness, settings }}
          onSend={async () => {}} onSettings={() => {}} />);
        const field = document.querySelector<HTMLTextAreaElement>(".composer-input")!;
        edit(".composer-input", "one two");
        field.setSelectionRange(0, 0);
        for (const value of ["Escape", "w", "x"]) flushSync(() => key(value));
        check(field.value === "one wo" && document.querySelector(".composer-vim-mode")?.textContent === "Normal mode", "Normal edit failed");
        flushSync(() => key("u"));
        check(String(field.value) === "one two", "The textarea undo stack did not restore the text");
        flushSync(() => key("i"));
        check(document.querySelector(".composer-vim-mode")?.textContent === "Insert mode", "Insert mode was not restored");
        edit(".composer-input", "/pl");
        check(!!document.querySelector('[role="option"]')?.textContent, "Slash suggestions stopped working in Insert mode");
      }
      render(<Composer target={{ ...sessionTarget, teamMember: true, settings }} onSend={async () => {}} onSettings={() => {}} />);
      check(!document.querySelector(".composer-vim-mode"), "Vim setting leaked into a team transcript");
    } finally { useConnection.setState({ settings: prior }); }
  });

  await test("external edits preserve chips and ask before replacing concurrently typed text", async render => {
    draftWorkspace();
    const editor = Promise.withResolvers<{ token: string; original: string; text: string }>();
    const conflict = Promise.withResolvers<{ token: string; original: string; text: string }>();
    const requests: unknown[] = [];
    connect((method, params) => {
      if (method !== "editors.compose") return;
      requests.push(params);
      return requests.length === 1 ? editor.promise : conflict.promise;
    });
    const id = "external",
      attachment = { id: "skill", part: { type: "skill" as const, name: "review" } };
    setDrafts({ [id]: { ...emptyDraft, text: "Draft @file", mentions: { file: "C:/fixture/file" }, attachments: [attachment] } });
    const open = async () => {
      click("button.composer-add");
      flushSync(() => menuItem("Edit in external editor")!.click());
      await wait(15);
    };
    render(<Composer target={{ ...sessionTarget, sessionId: id, settings }} onSend={async () => {}} onSettings={() => {}} />);
    await open();
    check(JSON.stringify(requests[0]) === JSON.stringify({ id, text: "Draft @file" }), "Editor did not receive the current text");
    editor.resolve({ token: "first", original: "Draft @file", text: "Revised @file" });
    await wait(25);
    check(draftStore.getState().drafts[id]?.text === "Revised @file" && draftStore.getState().drafts[id]?.attachments[0] === attachment,
      "Editor text or attachment did not round-trip");
    await open();
    edit(".composer-input", "Changed in Terret");
    conflict.resolve({ token: "second", original: "Revised @file", text: "Changed in editor" });
    await wait(25);
    check(String(draftStore.getState().drafts[id]?.text) === "Changed in Terret", "Concurrent text was overwritten");
    const review = [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === "Review external edits")!;
    flushSync(() => review.click());
    check(document.querySelector(".composer-editor-preview")?.textContent === "Changed in editor", "Editor changes were lost");
    const useText = [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "Use editor text")!;
    flushSync(() => useText.click());
    check(draftStore.getState().drafts[id]?.text === "Changed in editor", "Explicit replacement did not apply");
  });

  await test("reuse commands and side questions stay out of the main transcript", async render => {
    draftWorkspace();
    useWorkspace.setState(s => ({ harnesses: s.harnesses.map(h => ({ ...h, capabilities: { ...h.capabilities, recap: true, sideQuestion: true, plainTextExport: true } })) }));
    let sent = 0;
    const calls: string[] = [];
    connect((method) => {
      calls.push(method);
      if (method === "session.recap") return { summary: "Resume checking." };
      if (method === "session.sideQuestion") return "The answer from context.";
      return;
    });
    render(<Composer target={{ ...sessionTarget, settings }} onSend={async () => { sent++; }} onSettings={() => {}} />);
    for (const [command, expected, method] of [["/recap", "Resume checking.", "session.recap"], ["/btw Why?", "The answer from context.", "session.sideQuestion"]]) {
      edit(".composer-input", command!);
      flushSync(() => key("Enter"));
      await wait(25);
      check(document.querySelector(':is(dialog[open], [role=dialog]:popover-open)')?.textContent?.includes(expected!), "Missing " + expected);
      check(calls.filter(m => m === method).length === 1, "Unexpected request count for " + method);
      await nativeKey("Escape");
      await wait(30);
    }
    check(sent === 0, "A local command sent a main prompt");
  });

  await test("sent attachments open a keyboard reachable preview", async render => {
    connect(method => method === "session.attachment" ? { text: "Saved attachment text" } : undefined);
    const attached = item("attached", { kind: "user_message", input: [{ type: "document", path: "C:/fixture/notes.txt",
      name: "notes.txt", mediaType: "text/plain", size: 21 }] });
    render(<TranscriptActionsContext.Provider value={{ attachmentSessionId: "fixture" }}>
      <Transcript view={{ ...emptyView(settings), items: [attached] }} transcriptId="fixture" />
    </TranscriptActionsContext.Provider>);
    await wait(25);
    const trigger = button('button[aria-label^="Preview notes.txt"]');
    trigger.focus();
    await (window as unknown as { pressKey(key: string): Promise<void> }).pressKey("Enter");
    await wait(30);
    check(document.querySelector('[aria-label="Attachment text"]')?.textContent === "Saved attachment text", "Missing attachment text");
    await nativeKey("Escape");
    await wait(20);
    check(document.activeElement === trigger, "Preview did not return focus to its attachment");
  });

  await test("a checked model retries the parked Fast setting", async render => {
    draftWorkspace();
    const choices = { ...catalog, models: [catalog.models[0]!, { ...catalog.models[1]!, supportsFastMode: true }] };
    setCatalog(choices);
    connect(method => method === "harness.catalog" ? choices : undefined);
    const patches: Partial<SessionSummary["settings"]>[] = [];
    const sessionSettings = { ...settings, model: "New", adapterOptions: { fastMode: false }, suspendedControls: { adapterOptions: { fastMode: true } } };
    render(<Composer target={{ ...sessionTarget, settings: sessionSettings }} onSend={async () => {}}
      onSettings={patch => { patches.push(patch); }} />);
    pickNew();
    check(patches.some(patch => patch.adapterOptions?.fastMode === true), "Checked row discarded pending Fast restoration");
  });

  await test("member reset click", async render => {
    draftWorkspace();
    setCatalog(catalog);
    connect();
    render(<Composer target={{ ...sessionTarget, teamMember: true, settings: { ...settings, effort: "high",
      effortInfo: { override: "high", effective: "high", inherited: { value: "custom" } } } }} onSend={async () => {}}
      onSettings={patch => { results.memberResetPatch = JSON.stringify(patch); }} />);
    click(".composer-model");
    click(".picker-effort-head button");
  });

  await test("Copy includes Codex MCP arguments", async render => {
    let copied = "";
    const original = navigator.clipboard.writeText;
    navigator.clipboard.writeText = async value => { copied = value; };
    try {
      render(<ChildItem item={item("mcp", { kind: "tool", tool: "mcp", title: "lookup", name: "example.lookup",
        input: { query: "needle" } })} actions={{}} harness="codex" />);
      click(".item-tool .row-toggle");
      click('[aria-label="Copy tool call"]');
      check(copied.includes('"query": "needle"'), "Copy omitted the supplied query");
    } finally { navigator.clipboard.writeText = original; }
  });

  await test("streaming tool input can be expanded in a narrow row", render => {
    const partialInput = '{"command":"' + "1234567890".repeat(20);
    render(<div style={{ width: 140 }}><ChildItem item={item("stream", { kind: "tool", tool: "shell", name: "Bash",
      title: "Bash", status: "in_progress", input: {}, partialInput })} actions={{}} harness="claude" /></div>);
    click(".item-tool .row-toggle");
    check(button('[aria-label="Tool input"]')?.textContent === partialInput, "Expanded row hid the streaming input");
  });

  await test("only eligible files receive checkboxes and committed comments retire", async render => {
    const id = "retire", cwd = "C:/repo/sub";
    const path = cwd + "/one → split.ts", other = cwd + "/other.ts", outside = "C:/repo/sibling.ts";
    const files = [path, other, outside].map(path => ({ path, diff: "", kind: "add" as const, movePath: null }));
    const prior = useSessionView.getState();
    const view = { ...emptyView(settings), items: [item("recent", { kind: "assistant_message", text: "Latest reply" })] };
    const history = { turns: [], compacted: [], facts: { hasReply: true, hasModelPrompt: true, documentBytes: 0, documentPages: 0 },
      reviews: { first: [{ id: "chip", paths: ["one → split.ts"] }], second: [{ paths: ["other.ts"] }] } };
    useSessionView.setState({ sessionId: id, view, start: 2, history });
    const base = { branch: "review", head: "abc" };
    let request: unknown;
    connect((_method, params) => { request = params; return { commit: "123", output: "", paths: [path] }; });
    render(<CommitFiles files={files} cwd={cwd} layout="unified" sessionId={id} selection={{ ...base, paths: [path, other] }} refresh={() => {}} />);
    check(document.querySelector(".commit-form .team-meta")?.textContent === "Commit to review · abc", "The displayed base did not match the request");
    const boxes = () => Array.from(document.querySelectorAll<HTMLInputElement>('.change-heading input'));
    check(boxes().length === 2 && boxes().every(b => b.checked), "Scoped review selections were wrong");
    click('[aria-label="Include other.ts in commit"]');
    edit(".commit-form textarea", "Keep");
    click(".commit-form button");
    await wait(20);
    check(JSON.stringify(request) === JSON.stringify({ sessionId: id, message: "Keep", paths: [path], base }), "Wrong commit base or paths");
    check(!boxes()[0]!.checked && boxes()[1]!.checked, "A committed comment reselected later edits");
    flushSync(() => useSessionView.setState({ history: { ...history, reviews: { ...history.reviews,
      third: [{ id: "new-chip", paths: ["one → split.ts"] }] } } }));
    check(boxes()[0]!.checked, "A new comment on the same file did not select it");
    useSessionView.setState(prior, true);
  });

  await test("a refreshed diff clears the selection and narrow Changes restores the file row", render => {
    const path = "C:/Users/Private Account/repo/main.ts";
    const draw = (diff: string) => render(<div style={{ width: 380 }}>
      <ChangedFiles files={[{ path, diff, kind: "update", movePath: null }]} cwd="D:/repo" layout="unified" sessionId="diff-refresh" />
    </div>);
    draw("@@ -1 +1,2 @@\n first\n+second");
    const file = ".changes-file-head", back = ".changes-back";
    check(!button(file).innerHTML.includes("Private Account"), "The changed file title exposed the profile");
    click(file);
    check(document.activeElement === button(back) && getComputedStyle(button(".changes-list")).display === "none",
      "Narrow Changes did not open the detail and focus Back");
    const selected = button('[aria-label="Added, After line 2"]');
    selected.focus();
    click('[aria-label="Added, After line 2"]');
    const comment = () => [...document.querySelectorAll<HTMLButtonElement>(".review-diff button")]
      .find(control => control.textContent === "Add review comment");
    check(comment(), "The initial patch did not allow a comment");
    draw("@@ -1 +1,3 @@\n+inserted\n first\n+second");
    check(!comment() && !button('.review-gutter[aria-pressed="true"]') &&
      button('.review-gutter[tabindex="0"]')?.getAttribute("aria-label") === "Added, After line 1",
      "Refreshing reused the old selection or the old gutter cursor");
    click('[aria-label="Added, After line 3"]');
    flushSync(() => comment()!.click());
    check(draftStore.getState().drafts["diff-refresh"]?.reviewComments?.at(-1)?.text.includes("second"), "The new selection did not quote the refreshed patch");
    click(back);
    check(document.activeElement === button(file), "Back did not restore focus to the file row");
  });

  await test("existing goal objective and budget edits submit independently", async render => {
    const session = menuSession("goal-edit");
    menuWorkspace(session);
    useWorkspace.setState({ harnesses: Object.values(fixtureHarnesses) });
    const patches: unknown[] = [];
    connect((method, args) => {
      if (method === "session.updateGoal") patches.push((args as ParamsOf<"session.updateGoal">).patch);
    });
    render(<GoalPanel harness="codex" sessionId={session.id} goal={{ objective: "Original", status: "active", tokenBudget: 100, tokensUsed: 0, timeUsedSeconds: 0, threadId: session.id, createdAt: 1, updatedAt: 1 }} />);
    const action = (label: string) => [...document.querySelectorAll<HTMLButtonElement>(".goal-panel button")].find(control => control.textContent === label)!;
    const choose = (label: string) => flushSync(() => action(label).click());
    choose("Edit budget");
    check(!button(".goal-panel textarea") && action("Edit").disabled, "The budget edit left the objective editor available");
    edit(".goal-panel input", "250");
    choose("Cancel budget edit");
    choose("Edit");
    edit(".goal-panel textarea", "Revised");
    const save = button(".goal-panel .btn-filled");
    flushSync(() => save.click());
    await wait(20);
    check(JSON.stringify(patches) === JSON.stringify([{ objective: "Revised" }]), "The objective save sent the budget draft");
  });

  await test("a Changes target is scoped to its conversation", async render => {
    const a = menuSession("diff-a"), b = menuSession("diff-b");
    menuWorkspace(a);
    useWorkspace.setState(s => ({ sessions: { ...s.sessions, [b.id]: b } }));
    const prior = useSessionView.getState(), previousUi = useUi.getState();
    const calls: { method: string; params: unknown }[] = [];
    connect((method, params) => {
      calls.push({ method, params });
      if (method === "diff.bases") return { refs: [] };
      if (method === "review.list") return [];
      return { files: [] };
    });
    const select = (id: string, turnId: string) => {
      useWorkspace.setState({ selectedSessionId: id });
      useSessionView.setState({ sessionId: id, view: { ...emptyView(settings),
        turnChanges: { [turnId]: [{ path: "test", added: 1, removed: 0 }] } },
        history: { turns: [{ turnId, first: 0 }], compacted: [], facts: { hasReply: true, hasModelPrompt: true, documentBytes: 0, documentPages: 0 } } });
    };
    try {
      select(a.id, "same-turn");
      showSessionChanges(a.id, { kind: "uncommitted" });
      render(<ChangesPanel />);
      await wait(20);
      check(calls.some(c => c.method === "diff.workingTree" && (c.params as { sessionId: string }).sessionId === a.id), "The first chat did not use its choice");
      flushSync(() => select(b.id, "same-turn"));
      await wait(20);
      check(calls.some(c => c.method === "diff.turn" && (c.params as { sessionId: string }).sessionId === b.id), "The second chat inherited the first chat selection");
    } finally { useSessionView.setState(prior, true); useUi.setState(previousUi, true); }
  });

  await test("Before lines open mapped working lines and tool filenames use the link style", render => {
    const change = { path: "C:/repo/main.ts", movePath: null, kind: "update" as const,
      diff: "@@ -20,3 +30,2 @@\n context\n-old\n-gone\n+replacement" };
    render(<TranscriptActionsContext.Provider value={{ openFile() {} }}>
      <ChangedFiles files={[change]} cwd="C:/repo" layout="split" sessionId="s" />
      <TranscriptDiff change={change} /><Markdown text="[file](main.ts)" />
    </TranscriptActionsContext.Provider>);
    const open = () => Array.from(document.querySelectorAll<HTMLButtonElement>(".review-diff button"))
      .find(b => b.textContent?.startsWith("Open file at line"));
    check(document.querySelectorAll(".changes-inspector .review-diff").length === 0, "A diff mounted before file selection");
    click(".changes-file-head");
    check(document.querySelectorAll(".changes-inspector .review-diff").length === 1, "The selected patch did not mount alone");
    check(document.querySelectorAll('.review-gutter[tabindex="0"]').length === 1, "Diff has more than one gutter Tab stop");
    const gutter = button('[aria-label="Before line 20"]');
    gutter.focus();
    flushSync(() => gutter.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", shiftKey: true, bubbles: true, cancelable: true })));
    check(document.activeElement === button('[aria-label="Removed, Before line 21"]'), "Shift arrow did not move the gutter focus");
    check(document.querySelectorAll('.review-gutter[aria-pressed="true"]').length === 2, "Shift arrow did not select the range");
    check(document.querySelector(".transcript-diff .visually-hidden")?.textContent?.trim() === "Removed", "Read-only diff lacks the changed line type");
    click('[aria-label="Before line 20"]');
    check(open()?.textContent === "Open file at line 30", "Before context used its historical coordinate");
    click('[aria-label="Removed, Before line 21"]');
    check(open()?.textContent === "Open file at line 31", "Replacement used its historical coordinate");
    click('[aria-label="Removed, Before line 22"]');
    check(!open(), "A removed line offered an unrelated working line");
    check(getComputedStyle(button(".diff-path")).color === getComputedStyle(button(".markdown .link-button")).color,
      "Tool filename used the message accent");
  });

  await test("editor selection lists installed editors and keeps a saved one that is missing", async render => {
    connect(undefined, [{ label: "Detected", path: "C:/editor.exe" }, { label: "Missing", path: null }, { label: "Saved", path: null }]);
    render(<EditorSettings value={{ preferred: "Saved" }} path="" onPath={() => {}} onBlur={() => {}} onPrefer={() => {}} onOptions={() => {}} />);
    await wait(20);
    check(!document.querySelector('option[value="Missing"]') && !!document.querySelector('option[value="Detected"]') &&
      document.querySelector('option[value="Saved"]')?.textContent === "Saved · Not found", "Unexpected editor list");
  });

  await test("reply citations open the session file at the cited line and hand it to the editor", async render => {
    const priorView = useSessionView.getState(), priorWorkspace = useWorkspace.getState(), priorUi = useUi.getState();
    const session = SessionSummary.parse({ id: "review", projectId: "project", harness: "claude", title: "Review", cwd: "C:/fixture",
      status: "idle", settings, nativeId: null, pendingRequests: 0, createdAt: 1, updatedAt: 1, archived: false });
    draftWorkspace();
    setCatalog(catalog);
    useWorkspace.setState({ selectedSessionId: session.id, sessions: { review: session } });
    useUi.setState({ file: null, panelTab: "files" });
    useSessionView.setState({ sessionId: session.id, snapshotSeq: 3, start: 2, loadedChildren: new Set(), childrenWithItems: new Set(["child"]),
      history: { turns: [], reviews: {}, compacted: [], facts: { hasReply: true, hasModelPrompt: true, documentBytes: 0, documentPages: 0 } },
      view: { ...emptyView(settings), items: [item("current", { turnId: "new", kind: "assistant_message", text: "Latest reply" })],
        children: [{ id: "child", title: "Inspect", kind: "task", parentId: "review", rootTurnId: null, parentTurnId: null, status: "completed", items: [] }] } });
    const requests: Array<{ method: string; params: unknown }> = [];
    connect((method, params) => {
      requests.push({ method, params });
      if (method === "session.loadPage") {
        const page = params as ParamsOf<"session.loadPage">;
        const items = page.target.kind === "child" ? [item("child-reply", { kind: "assistant_message", text: "[child](src/child.ts:1)" })] :
          [item("old-prompt", { kind: "user_message", input: [{ type: "text", text: "Read @my file.ts:1", mentions: { "my file.ts": "src/my file.ts" } }] }),
            item("old-reply", { kind: "assistant_message", text: "[implementation](src/main.ts:2)" })];
        useSessionView.setState(s => applyPage(s, { ...page, start: 0, items }));
        return { ok: true };
      }
      if (method === "terminal.command.state") return { running: null, pending: [] };
      if (method === "session.queue.list") return [];
      if (method === "files.openInEditor") return { ok: true };
      if (method === "files.read") {
        const { path, line } = params as ParamsOf<"files.read">;
        return { path, lines: line === 3 ? ["// third"] : ["// first", "const x = 1;"], first: line === 3 ? 3 : 1, total: 3, notice: "" };
      }
    });
    try {
      render(<div style={{ display: "flex", height: 500 }}><Main /><ChatPanels /></div>);
      click('.history-loader button');
      await waitForUi(() => !!document.querySelector('[data-key="item:old-prompt"] .link-button'), "Earlier prompt missing");
      check(useSessionView.getState().start === 0, "The earlier page was not applied");
      click('[data-key="item:old-prompt"] .link-button');
      check(useUi.getState().file?.path === "src/my file.ts", "The older prompt lost its structured mention");
      click('[data-key="item:old-reply"] .link-button');
      await waitForUi(() => document.activeElement?.getAttribute("aria-label") === "src/main.ts, line 2", "The cited line did not receive focus");
      check(document.querySelector(".file-source [data-current] code")?.textContent === "const x = 1;", "The cited line was not selected");
      click(".file-viewer header button");
      const expected = JSON.stringify({ sessionId: "review", path: "src/main.ts", line: 2 });
      check(["files.read", "files.openInEditor"].every(method => requests.some(r => r.method === method &&
        JSON.stringify(r.params) === expected)), "The viewer and editor did not receive the same session and line");
      click('.file-pages [aria-label="Next lines"]');
      await waitForUi(() => document.activeElement?.getAttribute("aria-label") === "src/main.ts, line 3", "Paging lost the cited line focus");
      check(button('.file-pages [aria-label="Previous lines"]') && button(".file-pages").textContent?.includes("Lines 3–3 of 3"),
        "Missing previous page or visible line numbers");
      click(".child-work > summary");
      await waitForUi(() => !!document.querySelector('[data-item-id="child-reply"] .link-button'), "Child reply missing");
      click('[data-item-id="child-reply"] .link-button');
      const childFile = useUi.getState().file;
      check(childFile?.sessionId === session.id && childFile.path === "src/child.ts" && childFile.line === 1, "Child citation lost the session or line");
    } finally {
      useSessionView.setState(priorView, true);
      useWorkspace.setState(priorWorkspace, true);
      useUi.setState(priorUi, true);
    }
  });

  await test("empty list markers match whole-document Markdown", render => {
    const source = "- first\n\n-\n- third";
    for (const streaming of [true, false]) {
      render(<><Markdown text={source} replyId="empty-marker" streaming={streaming} /><Markdown text={source} /></>);
      const [actual, whole] = document.querySelectorAll(".markdown");
      check(whole?.querySelectorAll("li").length === 3 && actual?.innerHTML === whole.innerHTML, "Split the empty item from its list");
    }
  });

  await test("an open draft drops its stale permission until the project read finishes", async render => {
    draftWorkspace();
    const before = { ...catalog, modes: [{ id: "default" as const, label: "Ask for approval", description: "", native: "default", dangerous: false },
      { id: "acceptEdits" as const, label: "Accept edits", description: "", native: "acceptEdits", dangerous: false }] };
    setCatalog(before);
    const cwd = "C:/fixture";
    draftStore.setState({ launch: { harness: "claude", projectId: "p" } });
    useWorkspace.setState({
      projects: [{ id: "p", path: cwd, name: "Fixture", pinned: false, hidden: false, createdAt: 0 }] });
    let finish!: (value: unknown) => void;
    let initial = true;
    connect(method => method === "harness.defaultMode" ? initial ? { mode: "default" } : new Promise(resolve => { finish = resolve; }) :
      method === "harness.catalog" ? { ...before, defaultMode: undefined } : { validated: true });
    render(draftComposer);
    await wait(30);
    check(button(".permission-trigger").textContent === "Ask for approval", "Missing initial reading");
    initial = false;
    flushSync(() => useWorkspace.getState().invalidateCatalogs("claude", "C:/elsewhere"));
    check(button(".permission-trigger").textContent === "Ask for approval", "Another project cleared this reading");
    flushSync(() => useWorkspace.getState().invalidateCatalogs("claude", cwd));
    check(button(".permission-trigger").textContent === "Use CLI permissions", "Kept stale permission during refresh");
    await wait(30);
    check(button(".composer-model-name").textContent === "Old", "Permission refresh blocked catalog");
    finish({ mode: "acceptEdits" });
    await wait(30);
    check(button(".permission-trigger").textContent === "Accept edits", "Open draft missed the settings change");
  });

  await test("a new worktree draft leaves the original checkout's permissions behind", async render => {
    draftWorkspace();
    const git = { isRepo: true, hasCommits: true, branch: "main" };
    const cwd = "C:/fixture";
    draftStore.setState({ launch: { harness: "claude", projectId: "p" } });
    useWorkspace.setState({ git: { p: git },
      projects: [{ id: "p", path: cwd, name: "Fixture", pinned: false, hidden: false, createdAt: 0 }] });
    const choices = { ...catalog, modes: [{ id: "default" as const, label: "Ask for approval", description: "", native: "default", dangerous: false }] };
    setCatalog(choices);
    connect(method => method === "project.git" ? git : method === "harness.defaultMode" ? { mode: "default" }
      : method === "project.branches" ? [{ ref: "refs/heads/main", current: true }] : choices);
    render(draftComposer);
    await wait(30);
    check(button(".permission-trigger").textContent === "Ask for approval", "Missing local checkout reading");
    flushSync(() => useWorkspace.getState().updateDraft({ workspace: "worktree" }));
    check(button(".permission-trigger").textContent === "Use CLI permissions", "New worktree kept the original checkout's mode");
    click('[aria-label="Worktree settings"]');
    await wait(10);
    check(!draftStore.getState().launch.worktree, "Opening the popover changed the launch draft");
    edit(".worktree-fields input", "feature/entered");
    check(draftStore.getState().launch.worktree?.branchName === "feature/entered", "Editing the branch did not save the choice");
  });

  await test("a draft can leave inherited Plan before launch", async render => {
    draftWorkspace();
    const choices = { ...catalog, modes: [
      { id: "plan" as const, label: "Plan mode", description: "", native: "plan", dangerous: false },
      { id: "default" as const, label: "Ask for approval", description: "", native: "default", dangerous: false },
    ] };
    setCatalog(choices);
    connect(method => method === "harness.defaultMode" ? { mode: "plan" } : choices);
    render(draftComposer);
    await wait(30);
    check(button(".permission-trigger").textContent === "Plan mode", "Draft missed the inherited Plan reading");
    check(button(".composer-plan-indicator"), "Missing Plan indicator");
    click('[aria-label="Leave plan mode"]');
    check(!button(".composer-plan-indicator"), "Leave Plan kept the indicator");
    check(button(".permission-trigger").textContent === "Ask for approval", "Leave Plan kept the Plan permission");
    check(draftStore.getState().launch.planMode === false, "Leave Plan was not saved for launch");
  });

  await test("inherited permissions use the CLI fallback in the composer and More", async render => {
    draftWorkspace();
    setCatalog({ ...catalog, defaultMode: undefined, modes: [{ id: "default", label: "Ask for approval", description: "", native: "default", dangerous: false }] });
    let mode: string | undefined;
    connect(method => method === "harness.defaultMode" ? { mode } : method === "harness.catalog" ? reported : { validated: true });
    render(<div style={{ width: 720 }}>{draftComposer}</div>);
    check(button(".permission-trigger")?.textContent === "Use CLI permissions", "Unknown policy was labeled " + button(".permission-trigger")?.textContent);
    render(<div style={{ width: 420 }}>{draftComposer}</div>);
    for (let i = 0; i < 50 && !button('.composer-add[aria-label=More]'); i++) await wait(20);
    click('.composer-add[aria-label=More]');
    check(button('.popover [role="menu"]')?.textContent?.includes("Use CLI permissions"), "Missing inherited permission in More");
    const reported = { ...catalog, defaultMode: "acceptEdits" as const,
      modes: [{ id: "acceptEdits" as const, label: "Accept edits", description: "Accepts edits.", native: "acceptEdits", dangerous: false }] };
    mode = "acceptEdits";
    flushSync(() => useWorkspace.getState().invalidateCatalogs("claude"));
    await wait(30);
    check(button('.popover [role="menu"]')?.textContent?.includes("Accept edits"), "More omitted the reported policy");
    render(<div style={{ width: 720 }}>{draftComposer}</div>);
    for (let i = 0; i < 50 && !button(".permission-trigger"); i++) await wait(20);
    check(button(".permission-trigger")?.textContent === "Accept edits", "Wide picker omitted the reported policy");
  });

  await test("selecting a checked Default row follows the next CLI default", async render => {
    draftWorkspace();
    connect(() => ({ validated: true }));
    useWorkspace.getState().updateDraft({ model: "Old" });
    render(draftComposer);
    click(".composer-model");
    flushSync(() => defaultRow().click());
    await wait(30);
    setCatalog({ ...catalog, configuredModel: "New" });
    await wait(30);
    check(button(".composer-model-name").textContent === "New", "Matching pin remained after clicking Default");
  });


  await test("a checked team Default row clears a matching pin", async render => {
    draftWorkspace();
    setCatalog(catalog);
    connect(() => ({ validated: true }));
    render(sheet);
    await wait(30);
    pickNew();
    setCatalog({ ...catalog, configuredModel: "New" });
    await wait(30);
    click(".composer-model");
    flushSync(() => defaultRow().click());
    setCatalog(catalog);
    await wait(30);
    check(button(".composer-model-name").textContent === "Old", "Team member kept the matching pin");
  });

  await test("Default shows the credit requirement even when usable", async render => {
    draftWorkspace();
    connect(() => ({ validated: true, creditGated: true }));
    render(draftComposer);
    await wait(30);
    edit(".composer-box textarea", "Hello");
    click(".composer-model");
    check(defaultRow().textContent?.includes("Requires usage credits"), "Default hid the credit requirement");
    check(!button('[aria-label="Send"]').disabled, "Usable model blocked");
  });

  await test("unconfirmed credit-gated validation leaves Send and Create available", async render => {
    draftWorkspace();
    setCatalog(catalog);
    connect(method => method === "harness.catalog" ? catalog : method === "harness.draftEffort"
      ? { validated: false, creditGated: true, modelError: "Query closed before response received" } : {});
    render(draftComposer);
    edit(".composer-box textarea", "Hello");
    await wait(30);
    check(!button('[aria-label="Send"]').disabled, "Unconfirmed validation blocked Send");
    render(sheet);
    edit("#team-goal", "Build");
    await wait(30);
    check(!button('[type="submit"]').disabled, "Unconfirmed validation blocked Create");
  });

  await test("an unusable draft model shows the CLI error and blocks Send", async render => {
    draftWorkspace();
    connect(() => ({ validated: false, modelUnavailable: true, creditGated: true, modelError: "CLI: account needs credits" }));
    render(draftComposer);
    await wait(30);
    edit(".composer-box textarea", "Hello");
    check(button('[aria-label="Send"]').disabled && button('[aria-label="Send"]').title === "CLI: account needs credits", "Send did not report the rejection");
  });

  await test("a rejected team member model blocks creation until changed", async render => {
    draftWorkspace();
    connect((method, params) => method === "harness.catalog" ? catalog : (params as { model?: string })?.model === "Old"
      ? { validated: false, modelUnavailable: true, creditGated: true, modelError: "Member model unavailable" } : { validated: true });
    render(sheet);
    edit("#team-goal", "Build");
    await wait(40);
    check(button('[type="submit"]').disabled && button(".team-chip").textContent?.includes("Member model unavailable"), "Create ignored the member rejection");
    pickNew();
    await wait(30);
    check(!button('[type="submit"]').disabled, "New usable model stayed blocked");
  });

  await test("team creation retains a suspended effort", async render => {
    draftWorkspace();
    let agents: { suspendedControls?: { effort?: string } }[] = [];
    connect((method, params) => {
      if (method === "harness.catalog") return { ...catalog, models: [catalog.models[0], { ...catalog.models[1], efforts: [] }] };
      if (method === "team.create") agents = (params as { agents: typeof agents }).agents;
      return { validated: true, id: "created" };
    });
    useWorkspace.setState({ catalogs: {} });
    render(sheet);
    edit("#team-goal", "Build");
    await wait(40);
    click(".composer-model");
    click('.effort-stop[title^="High"]');
    flushSync(() => menuItem("New")!.click());
    await wait(30);
    click('[type="submit"]');
    check(agents[0]?.suspendedControls?.effort === "high", "Creation lost suspended High");
  });

  await test("validation parks the latest effort and restores it", async render => {
    draftWorkspace();
    setCatalog({ ...catalog, models: [catalog.models[0]!, { ...catalog.models[1]!, efforts: [] }] });
    useWorkspace.getState().updateDraft({ effort: "high" });
    let finish!: (value: unknown) => void;
    connect((method, params) => method === "harness.draftEffort" && (params as { model: string }).model === "New"
      ? new Promise(resolve => { finish = resolve; }) : { validated: true });
    render(draftComposer);
    pickNew();
    click(".composer-model");
    click('.effort-stop[title^="Low"]');
    finish({ validated: true });
    await wait(35);
    flushSync(() => defaultRow().click());
    await wait(35);
    check(draftStore.getState().launch.effort === "low", "Restoration overwrote Low with stale High");
  });

  await test("unlisted inherited effort has a keyboard reachable header reset", async render => {
    draftWorkspace();
    connect(() => ({ validated: true, effortInfo: { effective: "custom", inherited: { value: "custom" } } }));
    useWorkspace.getState().updateDraft({ effort: "high" });
    render(draftComposer);
    await wait(30);
    click(".composer-model");
    const reset = button(".picker-effort-head button");
    check(reset && reset.tabIndex === 0, "No keyboard reset for unlisted default");
    reset.focus();
    flushSync(() => reset.click());
    check(draftStore.getState().launch.effort === null, "Header reset retained the pin");
  });

  await test("keyboard search highlights its active option while focused", render => {
    draftWorkspace();
    connect(() => ({ validated: true }));
    render(draftComposer);
    click(".composer-model");
    flushSync(() => key("ArrowDown"));
    const search = button('[role="combobox"]');
    const active = document.getElementById(search.getAttribute("aria-activedescendant")!)!;
    for (const animation of active.getAnimations()) animation.finish();
    check(document.activeElement === search && active.textContent?.includes("New"), "Arrow did not move to New");
    check(getComputedStyle(active).backgroundColor !== "rgba(0, 0, 0, 0)", "Active option is transparent");
    flushSync(() => key("Escape"));
    flushSync(() => useWorkspace.getState().updateDraft({ model: "New" }));
    click(".composer-model");
    const nextSearch = button('[role="combobox"]');
    check(document.getElementById(nextSearch.getAttribute("aria-activedescendant")!)?.textContent?.includes("New"),
      "Opening search highlighted a different model");
  });

  await test("the shared card copies the command once with the remaining parameters", async render => {
    let copied = "";
    const write = navigator.clipboard.writeText;
    navigator.clipboard.writeText = async value => { copied = value; };
    try {
      render(<ChildItem item={Item.parse(commandItem)} actions={{}} harness="claude" />);
      click(".item-tool .row-toggle");
      click('[aria-label="Copy tool call"]');
      await wait(10);
      const [command, parameters] = copied.split("\n\n");
      check(command === "printf hello" && copied.split(command).length === 2, "Copy repeated or altered the command");
      check(parameters && JSON.stringify(JSON.parse(parameters)) === '{"timeout":1500}', "Copy lost the remaining parameters");
    } finally { navigator.clipboard.writeText = write; }
  });

  await test("compact effort bars retain the effective accessible name", async render => {
    render(<div className="team-field" style={{ width: 80 }}><ComposerPicker harness="codex" label="Long model name"
      options={{ models: [{ id: "test", label: "Long model name", patch: {} }], effortChip: "High" }} onModel={() => {}} onChange={() => {}} /></div>);
    await wait(40);
    const trigger = button(".composer-model");
    check(getComputedStyle(button(".effort-bars")).display !== "none", "Expected compact effort bars");
    check(trigger.getAttribute("aria-label")?.includes("High") || getComputedStyle(button(".composer-effort")).visibility === "visible",
      "Compact trigger hid High from its accessible name");
  });

  await test("streamed and settled list continuations match whole-document Markdown", async render => {
    const source = "- Example\n\n  ```js\n  const x = 1;\n  ```\n\n  Still in the list.";
    render(<Markdown text={source.slice(0, source.lastIndexOf("Still"))} replyId="nested-list" streaming />);
    for (const streaming of [true, false]) {
      render(<><Markdown text={source} replyId="nested-list" streaming={streaming} /><Markdown text={source} /></>);
      await wait(400);
      const [actual, whole] = document.querySelectorAll(".markdown");
      check(actual?.querySelector("li p:last-child")?.textContent === "Still in the list." &&
        actual.innerHTML === whole?.innerHTML, "List continuation moved outside the list");
    }
  });

  await test("visible Mermaid fences render after closing and invalid diagrams keep their source", async render => {
    const source = "flowchart TD\naccTitle: Request flow\nA[Request] --> B[Reply]\nB --> C[Review]";
    const open = "```mermaid\n" + source;
    const reply = (id: string, text: string, streaming = false) => item(id, {
      kind: "assistant_message", text, finalAnswer: true, status: streaming ? "in_progress" : "completed",
    });
    const draw = (text: string, streaming = true) => render(<main className="content" style={{ height: 480 }}>
      <Transcript transcriptId="mermaid" view={{ ...emptyView(settings, "idle"), items: [prompt,
        reply("mermaid", text, streaming), reply("after-mermaid", "After the diagram and $$x^2 + y^2 = z^2$$ and $a$."),
      ] }} />
    </main>);
    async function find<T extends HTMLElement>(selector: string) {
      for (let attempt = 0; attempt < 100; attempt++) {
        const el = document.querySelector<T>(selector);
        if (el) return el;
        await wait(30);
      }
      throw new Error("Missing " + selector + " in " + document.querySelector(".mermaid-block")?.textContent);
    }
    render(<div style={{ marginTop: 700 }}><Markdown text={open + "\n```"} reply /></div>);
    await wait(100);
    check(button(".mermaid-block pre")?.textContent === source && !button(".mermaid-image"), "An offscreen fence rendered a diagram");
    draw(open);
    check(button(".code-block pre")?.textContent === source && !button(".mermaid-block"), "An open fence did not stay as code");
    draw(open + "\n```");
    const image = await find<HTMLImageElement>(".mermaid-image");
    await image.decode();
    const frame = document.querySelector<HTMLIFrameElement>(".mermaid-runtime");
    check(frame?.getAttribute("sandbox") === "allow-scripts" && frame.contentDocument === null, "Mermaid did not run in an opaque sandbox");
    await document.fonts.ready;
    await wait(80);
    const row = button('[data-key="item:mermaid"]');
    const next = button('[data-key="item:after-mermaid"]');
    check(image.alt === "Request flow" && image.getBoundingClientRect().height > 100, "The image lost its alternative or its height");
    const svg = decodeURIComponent(image.src.split(",")[1]!);
    check(svg.includes("<style>") && svg.includes("Request"), "The sanitized diagram lost its styles or labels");
    check(row.getBoundingClientRect().bottom <= next.getBoundingClientRect().top && next.querySelectorAll("math").length === 2,
      "The diagram overlapped a measured row or dropped its math");
    click(".mermaid-actions button[aria-pressed]");
    check(button(".mermaid-block pre")?.textContent === source, "The Source toggle lost the diagram code");
    click(".mermaid-actions button[aria-pressed]");
    check(button(".mermaid-image"), "The Source toggle did not return to the diagram");
    const copied: string[] = [];
    const write = navigator.clipboard.writeText;
    navigator.clipboard.writeText = async text => { copied.push(text); };
    try {
      click('[aria-label="Copy Mermaid source"]');
      check(copied[0] === source, "Copy did not return Mermaid source");
    } finally { navigator.clipboard.writeText = write; }
    render(<TranscriptIdContext.Provider value="parallel-diagrams">
      <div style={{ display: "flex" }}>
        <div id="left-diagram"><Markdown replyId="left" text={open + "\n```"} /></div>
        <div id="right-diagram"><Markdown replyId="right" text={open + "\n```"} /></div>
      </div>
    </TranscriptIdContext.Provider>);
    await find("#left-diagram img"); await find("#right-diagram img");
    click("#left-diagram .mermaid-actions button[aria-pressed]");
    check(button("#left-diagram pre") && button("#right-diagram img") && !button("#right-diagram pre"),
      "Source state leaked to another message at the same offset");
    draw("```mermaid\nflowchart TD\nA --> [\n```", false);
    await find(".mermaid-note");
    check(button(".mermaid-block pre")?.textContent === "flowchart TD\nA --> [" && !button(".mermaid-image"),
      "An invalid diagram did not fall back to its code");
  });

  await test("reading just above the end keeps the completed work expanded", async render => {
    const items = [prompt, ...Array.from({ length: 35 }, (_, i) => item("step-" + i, { kind: "notice", text: "Step " + i, turnDetail: true, level: "info" }))];
    const view: SessionView = { ...emptyView(settings, "working"), activeTurnId: turnId, items };
    const draw = (view: SessionView) => render(<div style={{ display: "flex", height: 240 }}>
      <Transcript view={view} transcriptId="near-end" />
    </div>);
    draw(view);
    const port = button(".transcript");
    const end = port.scrollHeight - port.clientHeight;
    check(end > 80, "Fixture did not have enough transcript to scroll");
    port.scrollTop = end - 55;
    port.dispatchEvent(new Event("scroll", { bubbles: false }));
    await wait(20);
    check(button(".transcript-jump").inert, "The jump button should still be hidden near the end");
    draw(complete(view));
    check(button(".work-toggle").getAttribute("aria-expanded") === "true", "Completing the turn folded what the reader was viewing");
  });

  await test("a running turn gets its work header when it finishes", render => {
    const view: SessionView = { ...emptyView(settings, "working"), activeTurnId: turnId, items: [prompt, tool] };
    renderTranscript(render, view);
    const selector = '[data-key="work:turn"] .work-toggle';
    check(!button(selector) && button('[data-key="item:tool"]'), "A running turn showed a header instead of its step");
    renderTranscript(render, complete(view));
    check(button(selector)?.textContent?.includes("Worked for 5s"), "Finished header missing");
  });

  await test("a step keeps focus when late turn changes add the changes card", render => {
    const view = complete({ ...emptyView(settings, "working"), activeTurnId: turnId, items: [prompt, reasoning, tool] });
    renderTranscript(render, view);
    flushSync(() => button('[data-key="work:turn"] .work-toggle').click());
    flushSync(() => button('[data-key="group:think"] .row-toggle').click());
    flushSync(() => button('[data-item-id="tool"] .item-tool .row-toggle').click());
    const selector = '[data-item-id="tool"] [aria-label="Copy tool call"]';
    button(selector).focus();
    check(document.activeElement === button(selector), "The step did not receive focus");
    const changed = applySessionEvent(view, { type: "turn.changes", turnId,
      files: [{ path: "file.ts", kind: "update", movePath: null, added: 1, removed: 0 }] });
    renderTranscript(render, changed);
    check(button('[data-key="changes:turn"] .turn-changes-actions button')?.textContent === "View changes", "Missing link to the turn diff");
    check(document.activeElement === button(selector), "The step lost focus on Copy tool call");
  });

  await test("subagents open their own transcript and expose only available Stop targets", async render => {
    const session = SessionSummary.parse({ id: "parent", projectId: "p", harness: "claude", title: "Parent", cwd: "C:/work",
      nativeId: null, status: "working", settings, pendingRequests: 0, createdAt: 1, updatedAt: 1, archived: false });
    const child = { id: "child", kind: "thread", parentId: "root", rootTurnId: turnId, parentTurnId: turnId,
      title: "Inspect parser", status: "in_progress", startedAt: Date.now(), stopId: "native-turn",
      subagent: { harness: "codex", model: "child-model" }, items: [reasoning] } as const;
    const calls: unknown[] = [];
    const prior = useSessionView.getState();
    useSessionView.setState({ sessionId: session.id, snapshotSeq: 7, childrenWithItems: new Set([child.id]), loadedChildren: new Set() });
    connect((method, params) => calls.push([method, params]));
    render(<Subagents session={session} childrenWork={[{ ...child, items: [] },
      { ...child, id: "done", title: "Previous review", status: "failed", stopId: undefined, items: [] },
      { ...child, id: "offline", title: "Offline", startedAt: 1000, lastReportedAt: 4000, detached: true, stopId: undefined, items: [] },
      { ...child, id: "shell", kind: "terminal", subagent: undefined, items: [] }]} />);
    const rows = document.querySelectorAll(".subagent-row");
    check(rows[2]?.textContent?.includes("Last reported running") && rows[2]?.textContent?.includes("3s"), "Detached elapsed time advanced");
    check(rows.length === 3 && rows[0]?.textContent?.includes("child-model"), "Missing agent metadata or included a terminal");
    check(rows[1]?.textContent?.includes("Failed") && !rows[1].textContent.includes("Stop"), "Offered Stop for a finished child");
    check(!document.querySelector(".child-history"), "Fetched child transcript before opening it");
    check(rows[0]?.querySelector("button")?.getAttribute("aria-label") === "Open transcript for Inspect parser", "Transcript action lacks identity");
    const details = rows[0]!.querySelector("button")?.getAttribute("aria-describedby");
    check(details && document.getElementById(details)?.textContent?.includes("child-model"), "The transcript button did not describe its model and status");
    const stop = [...rows[0]!.querySelectorAll("button")].find(b => b.textContent === "Stop");
    check(stop, "Missing Stop for an addressable child");
    stop.click();
    check(JSON.stringify(calls) === JSON.stringify([["session.stopChild", { sessionId: "parent", childId: "child", stopId: "native-turn" }]]),
      "Stop did not address the selected child");
    click(".subagent-row button");
    check(document.querySelector(".child-history") && !document.querySelector(".subagent-row"), "Missing inspector detail");
    await wait(40);
    check(JSON.stringify(calls[1]) === JSON.stringify(["session.loadPage", { sessionId: "parent", snapshotSeq: 7, target: { kind: "child", childId: "child" } }]), "Inspector did not request the selected child page");
    click('section[aria-label="Inspect parser"] button');
    check(document.activeElement === document.querySelector(".subagent-row button"), "Back lost the selected row");
    useSessionView.setState(prior, true);
  });

  await test("Stop delegated work targets the children and individual Stop targets the child chat", async render => {
    const session = SessionSummary.parse({ id: "parent", projectId: "p", harness: "claude", title: "Parent", cwd: "C:/work",
      nativeId: null, status: "working", settings, pendingRequests: 0, createdAt: 1, updatedAt: 1, archived: false });
    const child = { ...session, id: "delegate", title: "Review helper", delegatedBy: session.id, busy: true };
    const { sessions } = useWorkspace.getState();
    const calls: unknown[] = [];
    connect((method, params) => calls.push([method, params]));
    useWorkspace.setState({ sessions: { [session.id]: session, [child.id]: child } });
    try {
      render(<Subagents session={session} childrenWork={[]} />);
      click('button[aria-label="Stop all delegated work"]');
      click('button[aria-label="Stop Review helper"]');
      check(JSON.stringify(calls) === JSON.stringify([
        ["session.stopDelegatedChildren", { sessionId: session.id }], ["session.interrupt", { sessionId: child.id }],
      ]), "Stop did not target the delegated work: " + JSON.stringify(calls));
    } finally { useWorkspace.setState({ sessions }); }
  });

  await test("delegated chats nest under their parent row, collapsed until opened or selected", async render => {
    const parent = menuSession("Parent chat", "codex");
    const child = menuSession("Child chat", "claude", { delegatedBy: parent.id, busy: true });
    menuWorkspace(null, parent, child);
    useWorkspace.setState({ sessions: { [parent.id]: parent, [child.id]: child }, selectedSessionId: null });
    render(<nav className="sidebar"><SessionRow session={parent} title={parent.title} harness={parent.harness} selected={false} /></nav>);
    check(!document.querySelector(".sidebar-delegates") && button(".session-row").querySelector(".session-subagents")?.textContent === "1 subagent",
      "The child should start collapsed, counted on its parent");
    click(".session-disclosure");
    check(document.querySelector('.sidebar-delegates .session-row[aria-label="Child chat"]'), "Expanding did not show the delegated chat");
    click(".session-disclosure");
    check(!document.querySelector(".sidebar-delegates"), "Collapsing did not hide the delegated chat");
    flushSync(() => useWorkspace.setState({ selectedSessionId: child.id }));
    check(document.querySelector(".sidebar-delegates") && button(".session-disclosure").disabled, "A selected delegated chat must stay visible");
    menuWorkspace(parent, child);
    render(<Main />);
    check(document.querySelector(".request-source")?.textContent?.includes("Waiting for Claude"), "Idle parent did not explain the outstanding child");
    click(".request-source button");
    check(useUi.getState().panelTab === "subagents", "Progress did not open the subagents panel");
    flushSync(() => useWorkspace.setState({ sessions: { [parent.id]: parent, [child.id]: { ...child, busy: false } } }));
    check(!document.querySelector(".request-source"), "Completed child left a waiting message");
    useUi.setState({ panelOpen: false });
  });

  await test("a delegated chat's start and result are rows that open the chat", async render => {
    const parent = menuSession("Parent chat", "codex");
    const child = menuSession("Child chat", "claude", { delegatedBy: parent.id });
    menuWorkspace(null, parent, child);
    useWorkspace.setState({ sessions: { [parent.id]: parent, [child.id]: child }, selectedSessionId: parent.id });
    const notice = (id: string, delegationOutcome: "started" | "failed", text: string) => ({ id, kind: "notice", level: delegationOutcome === "failed" ? "warning" : "info",
      text, delegatedSessionId: child.id, delegationOutcome, turnId: null, status: "completed", startedAt: 1, completedAt: 1 }) as Item;
    render(<div>
      <ItemView item={notice("start", "started", "Read the README.\nThen report.")} />
      <ItemView item={notice("result", "failed", "The turn failed.")} />
    </div>);
    const rows = [...document.querySelectorAll<HTMLButtonElement>("button.item-delegation")];
    check(rows.length === 2 && rows[0]!.getAttribute("aria-label") === "Open Child chat", "Each notice should be a row that opens the child chat");
    check(rows[0]!.querySelector(".delegation-detail")?.textContent === "Read the README." && rows[0]!.querySelector(".delegation-status")?.textContent === "Started",
      "The start row should show the task's first line and its status");
    check(rows[1]!.dataset.level === "warning" && rows[1]!.querySelector(".delegation-status")?.textContent === "Failed", "A failed result should read as a warning");
    flushSync(() => rows[1]!.click());
    check(useWorkspace.getState().selectedSessionId === child.id, "Clicking the row did not open the child chat");
  });

  await test("the right panel resizes from its edge and a double-click restores the default", async render => {
    draftWorkspace();
    useUi.setState({ panelTab: "details", panelWidth: null });
    render(<div className="app" style={{ width: 1200 }}><div className="app-body" style={{ display: "flex", flex: "none", width: 1200 }}><ChatPanels /></div></div>);
    const handle = button(".panel-resize");
    const width = () => useUi.getState().panelWidth;
    handle.focus();
    flushSync(() => { key("ArrowLeft"); });
    check(width() !== null && width()! > 320, "ArrowLeft did not widen the panel");
    flushSync(() => { key("ArrowLeft"); });
    const wider = width()!;
    flushSync(() => handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    check(width() === null && wider > 336, "Double-click did not restore the default width");
    useUi.setState({ panelWidth: 5000 });
    flushSync(() => { key("ArrowLeft"); });
    check(width()! <= 1200 - 440, "The panel left the conversation less than 440px");
  });

  await test("checkpoints list changed turns newest first and lead to their changes and restore", async render => {
    registerClaude();
    connect(() => undefined);
    const session = menuSession("checkpoints", "claude");
    const marker = (turnId: string, text: string) => ({ turnId, first: 0, prompt: [{ type: "text" as const, text }], promptActions: true, forkAfter: true });
    const file = { kind: "update" as const, path: "a.ts", movePath: null, added: 2, removed: 1 };
    const view = { ...emptyView(session.settings), turnChanges: { one: [file, { ...file, path: "b.ts" }], three: [file] } };
    const history = { turns: [marker("one", "First"), marker("two", "No files"), marker("three", "Last")], compacted: [], reviews: {},
      facts: { hasReply: true, hasModelPrompt: true, documentBytes: 0, documentPages: null } };
    useWorkspace.setState({ selectedSessionId: session.id, sessions: { [session.id]: session }, probesChecked: true });
    useSessionView.setState({ sessionId: session.id, view, history });
    render(<CheckpointsPanel session={session} />);
    const rows = () => [...document.querySelectorAll<HTMLElement>(".checkpoints li")];
    check(rows().map(row => row.querySelector(".file-name span")!.textContent).join() === "Last,First", "Checkpoint order");
    check(rows()[1]!.querySelector(".tool-stats")!.textContent === "+4 −2", "Checkpoint line counts");
    flushSync(() => rows()[0]!.querySelector("button")!.click());
    check(useUi.getState().panelTab === "changes" && useUi.getState().changesTarget === changesKey(session.id, { kind: "turn", turnId: "three" }),
      "A checkpoint did not open its changes");
    render(<CheckpointsPanel session={{ ...session, archived: true }} />);
    check(rows().length === 2 && !document.body.textContent!.includes("Restore files"), "An archived chat offered a restore");
  });

  await test("usage opens on the chat it came from and narrows by agent and period", async render => {
    registerClaude();
    const chat = menuSession("usage-chat", "claude");
    const requests: ParamsOf<"usage.history">[] = [];
    const group = (key: string, label: string) => ({ key, label, turns: 2, pricedTurns: 1, totalTokens: 1200, costUsd: 0.5 });
    connect((method, input) => {
      if (method === "usage.history") {
        requests.push(input as ParamsOf<"usage.history">);
        return { days: [], sessions: [group(chat.id, chat.title)], projects: [group("p", "Project")], harnesses: [group("claude", "claude")], daily: [] };
      }
      if (method === "usage.turns") return [{ turnId: "turn", recordedAt: 1, totalTokens: 700 }, { turnId: "missing", recordedAt: 2 }];
      if (method === "usage.limits") return null;
    });
    useWorkspace.setState({ sessions: { [chat.id]: chat } });
    useWorkspace.getState().openScreen("usage", chat.id);
    render(<UsageScreen />);
    await wait(15);
    check(requests.length === 1 && requests[0]!.since === undefined, "A chat's usage was limited to recent days");
    check(document.querySelector(".panel .usage-title")?.textContent === chat.title && document.querySelector(".usage-turn")?.textContent?.includes("700"),
      "The chat's turns were not shown");
    check(document.querySelector(".usage-turn:last-child")?.textContent?.includes("Usage not reported"),
      "An unreported turn needs an explanation");
    click('[aria-label="Period"] button');
    const agent = document.querySelector<HTMLSelectElement>('select[aria-label="Agent"]')!;
    agent.value = "claude";
    flushSync(() => agent.dispatchEvent(new Event("change", { bubbles: true })));
    await wait(15);
    const latest = requests.at(-1)!;
    check(latest.harness === "claude" && latest.since !== undefined && latest.since < Date.now(), "The filters were not sent");
    click('[aria-label="Group usage"] button');
    check(!document.querySelector(".panel") && document.querySelector(".screen-list")?.textContent?.includes("Project"), "Regrouping kept the old details");
  });

  await test("a site request can be answered from chat without opening the browser first", async render => {
    const bridge = window.terret;
    const session = menuSession("site");
    menuWorkspace(session);
    const prompt = { requestId: crypto.randomUUID(), site: true, label: "Access this site?", origin: "https://example.org:8443" };
    const replies: unknown[] = [];
    window.terret = { ...bridge, answerBrowser: async (id, answer) => { replies.push([id, answer]); } };
    useUi.setState({ panelOpen: false });
    useBrowserActivity.setState({ [session.id]: prompt });
    try {
      render(<ChatBrowserApproval sessionId={session.id} harness={session.harness} />);
      check(document.querySelector(".request-card .browser-origin")?.textContent === prompt.origin, "Missing exact site");
      check(!replies.length, "Showing the prompt answered it");
      click(".request-actions button:last-child");
      await waitForUi(() => useUi.getState().panelOpen, "Allow did not show the browser");
      check(useUi.getState().panelTab === "browser" && !document.querySelector(".browser-origin"), "Duplicated site prompt");
      check(JSON.stringify(replies) === JSON.stringify([[session.id, { type: "answer", requestId: prompt.requestId, allow: true }]]), "Wrong browser approval");
    } finally {
      render(null);
      useBrowserActivity.setState({ [session.id]: undefined });
      useUi.setState({ panelOpen: false });
      window.terret = bridge;
    }
  });

  await test("browser tabs keep the selected page in view and the address field focused", async render => {
    const bridge = window.terret;
    const tabs = Array.from({ length: 6 }, (_, i) => ({
      id: crypto.randomUUID(), title: "Sample " + i, url: "", loading: false, back: false, forward: false, local: false,
    }));
    let active: string = tabs[0]!.id;
    window.terret = { ...bridge, onBrowser: () => () => {}, browser: async (sessionId, action) => {
      if (action.type === "select") active = action.tabId;
      if (action.type === "new") active = tabs.at(-1)!.id;
      return { sessionId, active, tabs, access: "off", origins: [] };
    } };
    try {
      render(<div style={{ width: 320, height: 480 }}><BrowserPanel sessionId="tabs" /></div>);
      const selected = () => button(".browser-tab[data-selected=true]");
      await waitForUi(() => !!selected(), "The tab strip did not load");
      click('[aria-label="New tab"]');
      await waitForUi(() => selected() === button(".browser-tab:last-child"), "The new tab was not selected");
      const strip = button(".browser-tabs");
      check(strip.scrollLeft > 0 && selected().getBoundingClientRect().right <= strip.getBoundingClientRect().right + 1,
        "The selected tab was offscreen");
      check(document.activeElement?.matches(".browser-row input"), "The address field lost focus");
      button(".browser-tab:last-child button").focus();
      key("Home");
      await waitForUi(() => selected() === button(".browser-tab:first-child"), "Home did not select the first tab");
      check(strip.scrollLeft === 0, "The first tab was offscreen");
    } finally { render(null); window.terret = bridge; }
  });

  await test("panel tabs switch, expand over the conversation and fall back when their feature goes away", async render => {
    registerClaude();
    const session = menuSession("panes", "claude");
    useWorkspace.setState({ selectedSessionId: session.id, sessions: { [session.id]: session }, probesChecked: true });
    useUi.setState({ panelOpen: true, panelTab: "goal", panelExpanded: false });
    render(<div className="app-body" data-overlay-panel="true"><ChatPanels /></div>);
    const close = button('[aria-label="Close panel"]');
    check(close.innerText === "Close", "An overlay needs a visible close action");
    document.querySelector<HTMLElement>(".app-body")!.dataset.overlayPanel = "false";
    check(close.innerText === "", "A docked panel should use the compact icon");
    const title = () => document.querySelector(".panel-header h2")?.textContent;
    check(title() === "Details" && !document.querySelector('[role=tab][aria-label="Goal"]'), "A missing feature kept its tab");
    button('[role=tab][aria-selected="true"]').focus();
    flushSync(() => { key("ArrowRight"); });
    check(title() === "Changes" && document.activeElement?.getAttribute("aria-label") === "Changes", "The arrow keys did not switch the panel");
    click('[aria-label="Expand panel"]');
    check(useUi.getState().panelExpanded, "The panel did not expand");
    click('[aria-label="Close panel"]');
    check(!useUi.getState().panelOpen && !useUi.getState().panelExpanded, "A closed panel would reopen over the conversation");
  });

  await test("child history loads on expansion", async render => {
    const prior = useSessionView.getState();
    const view: SessionView = { ...emptyView(settings), items: [prompt], children: [{ id: "child", title: "Inspect",
      kind: "task", parentId: "root", rootTurnId: turnId, parentTurnId: turnId, status: "completed", items: [] }] };
    const requests: unknown[] = [];
    connect((method, params) => { if (method === "session.loadPage") requests.push(params); });
    try {
      useSessionView.setState({ sessionId: "fixture", start: 0, snapshotSeq: 3, childrenWithItems: new Set(["child"]), view, history: {
        turns: [], compacted: [], reviews: {}, facts: { hasReply: true, hasModelPrompt: true, documentBytes: 0, documentPages: 0 } } });
      render(<TranscriptActionsContext.Provider value={{ historySessionId: "fixture" }}>
        <Transcript transcriptId="fixture" sessionId="fixture" view={view} />
      </TranscriptActionsContext.Provider>);
      await wait(40);
      check(requests.length === 0, "A collapsed child fetched transcript items");
      click(".child-work > summary");
      await wait(40);
      check(JSON.stringify(requests) === JSON.stringify([{ sessionId: "fixture", snapshotSeq: 3, target: { kind: "child", childId: "child" } }]),
        "Expanding a child should fetch just its history");
    } finally { useSessionView.setState(prior, true); }
  });

  await test("reconnect keeps an older row at its reading offset with fresh contents", async render => {
    const prior = useSessionView.getState(), workspace = useWorkspace.getState();
    const items = Array.from({ length: 120 }, (_, i) => item("saved-" + i, { turnId: "t" + i, kind: "notice", level: "info", text: "Saved " + i }));
    const view = { ...emptyView(settings), items };
    const history = { turns: items.map((m, first) => ({ turnId: m.turnId!, first, promptActions: false, forkAfter: false })),
      compacted: [], reviews: {}, facts: { hasReply: false, hasModelPrompt: false, documentBytes: 0, documentPages: 0 } };
    const listeners = new Map<string, (e: unknown) => void>();
    let generation = 0;
    useWorkspace.setState({ selectedSessionId: "reader" });
    useSessionView.setState({ sessionId: null });
    const fresh = items.map((m, i) => i === 24 ? item(m.id, { ...m, text: "Fresh 24" }) : m);
    const client = { on(name: string, cb: (e: unknown) => void) { listeners.set(name, cb); return () => {}; },
      async request(method: string) {
        if (method === "session.subscribe") {
          generation++;
          return { summary: { id: "reader" }, seq: generation, start: generation === 1 ? 0 : 60, history, childrenWithItems: [],
            view: generation === 1 ? view : { ...view, items: fresh.slice(60) } };
        }
        if (method === "session.loadPage") {
          listeners.get("session.page")!({ sessionId: "reader", snapshotSeq: generation, start: 0,
            items: fresh.slice(0, 60), target: { kind: "older", before: 60 } });
        }
      } } as unknown as TerretClient;
    useConnection.setState({ client });
    let off = bindSessionView();
    const ref = createRef<TranscriptNavigation>();
    function Reader() {
      const selected = useSessionView(s => s.view);
      return selected && <div style={{ display: "flex", height: 240 }}><Transcript ref={ref} transcriptId="reader" view={selected} /></div>;
    }
    try {
      await wait(0);
      render(<Reader />);
      check(ref.current!.scrollToItem("saved-24"), "Could not select the older row");
      await wait(100);
      const row = button('[data-key="item:saved-24"]');
      const y = row.getBoundingClientRect().top;
      off();
      useConnection.setState({ client: { ...client } as TerretClient });
      off = bindSessionView();
      await wait(100);
      check(useSessionView.getState().snapshotSeq === 2 && row.textContent?.includes("Fresh 24"), "Reconnect kept stale content");
      check(row.isConnected && Math.abs(row.getBoundingClientRect().top - y) < 2 && document.activeElement === row,
        "Reconnect lost the reading anchor or focus");
    } finally { off(); useSessionView.setState(prior, true); useWorkspace.setState(workspace, true); }
  });

  await test("Tab and Enter retain paging focus until the first newly loaded row", async render => {
    const prev = useSessionView.getState();
    const press = (window as unknown as { pressKey(key: string): Promise<void> }).pressKey;
    const messages = Array.from({ length: 60 }, (_, i) => item("page-" + i, { kind: "notice", level: "info", text: "Row " + i }));
    let release: (() => void) | undefined;
    connect(async method => {
      if (method !== "session.loadPage") return;
      await new Promise<void>(resolve => { release = resolve; });
      useSessionView.setState(s => ({ start: s.start - 20, view: { ...s.view!, items: messages.slice(s.start - 20) } }));
    });
    function Paged() {
      const view = useSessionView(s => s.view)!;
      return <div style={{ display: "flex", height: 240 }}><TranscriptActionsContext.Provider value={{ historySessionId: "keys" }}>
        <Transcript view={view} transcriptId="keys" />
      </TranscriptActionsContext.Provider></div>;
    }
    try {
      useSessionView.setState({ sessionId: "keys", start: 40, snapshotSeq: 1,
        view: { ...emptyView(settings), items: messages.slice(40) },
        history: { turns: [], compacted: [], reviews: {}, facts: { hasReply: false, hasModelPrompt: false, documentBytes: 0, documentPages: 0 } } });
      render(<Paged />);
      button(".transcript").focus();
      await press("Tab");
      const load = button('.history-loader button');
      check(load && document.activeElement === load, "Tab missed the paging control");
      for (const start of [20, 0]) {
        await press("Enter");
        check(load.getAttribute("aria-disabled") === "true", "Enter did not activate the focused button");
        check(document.activeElement === load, "Loading dropped keyboard focus");
        release!();
        await wait(70);
        check(useSessionView.getState().start === start, "Enter failed to load the page");
        if (start) check(document.activeElement === load, "Intermediate page lost focus");
      }
      check(!load.isConnected && document.activeElement === button('[data-key="item:page-0"]'), "Last page lost the reader's keyboard position");
    } finally { useSessionView.setState(prev, true); }
  });

  await test("empty child rows take no space", async render => {
    const childItems = Array.from({ length: 40 }, (_, i) => item("child-" + i, { kind: "assistant_message", text: i < 35 ? "" : "Reply " + i }));
    const child = { kind: "task" as const, id: "empty", parentId: "root", title: "Empty rows", status: "completed" as const,
      parentTurnId: null, rootTurnId: null, items: childItems };
    render(<ChildHistory child={child} actions={{}} transcriptOnly />);
    const rows = [...document.querySelectorAll<HTMLElement>(".child-history > [data-item-id]")];
    check(rows.length === 40 && rows.slice(0, 35).every(row => row.offsetHeight === 0), "Empty child rows took space");
    check(rows[35]!.textContent?.includes("Reply 35"), "The first reply did not render");
  });

  await test("delivery and code choices stay independent and survive reopening the chat", async render => {
    const ref = createRef<TranscriptNavigation>();
    const note = "[Team: Theo in #work (#1). Sent by an agent, not the user.]\n> Details\n\n";
    const delivery = item("delivery", { kind: "user_message", origin: "agent", sender: "Theo", input: [{ type: "text", text: note + note }] });
    const code = item("code", { kind: "assistant_message", finalAnswer: true, text: "~~~\na\n~~~\n\n~~~\nb\n~~~" });
    const otherCode = item("other-code", { kind: "assistant_message", turnId: "other", finalAnswer: true, text: code.kind === "assistant_message" ? code.text : "" });
    const direct = item("direct", { kind: "user_message", origin: "you", input: [{ type: "text", text: "Show me the code." }] });
    const items = [delivery, direct, code, otherCode, ...Array.from({ length: 100 }, (_, i) =>
      item("later-" + i, { kind: "notice", level: "info", text: "Later " + i }))];
    const open = () => render(<div style={{ display: "flex", height: 300 }}><Transcript ref={ref} view={{ ...emptyView(settings), items }} transcriptId="memory" /></div>);
    open();
    const visit = async () => { ref.current!.scrollToItem("delivery"); await wait(100); };
    await visit();
    const cards = () => document.querySelectorAll<HTMLButtonElement>(".fabric-card button");
    const wraps = () => document.querySelectorAll<HTMLButtonElement>('[aria-label="Wrap code"]');
    flushSync(() => cards()[1]!.click());
    flushSync(() => wraps()[1]!.click());
    render(<div />);
    check(!cards().length && !wraps().length, "The chat did not close");
    open();
    await visit();
    check(cards()[0]?.getAttribute("aria-expanded") === "false" && cards()[1]?.getAttribute("aria-expanded") === "true",
      "Sibling delivery blocks shared or lost their disclosure");
    check(wraps()[0]?.getAttribute("aria-pressed") === "false" && wraps()[1]?.getAttribute("aria-pressed") === "true",
      "Sibling code blocks shared or lost their wrap choice");
    check(wraps()[3]?.getAttribute("aria-pressed") === "false", "An unrelated reply at the same offset inherited wrapping");
  });

  await test("inline actions match deliveries and a native final answer", render => {
    const prior = useSessionView.getState();
    const inputs = ["you", "agent", "fabric"].map(origin => item(origin, { turnId: origin, kind: "user_message", origin,
      input: [{ type: "text", text: origin }] }));
    const items = [...inputs, item("reply", { turnId: "failed", kind: "assistant_message", text: "Here is the result so far.", finalAnswer: true }),
      item("more", { turnId: "failed", kind: "reasoning", text: "Checking after steer" }),
      item("turn-error-failed", { turnId: "failed", kind: "error", message: "Read failed" })];
    const view = { ...emptyView(settings), items };
    const history = { turns: inputs.map((m, i) => ({ turnId: m.id, first: i, promptId: m.id, promptActions: m.id === "you",
      prompt: [{ type: "text" as const, text: m.id }], forkAfter: false })), compacted: [], reviews: {},
      facts: { hasModelPrompt: true, hasReply: true, documentBytes: 0, documentPages: 0 } };
    const points: unknown[] = [];
    try {
      useSessionView.setState({ sessionId: "actions", start: 0, view, history: { ...history,
        turns: [...history.turns, { turnId: "failed", first: 3, forkAfter: true, promptActions: false }] } });
      render(<TranscriptActionsContext.Provider value={{ historySessionId: "actions", fork: p => points.push(p), rewind() {} }}>
        <Transcript view={view} transcriptId="actions" />
      </TranscriptActionsContext.Provider>);
      for (const m of inputs) {
        const menu = document.querySelector<HTMLButtonElement>('[data-key="item:' + m.id + '"] [aria-label="Prompt actions"]');
        if (menu) flushSync(() => menu.click());
        check(!!menuItem("Rewind to here…") === (m.id === "you"), "Rewind differed for " + m.id);
        if (menu) flushSync(() => menu.click());
      }
      click('[data-key="item:reply"] [aria-label="Fork from here"]');
      check(points.length === 1 && JSON.stringify(points[0]) === JSON.stringify({ turnId: "failed", position: "after" }),
        "The final answer forked from the wrong boundary");
    } finally { useSessionView.setState(prior, true); }
  });

  await test("find and the rail navigate unloaded and unmounted messages", async render => {
    const prior = useSessionView.getState();
    const messages = Array.from({ length: 180 }, (_, i) => item("row" + i, { turnId: "t" + i,
      kind: i % 2 ? "assistant_message" : "user_message", text: i === 3 ? "Earlier text.\n\n".repeat(60) + "First **reply**\n\nNext paragraph" : "Reply " + i,
      input: [{ type: "text", text: "Prompt " + i }] }));
    const marks = [{ id: "row2", position: 2, preview: "Prompt 2" }, { id: "row130", position: 130, preview: "Prompt 130" }];
    connect((method, args) => {
      if (method === "session.find" && (args as ParamsOf<"session.find">).itemId === "row3") return [{ id: "row3", position: 3, preview: "" }];
      if (method === "session.find") return (args as { query: string }).query ? [{ id: "row3", position: 3, preview: "First reply Next paragraph" }] : marks;
      if (method === "session.loadPage") useSessionView.setState(s => ({ start: 0, view: { ...s.view!, items: messages } }));
    });
    function Paged() {
      const view = useSessionView(s => s.view)!;
      return <div style={{ display: "flex", height: 240 }}><TranscriptActionsContext.Provider value={{ historySessionId: "find" }}>
        <Transcript view={view} transcriptId="find" /></TranscriptActionsContext.Provider></div>;
    }
    try {
      useSessionView.setState({ sessionId: "find", snapshotSeq: 7, start: 100, view: { ...emptyView(settings), items: messages.slice(100) } });
      render(<Paged />);
      await wait(30);
      flushSync(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, cancelable: true })));
      edit('input[aria-label="Find in conversation"]', "reply   next");
      await wait(140);
      key("Enter"); await wait(120);
      const landed = (id: string) => {
        const row = button('[data-key="item:' + id + '"]'), port = button(".transcript").getBoundingClientRect();
        return row && row.getBoundingClientRect().bottom > port.top && row.getBoundingClientRect().top < port.bottom;
      };
      check(landed("row3"), "Find did not load and scroll to the earlier result");
      check(document.activeElement === button('input[type="search"]'), "Find moved focus off the field");
      key("Enter"); await wait(30);
      check(document.activeElement === button('input[type="search"]'), "Find lost focus on the next Enter");
      const highlight = [...CSS.highlights.get("conversation-find") ?? []][0];
      check(highlight?.startContainer.textContent === "reply" && highlight?.endContainer.textContent === "Next paragraph" && highlight.endOffset === 4,
        "Find did not highlight the match across paragraphs");
      const viewport = button(".transcript").getBoundingClientRect();
      const match = highlight.getClientRects()[0]!;
      check(match.top >= viewport.top && match.bottom <= viewport.bottom, "Find left the match below the viewport");
      const rail = button(".prompt-rail");
      rail.focus(); flushSync(() => key("End")); flushSync(() => key("Enter")); await wait(120);
      check(landed("row130"), "The rail did not reach the unmounted prompt");
      check(document.activeElement === button('[data-item-id="row130"]'), "The rail did not focus the prompt");
      flushSync(() => useWorkspace.setState({ messageTarget: { sessionId: "find", itemId: "row3", query: "" } }));
      await waitForUi(() => landed("row3"), "A source link did not land on the referenced reply");
    } finally { useSessionView.setState(prior, true); }
  });

  await test("a selection in an earlier reply can be quoted with a reply by keyboard", async render => {
    draftWorkspace();
    connect(method => method === "harness.catalog" ? catalog : undefined);
    const messages = Array.from({ length: 120 }, (_, i) => item("quote-" + i, { turnId: "quote-turn-" + i,
      kind: "assistant_message", text: "Line one of reply " + i + "\n\nLine **two**", finalAnswer: true }));
    const view = { ...emptyView(settings), items: messages };
    const composer = createRef<ComposerHandle>();
    const id = "quoted", quoteButton = ".reply-selection-toolbar button";
    setDrafts({ [id]: { ...emptyDraft, text: "Existing draft" } });
    render(<main className="content">
      <div style={{ display: "flex", height: 255, flex: "none" }}>
        <Transcript view={view} transcriptId={id} quote={{ cli: "Claude Code", quote: (text, reply) => composer.current?.quote(text, reply) ?? false }} />
      </div>
      <div className="content-composer"><Composer ref={composer} target={{ ...sessionTarget, sessionId: id, settings }}
        onSend={async () => {}} onSettings={() => {}} /></div>
    </main>);
    const reply = (i: number) => document.querySelector('[data-key="item:quote-' + i + '"] .markdown');
    await wait(40);
    const port = button(".transcript");
    port.scrollTo({ top: 0, behavior: "instant" });
    await wait(110);
    port.focus({ preventScroll: true });
    const source = reply(0);
    check(source, "The selected message did not stay mounted after scrolling");
    const paragraphs = source.querySelectorAll("p"), end = paragraphs[1]!.querySelector("strong")!.firstChild!;
    const selection = window.getSelection()!;
    const select = (last: Node, offset: number) => {
      const range = document.createRange();
      range.setStart(paragraphs[0]!.firstChild!, 0);
      range.setEnd(last, offset);
      selection.removeAllRanges();
      selection.addRange(range);
    };
    const other = reply(1)?.querySelector("p")?.firstChild;
    check(other, "A neighboring reply was unavailable");
    select(other, 2);
    await wait(40);
    check(!button(quoteButton), "A selection spanning replies offered a quote");
    select(end, 3);
    await wait(45);
    check(button(quoteButton), "The selected reply had no toolbar: " + JSON.stringify({
      text: selection.toString(), source: source.getBoundingClientRect(), transcript: button(".transcript").getBoundingClientRect(),
    }));
    const { pressKey } = window as unknown as { pressKey(key: string): Promise<void> };
    await pressKey("Tab");
    check(document.activeElement === button(quoteButton), "Tab did not reach the quote action");
    await pressKey("Enter");
    await wait(35);
    const field = document.querySelector<HTMLInputElement>(".reply-quote-field input");
    check(field && document.activeElement === field && field.placeholder === "Reply to Claude Code", "Quote did not open its reply field");
    const quoted = "Line one of reply 0\n\nLine two";
    check(document.querySelector(".reply-quote-preview")?.textContent === quoted, "The popover did not preview the quote");
    document.execCommand("insertText", false, "Why?");
    await pressKey("Enter");
    await wait(35);
    const current = draftStore.getState().drafts[id];
    check(current?.text === "Existing draft" && JSON.stringify(current.quotes) === JSON.stringify([{ text: quoted, reply: "Why?" }]),
      "The quote was not added as a chip: " + JSON.stringify(current));
    check(document.querySelector(".chip-quote .chip-badge")?.textContent === "With reply", "The chip did not mark its reply");
    check(document.activeElement === document.querySelector(".composer-input") && !document.querySelector(".reply-quote-popover"), "Quote did not return focus to the composer");
  });

  await test("prompt actions use the original Markdown input", async render => {
    const original = "# Review&#x20;this\n\n\\- *example*";
    const input = [{ type: "text", text: original }];
    const prompt = item("markdown", { kind: "user_message", input });
    const view = complete({ ...emptyView(settings, "working"), activeTurnId: turnId, items: [prompt] });
    const forwarded: unknown[] = [];
    const actions: TranscriptActions = {
      fork: (_point, input) => forwarded.push(input),
      rewind: (_turnId, input) => forwarded.push(input),
    };
    let copied: string | undefined;
    const write = navigator.clipboard.writeText;
    navigator.clipboard.writeText = async value => { copied = value; };
    try {
      render(<TranscriptActionsContext.Provider value={actions}>
        <Transcript view={view} transcriptId="fixture" sessionId="fixture" />
      </TranscriptActionsContext.Provider>);
      for (const action of ["Copy", "Edit in a new session", "Rewind to here…"]) {
        flushSync(() => button('[aria-label="Prompt actions"]').click());
        const row = menuItem(action);
        check(row, `Missing ${action}`);
        flushSync(() => row.click());
        await wait(20);
      }
      check(copied === original, "Copy altered the original input");
      check(JSON.stringify(forwarded) === JSON.stringify([input, input]), "Edit or rewind altered the original input");
    } finally {
      navigator.clipboard.writeText = write;
    }
  });

  await test("sidebar and title share one session menu and return focus to their opener", async render => {
    draftWorkspace();
    connect(method => {
      if (method === "harness.catalog") return catalog;
      if (method === "terminal.command.state") return { running: null, pending: [] };
      if (method === "session.queue.list") return [];
    });
    const session = SessionSummary.parse({ id: "row", projectId: "p", harness: "claude", title: "Review layout", cwd: "C:/repo",
      status: "working", settings, nativeId: null, pendingRequests: 0, createdAt: 1, updatedAt: 1, archived: false });
    useWorkspace.setState({ sessions: { [session.id]: session }, selectedSessionId: session.id, loaded: true, probesChecked: true });
    render(<><button id="before">Before</button><nav className="sidebar"><SessionRow session={session} title={session.title} harness={session.harness}
      selected /></nav><SessionHeader title={session.title} /><Main /></>);
    button("#before").focus();
    await (window as unknown as { pressKey(key: string): Promise<void> }).pressKey("Tab");
    const row = button(".session-row");
    check(document.activeElement === row && row.ariaLabel === session.title && row.ariaDescription === "Claude Code · working", "Row name or description");
    let actions = "";
    for (const via of ["keyboard", "context", "more", "title"]) {
      if (via === "keyboard") key("ArrowDown");
      if (via === "context") row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      if (via === "more") { button(".session-more").focus(); click(".session-more"); }
      if (via === "title") click(".titlebar-menu");
      await wait(25);
      const menus = document.querySelectorAll('.session-actions-popup:not([inert]) [role="menu"]');
      check(menus.length === 1 && menus[0]!.querySelector(".menu-header")?.textContent === "Claude Code", via + " menu missing: " + document.body.innerText.slice(0, 400));
      check(document.activeElement === menus[0], via + " did not focus the menu");
      if (!actions) actions = menus[0]!.textContent!;
      check(menus[0]!.textContent === actions, via + " actions differ");
      flushSync(() => key("Escape"));
      check(document.activeElement === (via === "title" ? button(".titlebar-menu") : via === "more" ? button(".session-more") : row), via + " focus lost");
    }
  });

  await test("Delete stays highlighted when delayed history adds Open in CLI for either harness", async render => {
    for (const harness of ["claude", "codex"]) for (const background of [false, true]) {
      const target = menuSession("target", harness, { nativeId: "thread" });
      const selected = background ? menuSession("reader") : target;
      menuWorkspace(selected, target);
      const history = { turns: [], compacted: [], reviews: {}, facts: { hasReply: true, hasModelPrompt: false, documentBytes: 0, documentPages: 0 } };
      const snapshot = { summary: target, view: emptyView(settings), history, seq: 1, start: 0, childrenWithItems: [] };
      const delayedSnapshot = Promise.withResolvers<SessionSnapshot>();
      const actions: string[] = [];
      connect((method, params) => {
        if (method === "session.subscribe") {
          check((params as ParamsOf<"session.subscribe">).sessionId === selected.id, "Menu subscribed to a background transcript");
          return background ? { ...snapshot, summary: selected } : delayedSnapshot.promise;
        }
        if (method === "session.hasReply") return delayedSnapshot.promise.then(snap => snap.history.facts.hasReply);
        if (method === "session.archive" || method === "session.canDeleteNative") actions.push(method);
        return false;
      });
      const unbind = bindSessionView();
      try {
        render(<><nav className="sidebar">{sessionRow(target)}</nav><SessionHeader title={selected.title} /></>);
        click(background ? actionButton(target) : ".titlebar-menu");
        check(!sessionMenu()?.textContent?.includes("Open in CLI"), "Open in CLI appeared before the reply was known");
        flushSync(() => key("End"));
        const deleteId = sessionMenu().getAttribute("aria-activedescendant");
        check(deleteId === menuItem("Delete…")?.id, "End did not highlight Delete");
        delayedSnapshot.resolve(snapshot);
        await wait(25);
        check(sessionMenu().textContent?.includes("Open in CLI"), "Delayed history did not add Open in CLI");
        check(sessionMenu().getAttribute("aria-activedescendant") === deleteId && menuItem("Delete…")?.classList.contains("is-active"),
          "Inserted command moved the highlight from Delete");
        flushSync(() => key("Enter"));
        await wait(25);
        check(JSON.stringify(actions) === '["session.canDeleteNative"]' && button('[aria-label="Delete conversation?"]')?.textContent?.includes(target.title),
          "Enter did not open the Delete confirmation");
        check(useWorkspace.getState().selectedSessionId === selected.id, "Opening commands changed the selected transcript");
      } finally { unbind(); render(null); }
    }
  });

  await test("opening row actions preserves denial feedback and the chosen request", async render => {
    const reader = menuSession("Reader"), other = menuSession("Other", "codex");
    menuWorkspace(reader, other);
    useWorkspace.setState({ selectedRequestId: "second" });
    useSessionView.setState({ sessionId: reader.id, view: { ...emptyView(settings), requests: [commandApproval("first"), commandApproval("second")] } });
    const response = Promise.withResolvers<void>();
    connect((method, params) => {
      if (method === "session.respond") {
        check((params as ParamsOf<"session.respond">).response.kind === "decision", "Unexpected approval response");
        return response.promise;
      }
      if (method === "session.queue.list") return [];
    });
    render(<><nav className="sidebar">{[reader, other].map(sessionRow)}</nav><SessionHeader title={reader.title} /><Main /></>);
    const feedbackButton = () => [...document.querySelectorAll<HTMLButtonElement>(".request-actions button")]
      .find(button => button.textContent?.includes("Deny with feedback"))!;
    flushSync(() => feedbackButton().click());
    edit(".request-card input", "Keep this draft");
    const input = document.querySelector<HTMLInputElement>(".request-card input");
    for (const target of [other, reader]) {
      const row = button(`.session-row[aria-label="${target.title}"]`);
      flushSync(() => row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
      check(sessionMenu() && input?.isConnected && input.value === "Keep this draft", "Opening actions discarded approval feedback");
      check(useWorkspace.getState().selectedSessionId === reader.id && useWorkspace.getState().selectedRequestId === "second",
        "Opening actions changed the transcript or active request");
      flushSync(() => key("Escape"));
    }
    flushSync(() => feedbackButton().click());
    check(input?.disabled && feedbackButton().disabled, "The submitted denial feedback was still editable");
    response.reject(new Error("Disconnected"));
    await wait(20);
    check(!input.disabled && input.value === "Keep this draft", "A failed denial lost the editable draft");
  });

  await test("native-only action imports yield to Ctrl+K, Escape, and outside clicks", async render => {
    const reader = menuSession("Reader"), imported = menuSession("Native", "codex", { nativeId: "thread" });
    for (const dismissal of ["search", "escape", "outside", "none"]) {
      menuWorkspace(reader);
      useUi.getState().setBrowser(null);
      useWorkspace.setState({ projects: [Project.parse({ id: "p", name: "Repo", path: reader.cwd, pinned: true, createdAt: 1 })] });
      const native = SyncedConversation.parse({ ...imported, customTitle: null, removedAt: null, hidden: false, sessionId: null });
      const pending = Promise.withResolvers<SessionSummary>();
      let imports = 0;
      useConnection.setState({ settings: applySettingsPatch(defaultSettings(), { integrations: { syncConversations: true } }) });
      connect(method => {
        if (method === "nativeSessions.open") { imports++; return pending.promise; }
        if (method === "nativeSessions.synced") return [native];
        if (method === "nativeSessions.browse") return { rows: [], unavailable: [] };
        if (method === "project.sidebarFolders") return { missing: [], repositories: {} };
      });
      function Shell() {
        const browser = useUi(s => s.browser);
        const setBrowser = useUi(s => s.setBrowser);
        useWindowShortcuts({ search: () => setBrowser({}) }, true);
        return <><div className="app"><button id="outside">Outside</button><Sidebar onNewSession={() => {}} />
          <SessionHeader title={reader.title} /></div>{browser && <ConversationBrowser onClose={() => setBrowser(null)} />}</>;
      }
      render(<Shell />);
      await wait(25);
      button(actionButton(imported)).focus();
      click(actionButton(imported));
      check(imports === 1, "Opening native-only actions did not import");
      if (dismissal === "search") {
        flushSync(() => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true })));
        check(document.activeElement?.closest('dialog[open]'), "Ctrl+K did not focus the sheet");
      } else if (dismissal === "escape") flushSync(() => key("Escape"));
      else if (dismissal === "outside") click("#outside");
      pending.resolve(imported);
      await wait(25);
      check(useWorkspace.getState().selectedSessionId === reader.id, "Native action import took over the transcript");
      if (dismissal === "none") check(sessionMenu() === document.activeElement, "An uninterrupted import did not open its menu");
      else check(!sessionMenu(), "Dismissed native import reopened a menu");
      if (dismissal === "search") check(document.activeElement?.closest('dialog[open]'), "Late import stole sheet focus");
      render(null);
    }
    useUi.getState().setBrowser(null);
  });

  await test("an incoming default-deny approval keeps focus in either session menu", async render => {
    const session = menuSession("Approval");
    menuWorkspace(session);
    let responses = 0;
    connect(method => {
      if (method === "session.respond") responses++;
      if (method === "session.queue.list") return [];
    });
    for (const opener of [actionButton(session), ".titlebar-menu"]) {
      useSessionView.setState({ sessionId: session.id, view: emptyView(settings) });
      render(<><nav className="sidebar">{sessionRow(session)}</nav><SessionHeader title={session.title} /><Main /></>);
      click(opener);
      flushSync(() => useSessionView.setState({ view: { ...emptyView(settings), requests: [commandApproval(opener, true)] } }));
      await wait(0);
      check(button(".approval-actions button") && document.activeElement === sessionMenu(), "An incoming approval took popup focus");
      flushSync(() => key("Escape"));
      check(!sessionMenu() && responses === 0, "Escape denied the request instead of dismissing actions");
      render(null);
    }
  });

  await test("delayed archive clears only its own selected session", async render => {
    const first = menuSession("First"), second = menuSession("Second", "codex");
    for (const navigate of [true, false]) {
      menuWorkspace(first, second);
      const pending = Promise.withResolvers<{ keptFolder: null }>();
      connect((method, params) => {
        if (method === "session.archive") {
          check((params as ParamsOf<"session.archive">).sessionId === first.id, "Archive used the wrong target");
          return pending.promise;
        }
      });
      render(<><nav className="sidebar">{[first, second].map(sessionRow)}</nav><SessionHeader title={first.title} /></>);
      click(".titlebar-menu");
      flushSync(() => menuItem("Archive")!.click());
      if (navigate) click('.session-row[aria-label="Second"]');
      pending.resolve({ keptFolder: null });
      await wait(25);
      check(useWorkspace.getState().selectedSessionId === (navigate ? second.id : null), "Archive cleared the wrong selection");
      render(null);
    }
  });

  await test("a failed rename keeps its text and target for retry", async render => {
    const reader = menuSession("Reader"), target = menuSession("Previous title", "codex");
    menuWorkspace(reader, target);
    const failing = Promise.withResolvers<void>(), succeeding = Promise.withResolvers<void>();
    const writes: ParamsOf<"session.rename">[] = [];
    connect((method, params) => {
      if (method !== "session.rename") return;
      writes.push(params as ParamsOf<"session.rename">);
      return writes.length === 1 ? failing.promise : succeeding.promise;
    });
    render(<div className="app"><nav className="sidebar">{sessionRow(target)}</nav><SessionHeader title={reader.title} /></div>);
    click(actionButton(target));
    flushSync(() => menuItem("Rename…")!.click());
    const input = '[aria-label="Session title"]', submit = '[aria-label="Rename session"] button[type="submit"]';
    edit(input, "  A better title  ");
    click(submit);
    check(button(submit).disabled && button(input), "Rename closed before the save finished");
    failing.reject(new Error("Connection lost"));
    await wait(25);
    check(document.querySelector<HTMLInputElement>(input)?.value === "  A better title  " && button('[role="alert"]')?.textContent === "Connection lost",
      "A failed rename lost the entered title or its error");
    click(submit);
    succeeding.resolve();
    await wait(25);
    check(!button(submit) && writes.length === 2 && writes.every(w => w.sessionId === target.id && w.title === "A better title"), "Rename retry used the wrong title or target");
    check(useWorkspace.getState().selectedSessionId === reader.id, "Renaming in the sidebar changed the transcript");
    check(document.activeElement === button(actionButton(target)), "Rename did not return focus to its opener");
  });

  await test("archived members can Restore and sessions with required team checkpoints cannot Delete", async render => {
    const member = menuSession("Member", "claude", { archived: true, teamMember: true, deleteBlockedByTeam: true });
    const former = menuSession("Former member", "codex", { deleteBlockedByTeam: true });
    const writes: { method: string; params: unknown }[] = [];
    connect((method, params) => { writes.push({ method, params }); });
    for (const target of [member, former]) {
      menuWorkspace(target);
      render(<><nav className="sidebar">{sessionRow(target)}</nav><SessionHeader title={target.title} /></>);
      for (const opener of [actionButton(target), ".titlebar-menu"]) {
        click(opener);
        const compact = [...sessionMenu().querySelectorAll("button")].find(b => b.querySelector(".menu-label")?.textContent === "Compact");
        check(compact?.disabled === target.archived && menuItem("Delete…")?.disabled, "Menu offered a command the team cannot use");
        check(!!menuItem("Restore") === target.archived && !!menuItem("Archive") !== target.archived, "Menu offered the wrong archive command");
        flushSync(() => menuItem("Delete…")!.click());
        check(!button('[aria-label="Delete conversation?"]'), "A protected team session reached Delete confirmation");
        flushSync(() => key("Escape"));
      }
      if (target.archived) {
        click(actionButton(target));
        flushSync(() => menuItem("Restore")!.click());
        await wait(0);
        check(useWorkspace.getState().selectedSessionId === member.id, "Restore cleared the selection");
      }
      render(null);
    }
    check(JSON.stringify(writes.filter(w => w.method === "session.archive" || w.method === "session.canDeleteNative")) ===
      '[{"method":"session.archive","params":{"sessionId":"Member","archived":false}}]', "Unexpected archive or delete request");
  });

  await test("opening a stopped chat acknowledges only its own badge", async render => {
    const chat = menuSession("Build", "codex", { stopCause: "CLI exited" });
    menuWorkspace(chat, menuSession("Other", "claude", { stopCause: "Turn failed" }));
    useSessionView.setState({ sessionId: chat.id, view: emptyView(settings) });
    const seen: string[] = [];
    connect((method, params) => {
      if (method === "session.acknowledgeStop") seen.push((params as ParamsOf<"session.acknowledgeStop">).sessionId);
      if (method === "session.queue.list") return [];
    });
    render(<Main />);
    await wait(0);
    check(seen.join() === chat.id, "Opening the chat did not acknowledge exactly its own stop");
  });

  await test("a synced approval row uses its session ID and keeps its attention badge", async render => {
    const reader = menuSession("Reader"), approval = menuSession("Needs approval", "codex", { nativeId: "thread", pendingRequests: 1 });
    menuWorkspace(reader, approval);
    useWorkspace.setState({ projects: [Project.parse({ id: "p", name: "Repo", path: approval.cwd, pinned: true, createdAt: 1 })] });
    const native = SyncedConversation.parse({ ...approval, customTitle: null, removedAt: null, hidden: false, sessionId: approval.id });
    let imports = 0;
    useConnection.setState({ settings: applySettingsPatch(defaultSettings(), { integrations: { syncConversations: true } }) });
    connect(method => {
      if (method === "nativeSessions.open") { imports++; return new Promise(() => {}); }
      if (method === "nativeSessions.synced") return [native];
      if (method === "project.sidebarFolders") return { missing: [], repositories: {} };
    });
    render(<><Sidebar onNewSession={() => {}} /><SessionHeader title={reader.title} /></>);
    await wait(25);
    click(actionButton(approval));
    const row = () => button('.session-row[aria-label="Needs approval"]');
    const attention = () => row().ariaDescription === "Codex · Needs your input" && row().querySelector('[data-state="attention"]') && !row().querySelector(".spinner");
    check(imports === 0 && sessionMenu() && attention(), "A synced approval opened through native import or lost its attention badge");
    flushSync(() => key("Escape"));
    click('.session-row[aria-label="Needs approval"]');
    check(imports === 0 && useWorkspace.getState().selectedSessionId === approval.id, "Clicking a synced row did not use its local session ID");
    render(<SessionRow session={approval} title={approval.title} harness={approval.harness} selected busy />);
    check(attention(), "Opening status hid the attention indicator or changed its accessible description");
    render(<SessionRow session={{ ...approval, stopCause: "CLI exited" }} title={approval.title} harness={approval.harness} selected busy />);
    check(row().ariaDescription === "Codex · Stopped · CLI exited" && row().querySelector('[data-state="error"]'),
      "A stopped chat should show its reason ahead of an approval");
  });

  await test("CLI logos keep their colors across themes and Harness colors settings", render => {
    const harnesses = ["claude", "codex", "constructor"];
    const root = document.documentElement;
    const previousTheme = root.dataset.theme;
    const reference = document.createElement("span");
    document.body.append(reference);
    try {
      render(<>{harnesses.map(harness => <SessionRow key={harness} harness={harness} title={harness} selected={false} />)}</>);
      for (const theme of ["light", "dark"] as const) {
        root.dataset.theme = theme;
        for (const dynamic of [false, true]) {
          flushSync(() => useConnection.setState({ settings: applySettingsPatch(defaultSettings(), { appearance: { dynamic } }) }));
          for (const harness of harnesses) {
            const mark = button(`.session-row[aria-label="${harness}"]`).firstElementChild!;
            const when = `in ${theme} with Harness colors ${dynamic ? "on" : "off"}`;
            check(mark.matches(`${harness === "constructor" ? ".harness-dot" : "svg.harness-logo"}[aria-hidden="true"]`),
              `${harness} mark is missing or exposed to assistive technology`);
            // Claude keeps its brand orange, the OpenAI symbol follows the text, an unknown CLI keeps a neutral dot.
            reference.style.color = harness === "claude" ? "#D97757" : harness === "codex" ? getComputedStyle(mark).color : "var(--label-secondary)";
            const shown = harness === "constructor" ? getComputedStyle(mark).backgroundColor : getComputedStyle(mark).fill;
            check(shown === getComputedStyle(reference).color, `${harness} mark has the wrong color ${when}`);
          }
        }
      }
    } finally {
      reference.remove();
      if (previousTheme === undefined) delete root.dataset.theme;
      else root.dataset.theme = previousTheme;
    }
  });

  await test("running subagent counts fit beside the CLI logo and working status on either CLI", render => {
    for (const [harness, label] of [["claude", "Claude Code"], ["codex", "Codex"]]) {
      const session = menuSession(label + " reviewing a long conversation title", harness);
      menuWorkspace(session);
      const show = (runningSubagents: number, selected = false) => render(<nav className="sidebar">
        <SessionRow session={{ ...session, status: "working", runningSubagents }} title={session.title} harness={harness} selected={selected} />
      </nav>);
      show(2);
      const row = () => button(".session-row");
      const detail = () => row().querySelector(".session-subagents");
      const working = () => row().querySelector(".session-working")!;
      check(row().firstElementChild?.matches(".harness-logo"), "The CLI logo should still lead the row");
      check(detail()?.textContent === "2 subagents" && working().querySelector(".working-indicator"),
        "The count and the working dots should both render");
      check(row().ariaLabel === session.title && row().ariaDescription?.includes("2 subagents running"),
        "The row should announce the count after its title");
      check(detail()!.getBoundingClientRect().right <= working().getBoundingClientRect().left,
        "The count should fit before the trailing action slot");
      show(1, true);
      const more = button(".session-more");
      more.getAnimations().forEach(a => a.finish());
      check(detail()?.textContent === "1 subagent" && getComputedStyle(working()).visibility === "visible" &&
        getComputedStyle(more).opacity === "1" && getComputedStyle(more).pointerEvents === "auto" &&
        detail()!.getBoundingClientRect().right <= working().getBoundingClientRect().left &&
        working().getBoundingClientRect().right <= more.getBoundingClientRect().left,
        "The count and working dots should stay visible beside the selected row menu");
      show(0);
      check(!detail() && !row().ariaDescription?.includes("subagent"), "A cleared count should leave the row");
    }
  });

  await test("session actions use the target chat palette from either anchor", async render => {
    const claude = menuSession("Claude conversation"), codex = menuSession("Codex conversation", "codex");
    menuWorkspace(claude, codex);
    const base = defaultSettings();
    useConnection.setState({ settings: applySettingsPatch(base, { appearance: { dynamic: true } }) });
    connect();
    render(<><nav className="sidebar">{[claude, codex].map(sessionRow)}</nav><SessionHeader title={claude.title} /></>);
    const surface = () => sessionMenu().closest<HTMLElement>(".session-actions-popup")!;
    const accent = () => getComputedStyle(surface().querySelector('[role="menuitemcheckbox"]')!).getPropertyValue("--accent");
    click(".titlebar-menu");
    const claudeAccent = accent();
    check(surface().closest<HTMLElement>("[data-chat-harness]")?.dataset.chatHarness === "claude", "Title popup did not use its chat palette");
    flushSync(() => key("Escape"));
    click(actionButton(claude));
    check(surface().dataset.chatHarness === "claude" && accent() === claudeAccent, "Sidebar popup used a different accent");
    flushSync(() => key("Escape"));
    check(document.activeElement === button(actionButton(claude)), "Escape did not return focus to Actions");
    const row = button('.session-row[aria-label="Claude conversation"]');
    row.focus();
    flushSync(() => key("ArrowDown"));
    flushSync(() => key("Escape"));
    check(document.activeElement === row, "Escape did not return focus to the keyboard invoker");
    const actions = button(actionButton(claude));
    flushSync(() => actions.querySelector("svg")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    flushSync(() => key("Escape"));
    check(document.activeElement === actions, "Escape did not return focus to the context-menu invoker");
    click(actionButton(codex));
    check(surface().dataset.chatHarness === "codex" && accent() !== claudeAccent, "Background popup inherited the selected chat's accent");
    flushSync(() => useConnection.setState({ settings: base }));
    check(!surface().dataset.chatHarness, "Popup kept a chat palette with Harness colors off");
  });

  await test("same-title conversation results describe their CLI on keyboard focus", async render => {
    menuWorkspace(null);
    connect(method => method === "nativeSessions.browse" ? { unavailable: [], rows: ["claude", "codex"].map(harness => ({
      harness, nativeId: "same", title: "Same title", cwd: "C:/repo", action: "Open", archived: false, firstPrompt: null, updatedAt: 1, branch: null,
    })) } : undefined);
    render(<ConversationBrowser onClose={() => {}} />);
    await wait(25);
    const press = (window as unknown as { pressKey(key: string): Promise<void> }).pressKey;
    const descriptions: (string | undefined)[] = [];
    for (let tab = 0; tab < 8 && descriptions.length < 2; tab++) {
      await press("Tab");
      const row = document.activeElement;
      if (row?.matches('.browser-result[aria-label="Read Same title"]')) {
        descriptions.push(document.getElementById(row.getAttribute("aria-describedby") ?? "")?.textContent?.split(" · ")[0]);
      }
    }
    check(JSON.stringify(descriptions) === '["Claude Code","Codex"]', "Same-title results did not identify their CLIs");
  });

  await test("Ctrl+K opens a matching message in conversation find", async render => {
    const prior = useSessionView.getState();
    const query = "Next paragraph";
    const hit = { sessionId: "s", itemId: "row3", harness: "codex", title: "Release notes", preview: "First reply Next paragraph" };
    menuWorkspace(null, menuSession(hit.sessionId, hit.harness, { title: hit.title }));
    connect((method, params) => {
      if (method === "nativeSessions.browse") return { rows: [], unavailable: [] };
      if (method === "session.search" && (params as ParamsOf<"session.search">).query === query) return [hit];
      if (method === "session.find" && (params as ParamsOf<"session.find">).query === query) return [{ id: hit.itemId, position: 0, preview: hit.preview }];
    });
    function BrowserScene() {
      const [open, show] = useState(false);
      useWindowShortcuts({ search: () => show(true) }, true);
      const selected = useWorkspace(s => s.selectedSessionId);
      return <>{open && <ConversationBrowser onClose={() => show(false)} />}
        {selected && <TranscriptActionsContext.Provider value={{ historySessionId: selected }}>
          <Transcript view={useSessionView.getState().view!} transcriptId={selected} />
        </TranscriptActionsContext.Provider>}</>;
    }
    try {
      const view = { ...emptyView(settings), items: [item(hit.itemId, { kind: "assistant_message", text: "First reply\n\nNext paragraph" })] };
      useSessionView.setState({ sessionId: hit.sessionId, snapshotSeq: 4, start: 0, view });
      render(<BrowserScene />);
      flushSync(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, cancelable: true })));
      edit('input[aria-label="Search conversations"]', query);
      await wait(280);
      check(button(".browser-message")?.textContent?.includes(hit.preview), "Missing message preview");
      click(".browser-message"); await wait(240);
      check(useWorkspace.getState().selectedSessionId === hit.sessionId && !button("dialog"), "Wrong conversation selected");
      check([...CSS.highlights.get("conversation-find") ?? []][0]?.toString() === query, "Target message not highlighted");
    } finally { render(null); useSessionView.setState(prior, true); }
  });

  await test("conversation search reports text failures and keeps local matches", async render => {
    menuWorkspace(null);
    let searches = 0;
    connect(method => {
      if (method === "nativeSessions.browse") return { unavailable: [], rows: [{
        harness: "claude", nativeId: "search", title: "Local project", cwd: "C:/repo", action: "Open",
        archived: false, firstPrompt: null, updatedAt: 1, branch: null,
      }] };
      if (method === "nativeSessions.find") {
        if (++searches === 1) throw new Error("Search index unavailable");
        return [];
      }
    });
    render(<ConversationBrowser onClose={() => {}} />);
    await wait(20);
    edit('input[aria-label="Search conversations"]', "Local");
    await wait(280);
    check(button("dialog [role=alert]")?.textContent?.includes("Search index unavailable"), "Text search failed silently");
    check(!!button('.browser-result[aria-label="Read Local project"]'), "Text search hid a local match");
    click("dialog [role=alert] button");
    await wait(20);
    check(searches === 2 && !button("dialog [role=alert]"), "Successful search retry left the old error");
  });

  await test("no-folder row tooltips redact the home directory", async render => {
    const bridge = window.terret;
    window.terret = { ...bridge, getDiagnosticPaths: async () => ({ homeDir: "C:/Users/Test", dataDir: "C:/Users/Test/Chats" }) };
    try {
      const session = menuSession("Private chat", "codex", { projectId: CHATS_PROJECT_ID, cwd: "C:/Users/Test/Chats/private" });
      menuWorkspace(session);
      render(sessionRow(session));
      await wait(10);
      check(button(".session-row").title === "Private chat\nCodex · No folder\n~/Chats/private", "Expected a redacted working folder");
    } finally { window.terret = bridge; }
  });

  await test("Escape on Output style returns to the session menu entry", async render => {
    connect(() => ({}));
    registerClaude();
    const session = SessionSummary.parse({ id: "menu", projectId: "project", harness: "claude", title: "Session", cwd: "C:/repo",
      status: "idle", settings: { ...settings, adapterOptions: { outputStyle: "default" }, availableOutputStyles: ["default", "Learning"] },
      nativeId: null, pendingRequests: 0, createdAt: 1, updatedAt: 1, archived: false });
    useWorkspace.setState({ sessions: { [session.id]: session }, selectedSessionId: session.id });
    render(<SessionHeader title={session.title} />);
    flushSync(() => button(".titlebar-menu").click());
    flushSync(() => menuItem("Output style")!.click());
    check(menuItem("Learning"), "The submenu did not open");
    flushSync(() => key("Escape"));
    await wait(30);
    check(!menuItem("Learning") && menuItem("Rename…"), "Escape closed the parent session menu too");
    check(document.activeElement === menuItem("Output style"), "Focus did not return to the Output style entry");
    flushSync(() => key("Escape"));
    check(!menuItem("Rename…") && document.activeElement === button(".titlebar-menu"), "The second Escape did not return focus to the title");
  });

  await test("the Codex composer offers Goal before the first model prompt", render => {
    useWorkspace.setState({ harnesses: Object.values(fixtureHarnesses) });
    connect();
    const shell = item("shell", { ...tool, id: "shell", turnId: null, name: "Your shell", origin: "composer-shell" });
    const show = (items: Item[]) => render(<Composer target={{ kind: "session", harness: "codex", sessionId: "goal", items,
      settings, cwd: "C:/repo", working: false, teamMember: false,
      fabricTurn: false }} onGoal={async () => {}} onSend={async () => {}} onStop={() => {}} />);
    show([shell]);
    flushSync(() => button('.composer-add').click());
    check(menuItem("Goal"), "Goal was unavailable before the first model prompt");
    show([shell, prompt]);
    check(menuItem("Goal"), "Goal remained hidden after a model prompt");
  });

  await test("ACP settings test an unsaved command and keep its ID through edits and disabling", async render => {
    let current = defaultSettings();
    const before = useConnection.getState();
    const show = () => render(<SettingsSheet settings={current} onSetup={() => {}} onPreviewAppearance={() => {}} />);
    const press = async (label: string) => {
      const target = [...document.querySelectorAll("dialog button")].find(b => b.textContent?.trim() === label);
      check(target instanceof HTMLButtonElement, "Missing " + label);
      flushSync(() => target.click());
      await wait(25);
    };
    try {
      connect((method, params) => {
        if (method === "harness.testAcp") return probe();
        if (method === "settings.set") current = applySettingsPatch(current, SettingsPatch.parse(params));
      });
      useWorkspace.setState({ harnesses: [], probes: {} });
      show();
      click("#tab-Harnesses");
      await wait(20);
      await press("Add ACP agent…");
      edit(".acp-fields .form-row:first-child input", "Example");
      edit(".acp-fields .form-row:nth-child(2) input", "example");
      await press("Test connection");
      check(document.body.textContent?.includes("Connected") && !Object.keys(current.acpAgents).length, "Test saved the definition");
      await press("Save");
      const id = Object.keys(current.acpAgents)[0]!;
      check(id?.startsWith("acp-") && current.acpAgents[id]?.enabled, "Missing agent");
      useWorkspace.setState({ harnesses: [{ id, displayName: "Example", capabilities: {}, terminalCommands: { login: [], interactive: [] } }] });
      show();
      await press("Edit…");
      edit(".acp-fields .form-row:first-child input", "Renamed");
      click('.acp-fields [role="switch"]');
      await press("Save");
      useWorkspace.setState({ harnesses: [] });
      show();
      check(current.acpAgents[id]?.displayName === "Renamed" && !current.acpAgents[id]?.enabled, "Edit changed the ID");
      await press("Edit…");
      check(!document.querySelector<HTMLInputElement>('.acp-fields [role="switch"]')!.checked, "Missing disabled definition");
    } finally { useConnection.setState(before, true); }
  });

  await test("a late session catalog adds commands and agent options without a model picker", async render => {
    const previous = useSessionView.getState();
    const session = menuSession("Example", "acp-example");
    menuWorkspace(session);
    connect();
    useWorkspace.setState({ harnesses: [{ id: session.harness, displayName: "Example",
      capabilities: { dynamicConfiguration: true }, terminalCommands: { login: [], interactive: [] } }],
      probes: { [session.harness]: probe() } });
    const initial = HarnessCatalog.parse({ models: [], modes: [], commands: [] });
    const view = { ...emptyView(settings), catalog: initial };
    try {
      useSessionView.setState({ sessionId: session.id, view });
      render(<Composer target={{ ...sessionTarget, harness: session.harness, sessionId: session.id, cwd: session.cwd, settings }}
        configurationSession={session} onSend={async () => {}} onSettings={() => {}} />);
      check(!button('[title="Model and effort"]') && !button('[aria-label="Agent options"]'), "Empty picker");
      flushSync(() => useSessionView.setState({ view: applySessionEvent(view, { type: "catalog.updated",
        catalog: { ...initial, commands: [{ name: "late", kind: "command", description: "New native command" }],
          sessionOptions: [{ id: "thinking", control: "boolean", label: "Thinking" }] } }) }));
      check(button('[aria-label="Agent options"]'), "Missing reported controls");
      edit(".composer-input", "/lat");
      await wait(30);
      check(document.body.textContent?.includes("New native command"), "Missing native command");
    } finally { useSessionView.setState(previous, true); }
  });

  await test("only Changes offers Review when the session catalog supports it", async render => {
    const base = fixtureHarnesses.claude!;
    const harness = { ...base, id: "third-harness", capabilities: { ...base.capabilities, terretTools: false } };
    const session = menuSession("Native review", harness.id);
    menuWorkspace(session);
    useWorkspace.setState({ harnesses: [harness] });
    const available = { ...catalog, nativeReview: true, reviewTargets: ["custom"] as const };
    const selectCatalog = (nativeReview: boolean) => useWorkspace.setState({
      catalogs: { [harness.id + "|c:/repo"]: { catalog: HarnessCatalog.parse({ ...available, nativeReview }) } },
    });
    connect(method => {
      if (method === "harness.catalog") return available;
      if (method === "review.list") return [];
      if (method === "diff.workingTree") return { files: [] };
    });
    selectCatalog(false);
    render(<>
      <SessionHeader title={session.title} />
      <Composer target={{ ...sessionTarget, harness: harness.id, sessionId: session.id, cwd: session.cwd, settings }}
        configurationSession={session} onSend={async () => {}} onSettings={() => {}} />
      <ChangesPanel />
    </>);
    const review = (selector: string) => [...document.querySelectorAll<HTMLButtonElement>(selector)].find(b => b.textContent === "Review");
    check(!review(".changes-toolbar button"), "Changes exposed Review for an unsupported catalog");
    flushSync(() => selectCatalog(true));
    check(button(".composer-controls") && !review(".composer button"), "Composer should leave Review to Changes");
    click(".titlebar-menu");
    check(sessionMenu() && !menuItem("Review"), "Session menu should leave Review to Changes");
    await nativeKey("Escape");
    await wait(30);
    const action = review(".changes-toolbar button");
    check(action, "Changes did not expose Review");
    flushSync(() => action.click());
    check(button('dialog[aria-label="Code review"] select'), "Changes did not open the native review sheet");
  });

  await test("adjacent effort sublabels fit inside seven stops at minimum size", render => {
    const model = { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", patch: { model: "gpt-6.2-sol" } };
    const stops = ["Minimal", "Low", "Medium", "High", "Extra high", "Max", "Ultra"].map((label, index) => ({
      id: label, label, inherited: index === 3, badge: index === 1 ? "Recommended" : undefined, patch: {},
    }));
    render(<ComposerPicker harness="claude" label={model.label} options={{ models: [model], effort: {
      heading: "High", stops, current: 3,
    } }} onChange={() => {}} onModel={() => {}} />);
    flushSync(() => button('[title="Model and effort"]').click());
    const rendered = [...document.querySelectorAll<HTMLElement>(".effort-stop")];
    check(innerWidth === 760 && innerHeight === 520 && rendered.length === 7, "Expected seven stops at minimum size");
    for (const stop of rendered) {
      const { left, right } = stop.getBoundingClientRect();
      for (const label of stop.children) {
        const rect = label.getBoundingClientRect();
        check(rect.left >= left && rect.right <= right, stop.title + " overflows its stop");
      }
    }
    check(rendered.every(stop => stop.getBoundingClientRect().height <= 24), "Effort stops grew past one line");
    check(document.querySelector(".picker-effort-default")?.textContent === "Default: High" && rendered[3]?.title.includes("Default"),
      "Inherited effort is missing");
    check(rendered[1]?.querySelector('[aria-label="Recommended"]'), "Recommendation is missing");
  });
  await test("picker switches reported CLIs at a fixed height and locks existing sessions", render => {
    registerClaude();
    const source = useWorkspace.getState().harnesses[0]!;
    const harnesses = ["One", "Two", "Three"].map(id => ({ ...source, id, displayName: id }));
    function Picker({ locked }: { locked: boolean }) {
      const [harness, select] = useState("One");
      const model = { id: harness, label: harness, patch: {} };
      const models = [model, { ...model, id: "old", label: "Prior model", older: true }];
      return <ComposerPicker harness={harness} harnesses={harnesses} onHarness={locked ? undefined : select}
        label={harness} options={{ models }} onChange={() => {}} onModel={() => {}} />;
    }
    render(<Picker locked={false} />);
    click(".composer-model");
    const rows = [...document.querySelectorAll<HTMLButtonElement>(".picker-rail button")];
    check(rows.map(row => row.textContent).join() === "One,Two,Three", "Rail differs from the server inventory");
    const height = button(".composer-picker-body").offsetHeight;
    flushSync(() => rows[2]!.click());
    check(button(".composer-model-name").textContent === "Three" && button(".composer-picker-body").offsetHeight === height, "Changing CLI moved the picker");
    check(!menuItem("Prior model"), "Older model leaked into the primary list");
    click(".picker-older");
    check(menuItem("Prior model"), "Older model cannot be selected");
    render(<Picker locked />);
    check(rows[0]!.disabled && rows[1]!.disabled && !rows[2]!.disabled, "Existing session can change CLI");
    flushSync(() => rows[0]!.click());
    check(button(".composer-model-name").textContent === "Three", "Disabled CLI changed the selection");
  });

  await test("large model catalogs group providers and scroll only the choices", render => {
    const models = modelChoices(HarnessCatalog.parse({ ...catalog, models: Array.from({ length: 75 }, (_, i) => ({
      id: String(i), label: "Model " + i, provider: i % 2 ? "First" : "Second",
    })) }), "74");
    let chosen = "";
    render(<div style={{ position: "fixed", bottom: 20 }}><ComposerPicker harness="example" label="Model 74" options={{ models }}
      onChange={() => {}} onModel={choice => { chosen = choice.id; }} /></div>);
    click(".composer-model");
    const surface = button(".model-popover"), grid = button(".model-choice-grid");
    const headers = [...grid.querySelectorAll(".menu-header")].map(header => header.textContent);
    check(headers.join() === "Second,First", "Provider headers missing or repeated");
    check(surface.clientHeight <= innerHeight * .6 && surface.scrollHeight === surface.clientHeight &&
      grid.scrollHeight > grid.clientHeight && grid.scrollTop > 0, "Large catalog did not scroll the model list to the selection");
    check(document.activeElement === button(".model-list input"), "Model search did not keep focus");
    flushSync(() => key("ArrowDown"));
    check(button(".model-choice-grid .is-active").textContent === "Model 1", "Keyboard navigation lost the provider order");
    flushSync(() => key("Enter"));
    check(chosen === "1", "Enter picked the wrong model");
  });

  await test("last reply forks at its turn boundary from the copy icon row", render => {
    const answer = item("reply", { kind: "assistant_message", text: "Done" });
    const view = complete({ ...emptyView(settings), activeTurnId: turnId, items: [prompt, tool, answer] });
    let point: unknown;
    const show = (running = false, team = false) => render(<TranscriptActionsContext.Provider value={{ fork: value => { point = value; } }}>
      <Transcript view={running ? { ...view, activeTurnId: turnId, status: "working" } : view} transcriptId="actions" teamMember={team} />
    </TranscriptActionsContext.Provider>);
    show();
    const copy = button('[aria-label="Copy reply"]');
    const fork = button('[aria-label="Fork from here"]');
    check(copy.nextElementSibling === fork && fork.nextElementSibling?.tagName === "TIME", "Reply actions out of order");
    check(copy.tabIndex === 0 && fork.tabIndex === 0, "Action missing from the keyboard order");
    flushSync(() => fork.click());
    check(JSON.stringify(point) === JSON.stringify({ turnId, position: "after" }), "Incorrect fork boundary");
    show(true);
    check(!button('[aria-label="Fork from here"]'), "Fork available during running turn");
    show(false, true);
    check(!button('[aria-label="Fork from here"]'), "Team member can fork");
  });

  await test("a turn's work opens and closes in place and keeps focus", render => {
    const view = complete({ ...emptyView(settings), activeTurnId: turnId, items: [prompt, reasoning, tool] });
    render(<div style={{ display: "flex", height: 240 }}><Transcript view={view} transcriptId="motion" /></div>);
    const toggle = button(".work-toggle");
    const clickedY = toggle.getBoundingClientRect().top;
    toggle.focus();
    flushSync(() => toggle.click());
    check(button('[data-key="group:think"]') && Math.abs(toggle.getBoundingClientRect().top - clickedY) <= 1, "Opening moved the turn disclosure");
    flushSync(() => toggle.click());
    check(!button('[data-key="group:think"]') && document.activeElement === toggle, "Closing kept the work or lost focus");
    check(Math.abs(toggle.getBoundingClientRect().top - clickedY) <= 1, "Closing moved the turn disclosure");
    check(button(".transcript-jump").inert, "Jump appeared below a short conversation");
  });

  await test("effort slides its thumb while keyboard selection and popup focus update immediately", async render => {
    const stops = ["Low", "Medium", "High"].map(label => ({ id: label, label, disabled: label === "Medium", patch: { effort: label } }));
    function Picker() {
      const [current, select] = useState(0);
      return <ComposerPicker harness="claude" label="Model" options={{ models: [{ id: "m", label: "Model", patch: {} }],
        effort: { heading: stops[current]!.label, stops, current } }} onChange={patch => select(stops.findIndex(s => s.id === patch.effort))} onModel={() => {}} />;
    }
    render(<Picker />);
    const trigger = button('[title="Model and effort"]');
    flushSync(() => trigger.click());
    const popup = button('.popover:has(.composer-picker-body)');
    const animations = popup.getAnimations();
    check(animations.some(a => a instanceof CSSTransition && a.transitionProperty === "scale"), "Missing anchored scale");
    animations.forEach(a => a.finish());
    button('[role="radio"]').focus();
    flushSync(() => key("ArrowRight"));
    check(document.activeElement?.getAttribute("aria-checked") === "true" && document.activeElement.textContent === "High", "Keyboard selection did not skip the disabled stop");
    check(button('[role="radio"][tabindex="0"]') === document.activeElement, "The selected effort is missing from the tab order");
    const thumb = button(".effort-thumb");
    const slide = thumb.getAnimations().find(a => a instanceof CSSTransition && a.transitionProperty === "transform");
    check(slide, "Thumb did not slide");
    slide.pause();
    slide.currentTime = Number(slide.effect!.getTiming().duration) / 4;
    const offset = new DOMMatrix(getComputedStyle(thumb).transform).m41;
    check(offset > 0 && offset < thumb.clientWidth * 2, "Thumb skipped intermediate positions");
    slide.finish();
    flushSync(() => key("Home"));
    check(document.activeElement === button('[role="radio"][aria-checked="true"]') && document.activeElement.textContent === "Low", "Home did not reach the first stop");
    flushSync(() => key("Escape"));
    check(document.activeElement === trigger && popup.inert, "Exit kept focus or input");
    const fade = popup.getAnimations().find(a => a instanceof CSSTransition && a.transitionProperty === "opacity");
    check(fade && Number(fade.effect!.getTiming().duration) < Number(animations[0]!.effect!.getTiming().duration), "Exit must be faster");
    flushSync(() => trigger.click());
    check(document.activeElement === button('[role="combobox"]') && !popup.inert, "Reopening during exit lost focus");
  });

  await test("streamed replies reveal a burst over several frames without remounting", async render => {
    const view = { ...emptyView(settings), items: [prompt] };
    const stream = (text: string) => renderTranscript(render, { ...view,
      items: [prompt, item("new-reply", { kind: "assistant_message", status: "in_progress", text })] });
    const shown = () => button(".item-assistant .markdown").textContent!.length;
    const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    stream("First paragraph.");
    check(shown() === "First paragraph.".length, "Text that arrived before the reply mounted was held back");
    const paragraph = button(".item-assistant p");
    const text = "First paragraph.\n\n" + "Second paragraph with words. ".repeat(6);
    stream(text);
    const lengths = [];
    for (let i = 0; i < 5; i++) { await frame(); lengths.push(shown()); }
    check(lengths[0]! < text.length - 2 && new Set(lengths).size >= 3, "Burst did not progress over multiple frames: " + lengths);
    check(button(".item-assistant p") === paragraph, "A delta remounted the finished block");
    document.documentElement.dataset.reducedMotion = "true";
    try {
      stream(text + "Received now"); await frame();
      check(button(".item-assistant .markdown").textContent!.endsWith("Received now"), "Reduced motion withheld text");
    } finally { delete document.documentElement.dataset.reducedMotion; }
  });

  await test("code and reply actions preserve the source and block dimensions", async render => {
    const code = "const n: number = 42;\n// preserve indentation\n  n.toFixed();";
    const source = "An **example**\n\n```ts\n" + code + "\n```\n\n```text\nsecond\n```";
    const view = { ...emptyView(settings), items: [item("code-reply", { kind: "assistant_message", text: source })] };
    let copied: string | undefined;
    const write = navigator.clipboard.writeText;
    navigator.clipboard.writeText = async value => { copied = value; };
    try {
      renderTranscript(render, view);
      const pre = button(".code-block pre"), before = pre.getBoundingClientRect();
      click('[aria-label="Copy reply"]');
      check(copied === source, "Copy lost part of the Markdown source");
      for (let i = 0; !pre.querySelector(".syntax-token") && i < 100; i++) await wait(20);
      check(pre.querySelector(".syntax-token"), "Highlighting did not arrive");
      const after = pre.getBoundingClientRect();
      check(before.width === after.width && before.height === after.height && before.top === after.top, "Highlighting moved the block");
      click('[aria-label="Copy code"]'); check(String(copied) === code, "Copy altered the code");
      click('[aria-label="Wrap code"]');
      check(pre.dataset.wrap === "true" && document.querySelectorAll('pre[data-wrap="false"]').length === 1, "Wrap affected another block");
    } finally { navigator.clipboard.writeText = write; }
  });

  await test("title uses the free strip before truncating and starts beside its harness mark", render => {
    registerClaude();
    const session = SessionSummary.parse({ id: "heading", projectId: "project", harness: "claude", cwd: "C:/repo",
      title: "Review the Windows release checklist and verify the upgrade notes", status: "idle", settings,
      nativeId: null, pendingRequests: 0, createdAt: 1, updatedAt: 1, archived: false });
    useWorkspace.setState({ selectedSessionId: session.id, sessions: { [session.id]: session } });
    const show = (width: number) => render(<div className="main-column" style={{ width }}><SessionHeader title={session.title} /></div>);
    show(496); // 760px window with the 264px sidebar open
    const box = (s: string) => button(s).getBoundingClientRect();
    const label = button(".titlebar-menu span");
    const right = box(".titlebar-trailing").left - box(".titlebar-menu").right;
    check(label.scrollWidth > label.clientWidth && right >= 0 && right <= 9 &&
      box(".titlebar-menu span").left - box(".titlebar .harness-logo").right < 9, "Title truncated while there was free space");
    show(1500);
    check(label.clientWidth === label.scrollWidth && box(".titlebar-menu span").left - box(".titlebar .harness-logo").right < 9,
      "A title that fits left the start of the header");
  });

  await test("the live indicator starts on the transcript text edge", render => {
    renderTranscript(render, { ...emptyView(settings, "working"), activeTurnId: turnId, items: [prompt, tool] });
    const left = button(".transcript-column").getBoundingClientRect().left;
    check(Math.abs(button(".live-mark").getBoundingClientRect().left - left) < 1, "Working dots hang in the gutter");
    renderTranscript(render, SessionView.parse({ ...emptyView(settings, "working"), activeTurnId: turnId,
      items: [prompt, { ...tool, status: "in_progress" }], requests: [{ id: "approval", kind: "command",
        turnId, itemId: tool.id, command: "Tool", cwd: null, choices: [{ id: "allow", label: "Allow once" }] }] }));
    check(Math.abs(button(".row-toggle > .spinner").getBoundingClientRect().left - left) < 1, "Tool spinner hangs in the gutter");
  });
  await test("the transcript opens at the end, keeps the reader's place and navigates", async render => {
    const ref = createRef<TranscriptNavigation>();
    const messages = Array.from({ length: 240 }, (_, i) => item("prompt-" + i, {
      kind: "user_message", input: [{ type: "text", text: ("Prompt " + i + " ").repeat(i % 5 + 1) }],
    }));
    const show = (items: Item[]) => render(<div style={{ display: "flex", height: 240 }}>
      <Transcript ref={ref} view={{ ...emptyView(settings), items }} transcriptId="long" /></div>);
    show(messages.slice(80));
    await wait(100);
    const port = button(".transcript");
    const atEnd = () => Math.abs(port.scrollHeight - port.scrollTop - port.clientHeight) <= 1;
    check(atEnd(), "The transcript did not open at the end");
    readerScroll(port, Math.round(port.scrollHeight / 2));
    await wait(70);
    const at = () => port.getBoundingClientRect().top;
    const row = [...document.querySelectorAll<HTMLElement>(".transcript-row")].find(el => el.getBoundingClientRect().top >= at() && el.getBoundingClientRect().top < at() + 100)!;
    check(row, "The viewport was empty after scrolling up");
    const y = row.getBoundingClientRect().top;
    show(messages);
    await wait(100);
    check(row.isConnected && Math.abs(row.getBoundingClientRect().top - y) < 2, "Prepending moved the visible prompt");
    show([...messages, item("stream", { kind: "assistant_message", text: "Streaming", status: "in_progress" })]);
    await wait(70);
    check(Math.abs(row.getBoundingClientRect().top - y) < 2 && !atEnd(), "Streaming pulled the reader to the tail");
    check(ref.current!.scrollToItem("prompt-8"), "Could not resolve an earlier prompt");
    await wait(100);
    const found = button('[data-key="item:prompt-8"]');
    check(document.activeElement === found && found.getBoundingClientRect().top < at() + 240 &&
      found.getBoundingClientRect().bottom > at(), "Jump did not land on prompt 8");
    readerScroll(port, port.scrollHeight);
    await wait(70);
    show([...messages, item("more", { kind: "assistant_message", text: "More output" })]);
    await wait(70);
    check(atEnd(), "The tail stopped following after a manual return");
  });

  await test("navigation opens folded steps and child history keeps the reader's row", async render => {
    const ref = createRef<TranscriptNavigation>();
    const calls = Array.from({ length: 150 }, (_, i) => ({ ...tool, id: "call-" + i }));
    const childItems = Array.from({ length: 300 }, (_, i) => item("child-" + i,
      { kind: "notice", level: "info", text: "Child output " + i }));
    const view = SessionView.parse({ ...emptyView(settings), items: [prompt, ...calls],
      children: [{ id: "child", parentId: "root", title: "Child history", parentTurnId: turnId, rootTurnId: turnId, kind: "task", status: "completed", items: childItems }] });
    render(<div style={{ display: "flex", height: 240 }}><Transcript ref={ref} view={view} transcriptId="nested" /></div>);
    check(ref.current!.scrollToItem("call-83"), "Folded call missing from the rows");
    await wait(160);
    const port = button(".transcript"), call = button('[data-item-id="call-83"]');
    check(call && document.activeElement === call && call.getBoundingClientRect().bottom > port.getBoundingClientRect().top &&
      call.getBoundingClientRect().top < port.getBoundingClientRect().bottom, "Folded call did not receive focus in the viewport");
    port.scrollTop = port.scrollHeight;
    await wait(100);
    click(".child-work > summary");
    await wait(100);
    const list = button('.child-history[aria-label="Child history"]');
    readerScroll(port, port.scrollTop + list.getBoundingClientRect().top - port.getBoundingClientRect().top + list.offsetHeight / 2);
    await wait(150);
    const top = port.getBoundingClientRect().top;
    const anchor = [...list.querySelectorAll<HTMLElement>("[data-item-id]")].find(el => el.getBoundingClientRect().bottom > top && el.getBoundingClientRect().top <= top)!;
    check(anchor, "No child row at the top of the viewport");
    const y = anchor.getBoundingClientRect().top;
    const before = item("earlier-child", { kind: "notice", level: "info", text: "Earlier output" });
    render(<div style={{ display: "flex", height: 240 }}><Transcript ref={ref} transcriptId="nested"
      view={{ ...view, children: [{ ...view.children[0]!, items: [before, ...childItems] }] }} /></div>);
    await wait(100);
    check(Math.abs(anchor.getBoundingClientRect().top - y) < 2, "New child history displaced the visible child row");
  });

  await test("collapse holds the clicked line and scrolling up keeps follow paused", async render => {
    function Rows({ streamed }: { streamed: number }) {
      const [open, toggle] = useState(false);
      return <div style={{ display: "flex", height: 240 }}><Scroller chatId="hold" prependKey={0} label="Rows">
        <div style={{ height: 600 }} />
        <button className="work-toggle" aria-expanded={open} onClick={() => toggle(!open)}>Worked for 5s</button>
        {open && <div style={{ height: 800 }} />}
        <div style={{ height: 20 + streamed }} />
      </Scroller></div>;
    }
    render(<Rows streamed={0} />);
    const scroller = button(".transcript"), y = () => button(".work-toggle").getBoundingClientRect().top;
    const before = y();
    click(".work-toggle");
    await wait(50);
    check(Math.abs(y() - before) <= 1, "Expansion moved the clicked line");
    scroller.scrollTop += y() - scroller.getBoundingClientRect().top - 12;
    scroller.dispatchEvent(new Event("scroll"));
    await wait(50);
    const clicked = y();
    click(".work-toggle");
    await wait(50);
    check(Math.abs(y() - clicked) <= 1, "Collapse moved the clicked line");
    const top = scroller.scrollTop;
    readerScroll(scroller, top - 8);
    await wait(50);
    check(Math.abs(scroller.scrollTop - top + 8) <= 1, "Reader's 8px scroll was clamped");
    render(<Rows streamed={280} />);
    await wait(50);
    check(Math.abs(y() - clicked - 8) <= 1 && !button(".transcript-jump").inert, "Streaming moved the line");
    scroller.scrollTop = scroller.scrollHeight;
    scroller.dispatchEvent(new Event("scroll"));
    await wait(50);
    render(<Rows streamed={380} />);
    await wait(30);
    check(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 1, "Returning to bottom did not resume follow");
  });

  await test("a rejected first goal stays editable and retries on its created session", async render => {
    draftWorkspace();
    let creates = 0, settingsUpdate: unknown;
    const updates: unknown[] = [];
    connect((method, params) => {
      if (method === "session.create") { creates++; return { id: "created" }; }
      if (method === "session.updateSettings") settingsUpdate = params;
      if (method === "session.updateGoal") {
        updates.push(params);
        if (updates.length === 1) throw new Error("Rejected by CLI");
      }
    });
    useUi.setState({ panelTab: "goal" });
    render(<ChatPanels />);
    edit(".goal-panel textarea", "Finish the report");
    click(".goal-panel .btn-filled");
    await wait(40);
    check(button(".goal-panel [role=alert]")?.textContent === "Rejected by CLI", "Lost the rejection");
    check(document.querySelector<HTMLTextAreaElement>(".goal-panel textarea")?.value === "Finish the report", "Lost objective");
    flushSync(() => useWorkspace.getState().updateDraft({ model: "New" }));
    click(".goal-panel .btn-filled");
    await wait(40);
    const update = { sessionId: "created", patch: { objective: "Finish the report" } };
    check(JSON.stringify(settingsUpdate) === JSON.stringify({ sessionId: "created", patch: { model: "New" } }), "Retry used the previous model");
    check(creates === 1 && JSON.stringify(updates) === JSON.stringify([update, update]) &&
      useWorkspace.getState().selectedSessionId === "created", "Retry created another session or lost the objective");
  });

  await test("goal entry points respect a pending model and allow signed-out local clear", async render => {
    draftWorkspace();
    let resolve!: (value: unknown) => void;
    connect((method, params) => method === "harness.draftEffort" && (params as { model: string }).model === "New"
      ? new Promise(done => { resolve = done; }) : {});
    useUi.setState({ panelTab: "details" });
    render(<>{draftComposer}<ChatPanels /></>);
    pickNew();
    click(".composer-add");
    flushSync(() => menuItem("Goal")!.click());
    edit(".goal-panel textarea", "Condition");
    check(button(".goal-panel .btn-filled").disabled && button(".goal-panel").textContent?.includes("Checking New"), "Panel could start the old model");
    edit(".composer-box textarea", "/goal Condition");
    flushSync(() => key("Enter"));
    check(button(".composer-send-reason").textContent?.includes("Checking New"), "Enter bypassed validation");
    resolve({ validated: true });
    await wait(30);
    check(!button(".goal-panel .btn-filled").disabled, "Panel did not recover");
    useWorkspace.setState({ probes: { claude: probe(false) } });
    let action: string | undefined;
    render(<Composer target={{ kind: "session", sessionId: "signed-out", harness: "claude", cwd: "",
      settings, working: false, teamMember: false, fabricTurn: false }} onGoal={async arg => { action = arg; }}
      onSend={async () => {}} onSettings={() => {}} />);
    edit(".composer-box textarea", "/goal clear");
    flushSync(() => key("Enter"));
    check(action === "clear", "Local clear required sign-in");
  });

  await test("usage limits explain the queue and offer Resume only after a manual reset", async render => {
    const resetAt = Date.now() + 3_600_000;
    const session = menuSession("limited", "claude", { rateLimitResetAt: resetAt });
    menuWorkspace(session);
    const resumes: ParamsOf<"session.resumeAfterLimit">[] = [];
    connect((method, params) => {
      if (method === "session.resumeAfterLimit") {
        resumes.push(params as ParamsOf<"session.resumeAfterLimit">);
        throw Error("Couldn’t resume");
      }
      if (method === "harness.catalog") return catalog;
    });
    const initial = useSessionView.getState();
    const view = applySessionEvent(emptyView(settings), { type: "turn.completed", turnId, outcome: "failed", error: "Provider declined the request" });
    useSessionView.setState({ sessionId: session.id, view });
    const update = (patch: Partial<SessionSummary>) => flushSync(() => useWorkspace.setState({
      sessions: { [session.id]: { ...session, autoResume: false, ...patch } },
    }));
    const notice = () => button(".content-composer .composer-notice");
    try {
      render(<Main />);
      check(notice().textContent?.includes("automatically") && notice().querySelector("time")?.dateTime === new Date(resetAt).toISOString() &&
        !notice().querySelector("button"), "Automatic resume timing was unclear");
      check(button(".chat-error")?.textContent === "Provider declined the request" && !button(".chat-error[role=alert]"), "Lost or re-announced the failed turn");
      update({ rateLimitResetAt: null });
      check(notice().textContent?.includes("No reset time reported") && !notice().querySelector("time, button"), "Unknown reset time offered Resume");
      update({ rateLimitResetAt: 0, limitResumeAt: resetAt });
      click(".composer-notice button");
      await waitForUi(() => !!notice().querySelector("[role=alert]"), "Resume failure was silent");
      check(resumes.length === 1 && resumes[0]?.sessionId === session.id && resumes[0].resetAt === resetAt, "Resumed the wrong limit");
      update({ rateLimitResetAt: 0 });
      check(!notice(), "Stale limit after resume");
      flushSync(() => useSessionView.setState({ view: { ...view, status: "error", statusMessage: "Session unavailable" } }));
      check(button(".content-composer .chat-error[role=alert]")?.textContent === "Session unavailable", "Lost live session error");
    } finally { render(null); useSessionView.setState(initial, true); }
  });

  await test("agent setup keeps the draft and shows only the actions for the current problem", async render => {
    const previous = useConnection.getState(), ui = useUi.getState();
    const settings = defaultSettings();
    const missing = { ...probe(), installed: false, error: "Claude Code was not found.", setup: { command: ["installer"] } };
    draftWorkspace();
    useWorkspace.setState({ harnesses: [fixtureHarnesses.claude!, fixtureHarnesses.codex!], probes: { claude: missing } });
    const calls: string[] = [];
    connect((method, params) => {
      if (method === "terminal.open") { calls.push((params as ParamsOf<"terminal.open">).key); throw Error("Terminal unavailable"); }
      if (method === "harness.probe") return probe();
      if (method === "harness.catalog") return catalog;
    });
    useConnection.setState({ settings, server: { ...previous.server!, dataDir: "C:/fixture" } });
    const change = (claude?: HarnessProbe) => flushSync(() => useWorkspace.setState({ probes: { claude } }));
    const setup = () => button(".composer-notice");
    const send = () => button('[aria-label="Send"]');
    try {
      render(draftComposer);
      edit(".composer-box textarea", "Keep my draft");
      check(send().disabled && send().getAttribute("aria-describedby") === button(".composer-notice [role=status]").id &&
        !button(".composer-send-reason") && setup().textContent?.includes("choose another agent"), "Missing or duplicate setup reason");
      check(!calls.length && setup().querySelector("a")?.href === fixtureHarnesses.claude!.installInstructionsUrl, "Missing install guidance");
      click(".composer-notice button");
      await waitForUi(() => !!setup().querySelector("[role=alert]"), "Lost the terminal error");
      check(calls.join() === "install:claude", "Wrong install action");
      const prerequisite = { required: true, message: "Install Git first.", label: "Get Git", url: "https://git-scm.com/" };
      change({ ...missing, setup: { prerequisite } });
      check(setup().querySelectorAll("a").length === 1 && setup().querySelector("a")?.href === prerequisite.url &&
        !setup().querySelector("[role=alert]"), "Missing Git kept the previous install actions");
      change({ ...probe(false), setup: { prerequisite } });
      check(setup().textContent?.includes(prerequisite.message) && setup().querySelector("a")?.href === prerequisite.url &&
        !setup().textContent?.includes("Sign in"), "Sign-in took precedence over Git");
      change(probe(false));
      check(button(".composer-notice button").textContent?.trim() === "Sign in" && !setup().querySelector("a, [role=alert]"), "Stale install action");
      click(".composer-notice button");
      await waitForUi(() => calls.includes("login:claude"), "Missing sign-in action");
      change({ ...probe(), ready: false, error: "CLI startup failed" });
      check(setup().textContent?.includes("CLI startup failed") && !setup().textContent?.includes("Sign in"), "Startup failure asked for sign-in");
      flushSync(() => useConnection.setState({ settings: { ...settings, agents: { claude: { executable: "missing.exe" } } } }));
      change({ ...missing, setup: { hint: "Change or clear binary path." }, error: "Missing file: missing.exe" });
      check(setup().textContent?.includes("missing.exe") && !setup().querySelector("a"), "Broken path offered installation");
      click(".composer-notice button");
      check(useUi.getState().settingsOpen && useUi.getState().settingsTab === "Harnesses", "Wrong settings destination");
      change();
      click(".composer-notice button:last-child");
      await waitForUi(() => !setup() && !send().disabled, "Rechecking the CLI did not unblock Send");
      check(document.querySelector("textarea")?.value === "Keep my draft" && !send().hasAttribute("aria-describedby"), "Recovery lost the draft or kept a stale reason");
    } finally { render(null); useConnection.setState(previous, true); useUi.setState(ui, true); }
  });

  await test("catalog and model errors retry in place without committing a failed choice", async render => {
    draftWorkspace();
    useWorkspace.setState({ catalogs: {} });
    let loads = 0, validations = 0;
    connect((method, params) => {
      if (method === "harness.catalog") { if (++loads === 1) throw new Error("Catalog unavailable"); return catalog; }
      if (method === "harness.draftEffort" && (params as { model: string }).model === "New")
        return ++validations === 1 ? { validated: false, modelError: "Deadline expired" } : { validated: true };
      return {};
    });
    render(draftComposer);
    await wait(35);
    edit(".composer-box textarea", "Hello");
    check(button(".composer-notice").textContent?.includes("Catalog unavailable"), "Missing catalog error");
    click(".composer-notice button");
    await wait(35);
    check(!button(".composer-notice") && !button(".composer-send-reason"), "Catalog did not recover");
    pickNew();
    await wait(35);
    const error = button(".chat-error[role=alert]");
    check(error.textContent?.includes("select New. Using Old. Deadline expired") && !draftStore.getState().launch.model, "Failed choice committed");
    click(".chat-error[role=alert] button");
    await wait(35);
    check(draftStore.getState().launch.model === "New", "Validation retry did not commit");
  });

  await test("a closed team chip shows configured effort before and after changing model", async render => {
    draftWorkspace();
    connect((method, params) => {
      if (method === "harness.catalog") return catalog;
      if (method === "harness.draftEffort") {
        const effective = (params as { model: string }).model === "New" ? "low" : "high";
        return { validated: true, effortInfo: { effective, recommended: effective === "low" ? "high" : "low", override: null } };
      }
      return {};
    });
    render(<NewTeamSheet project={{ id: "p", path: "C:/fixture", name: "Fixture", pinned: true, hidden: false, createdAt: 1 }} onClose={() => {}} />);
    await wait(40);
    check(button(".team-chip .composer-effort")?.textContent === "High", "Closed inherited chip omitted configured effort");
    pickNew();
    await wait(40);
    check(button(".team-chip .composer-effort")?.textContent === "Low", "Closed chip omitted the new model's effort");
  });

  await test("team suggestion Review preloads the sheet and waits for Create team", async render => {
    draftWorkspace();
    const project = { id: "p", path: "C:/fixture", name: "Fixture", pinned: true, hidden: false, createdAt: 1 };
    const source = SessionSummary.parse({
      id: "fixture", projectId: project.id, cwd: project.path, harness: "claude", nativeId: "native", title: "Handbook",
      archived: false, settings, status: "idle", pendingRequests: 0, createdAt: 1, updatedAt: 1,
    });
    useWorkspace.setState({ projects: [project], sessions: { [source.id]: source } });
    useConnection.setState({ settings: defaultSettings() });
    const requests: { method: string; params?: unknown }[] = [];
    connect((method, params) => {
      requests.push({ method, params });
      if (method === "harness.catalog") return catalog;
      if (method === "harness.draftEffort") return { validated: true };
      if (method === "team.fromSession") return { id: "confirmed" };
    });
    const suggestion = item("suggestion", { kind: "team_suggestion", agent: "Claude Code", state: "offered",
      goal: "Draft the handbook", reason: "The chapters can be worked on independently.", agents: [{ harness: "claude", model: "New" }] });
    const view = { ...emptyView(settings, "idle"), items: [suggestion] };
    function Chat() {
      const sheet = useUi(s => s.teamSheet);
      return <>
        <Transcript view={view} sessionId={source.id} transcriptId={source.id} />
        {sheet && <NewTeamSheet project={project} source={source} suggestion={sheet.suggestion} onClose={() => useUi.getState().setTeamSheet(null)} />}
      </>;
    }
    render(<Chat />);
    check(button(".team-suggestion button")?.textContent === "Review", "Missing Review action");
    check(button(".team-suggestion button:last-child")?.textContent === "Dismiss", "Missing Dismiss action");
    click(".team-suggestion button:first-child");
    await wait(45);
    check(document.querySelector<HTMLTextAreaElement>("#team-goal")?.value === "Draft the handbook", "Goal was not prefilled");
    check(document.querySelectorAll(".team-chip").length === 2 && button(".team-chip .composer-model-name")?.textContent === "New", "Suggested CLI or model did not reach the sheet");
    check(requests.some(r => r.method === "team.acceptSuggestion"), "Review did not record consent");
    check(!requests.some(r => r.method === "team.fromSession"), "Review created a team");
    edit("#team-goal", "Draft and review the handbook");
    click(".team-form button[type=submit]");
    await wait(20);
    const params = requests.find(r => r.method === "team.fromSession")?.params as ParamsOf<"team.fromSession"> | undefined;
    check(params?.sessionId === source.id && params.suggestion?.id === suggestion.id &&
      params.suggestion.goal === "Draft and review the handbook" && params.agents[0]?.model === "New", "Confirm did not send the reviewed draft");
  });

  await test("keyboard Dismiss returns to the composer and announces the team suggestion dismissal", async render => {
    const prior = useSessionView.getState();
    draftWorkspace();
    const project = { id: "p", path: "C:/fixture", name: "Fixture", pinned: true, hidden: false, createdAt: 1 };
    const source = SessionSummary.parse({
      id: "keyboard-dismiss", projectId: project.id, cwd: project.path, harness: "claude", nativeId: "native", title: "Handbook",
      archived: false, settings, status: "idle", pendingRequests: 0, createdAt: 1, updatedAt: 1,
    });
    const suggestion = item("suggestion", { kind: "team_suggestion", agent: "Claude Code", state: "offered",
      goal: "Draft the handbook", reason: "The chapters can be worked on independently.", agents: [{ harness: "codex", model: "New" }] });
    const view = { ...emptyView(settings, "idle"), items: [suggestion] };
    const press = (window as unknown as { pressKey(key: string): Promise<void> }).pressKey;
    useWorkspace.setState({ projects: [project], sessions: { [source.id]: source }, selectedSessionId: source.id });
    useConnection.setState({ settings: defaultSettings() });
    let dismissed: unknown;
    connect((method, params) => {
      if (method === "harness.catalog") return catalog;
      if (method === "session.queue.list") return [];
      if (method === "team.dismissSuggestion") {
        dismissed = params;
        useSessionView.setState({ view: { ...view, items: [{ ...suggestion, state: "dismissed" } as Item] } });
      }
    });
    try {
      useSessionView.setState({ sessionId: source.id, view, history: null });
      render(<Main />);
      button(".team-suggestion button:first-child").focus();
      await press("Tab");
      check(document.activeElement?.textContent === "Dismiss", "Tab missed Dismiss");
      await press("Enter");
      await wait(40);
      check(JSON.stringify(dismissed) === JSON.stringify({ sessionId: source.id, id: suggestion.id }), "Enter did not dismiss the card");
      check(document.activeElement?.matches(".content-composer textarea"), "Dismiss did not focus the composer");
      check(document.querySelector('.visually-hidden[aria-live="polite"]')?.textContent === "Team suggestion dismissed",
        "Dismiss did not announce its result");
    } finally { useSessionView.setState(prior, true); }
  });

  await test("a fresh Claude draft reads the resolved default before opening the picker", async render => {
    draftWorkspace();
    const opus = { ...catalog.models[0]!, id: "opus", resolvedModel: "claude-opus-5-5", label: "Opus 5.5",
      isDefault: true, efforts: [{ id: "medium", label: "Medium" }] };
    const models = [opus, catalog.models[1]!];
    useWorkspace.setState({ catalogs: { "claude|": { catalog: { ...catalog, models } } } });
    const probes: unknown[] = [];
    connect((method, params) => {
      if (method === "harness.draftEffort") {
        probes.push((params as { model: string }).model);
        return { validated: true, effortInfo: { effective: "medium", inherited: { value: "medium" }, recommended: "medium", override: null } };
      }
    });
    render(draftComposer);
    await wait(45);
    check(probes.includes(opus.resolvedModel), "Default validation did not use the resolved model");
    check(button(".composer-model-name")?.textContent === opus.label && button(".composer-effort")?.textContent === "Medium", "Closed default chip omitted model or effort");
    click('[title="Model and effort"]');
    check(!!button('.effort-stop[title*="Medium · Recommended"]'), "Missing Medium recommendation");
      flushSync(() => menuItem("New")!.click());
    await wait(35);
    check(draftStore.getState().launch.model === "New", "Explicit choice was lost");
    click('[title="Model and effort"]');
      const inherited = [...document.querySelectorAll<HTMLButtonElement>(".menu-item")].find(row =>
      row.querySelector(".menu-badge")?.textContent === "Default" && !row.closest("[inert]"));
    check(inherited?.querySelector(".menu-label")?.textContent === opus.label, "Missing concrete Default row");
    const before = probes.length;
    flushSync(() => inherited.click());
    await wait(35);
    check(probes[before] === opus.resolvedModel && draftStore.getState().launch.model === null, "Default did not validate and return to inheritance");
  });

  await test("message reference respects application reduced motion", async render => {
    document.documentElement.dataset.reducedMotion = "true";
    try { await referenceJump(render); } finally { delete document.documentElement.dataset.reducedMotion; }
  });

  await test("Activity focuses the selected pin in General", async render => {
    const goal = { id: "goal", kind: "goal", body: { text: "Test Goal" }, state: "approved", raiser: { kind: "user" } } as const;
    const answer = { ...goal, id: "answer", kind: "finish", body: { answer: "The team answer." } } as const;
    const detail = {
      id: "focus-team", name: "Team", projectId: "project", state: "done", createdAt: 1, teamMode: "normal",
      defaultWorkspace: "shared", formerNames: {}, members: [], tasks: [], planStatus: null,
      goal: { text: "Test Goal", state: "done", decisionId: goal.id },
      threads: [{ name: "general", members: [], dm: false, closed: true, planning: false, unreadCount: 0 }],
    } as TeamDetail;
    useTeams.setState({ teams: { [detail.id]: { detail, decisions: [goal, answer] as TeamDecision[], needs: [] } } });
    connect(method => method === "team.readThread" ? Array.from({ length: 25 }, (_, i) => ({
      number: i + 1, text: "Team post " + i, sender: { kind: "user" }, refs: [],
    })) : method === "team.turns" ? { turns: [], nextBefore: null } : []);
    render(<div style={{ display: "flex", height: 420 }}><TeamView id={detail.id} /></div>);
    await wait(30);
    const history = () => document.querySelector<HTMLDivElement>(".thread-history")!;
    check(history().scrollHeight > history().clientHeight, "The General fixture must scroll");
    for (const label of ["Goal", "Final answer"]) {
      click('[aria-label="Team view"] button:last-child');
      const row = [...document.querySelectorAll<HTMLButtonElement>(".activity-row")]
        .find(button => button.querySelector(".activity-subject")?.textContent === label)!;
      flushSync(() => row.click());
      click(".activity-detail button");
      await wait(30);
      check(document.activeElement?.getAttribute("aria-label") === label, label + " was not focused");
      if (label === "Final answer") check(history().scrollTop > 0, "The answer was not scrolled into view");
    }
  });

  await test("team permissions show context and open the specific request in chat", async render => {
    const member = TeamDetail.shape.members.element.parse({ sessionId: "m", harness: "claude", displayName: "Mira", presence: "blocked", held: false });
    const request = { id: "r", title: "Run a command", kind: "command", command: "git status", reason: null,
      defaultToNo: false, outsideFolders: false, allowDeny: true, asksAccess: false, mainCopy: false } as const;
    const saved = useWorkspace.getState().select;
    let target: unknown;
    useWorkspace.setState({ select: (id, requestId) => { target = [id, requestId]; } });
    try {
      render(<RequestItem member={member} request={request} announce={() => {}} />);
      const card = document.querySelector(".work-card")!.textContent!;
      check(card.includes("git status") && card.includes("Allow once"), "Missing inline command");
      click(".work-actions button:last-child");
      check(JSON.stringify(target) === '["m","r"]', "Review did not target the original request");
    } finally { useWorkspace.setState({ select: saved }); }
  });

  await test("unconfirmed team messages offer a single explicit resend", async render => {
    draftWorkspace();
    const detail = TeamDetail.parse({ id: "delivery", name: "Interface", projectId: "project", state: "active", createdAt: 1,
      teamMode: "normal", defaultWorkspace: "shared", goal: { text: "Review keyboard navigation", state: "active" },
      members: [{ sessionId: "m", harness: "claude", displayName: "Mira", presence: "working", held: false }],
      unconfirmed: [{ sessionId: "m", thread: "general", number: 42, dispatchId: "send" }],
      threads: [{ name: "general", source: "user", creatorId: null, members: ["m"], dm: false, closed: false, planning: false, unreadCount: 0 }] });
    useTeams.setState({ teams: { [detail.id]: { detail, decisions: [], needs: [] } } });
    const calls: unknown[] = [];
    connect(async (method, params) => {
      if (method === "team.resend") { calls.push(params); await wait(50); return { ok: true }; }
      return [];
    });
    render(<div className="app-body" style={{ display: "flex", height: 500 }}><TeamView id={detail.id} /></div>);
    await wait(30);
    check(button(".delivery-warning").textContent?.includes("Mira"), "Missing recipient");
    button(".delivery-warning .team-link").focus();
    await nativeKey("Tab");
    check(document.activeElement?.textContent === "Resend", "Missing resend focus");
    click(".delivery-warning .btn-gray");
    click(".delivery-warning .btn-gray");
    check(calls.length === 1 && JSON.stringify(calls[0]).includes('"dispatchId":"send"'), "Repeated the delivery");
    await wait(60);
  });

  await test("the Action Center opens agents and tasks in the panel and walks the board by keyboard", async render => {
    const task = (id: string, state: string) => ({ id, title: id, state, workspaceTaskId: id, parent: null, thread: null, workspace: "shared", workspaceOverride: null, workspaceLocked: false,
      acceptanceCriteria: ["It works"], expectedPaths: [], requiredReviews: 1, implementors: [], implementedBy: [], dependencies: [], flaggedDependencies: [],
      defaultReviewer: null, baseline: null, baselineSubmission: null, submission: null, reviewCriteria: [], chunks: [], reviews: [], findings: [] });
    const detail = TeamDetail.parse({ id: "board-team", name: "Team", projectId: "project", state: "active", createdAt: 1, teamMode: "normal", defaultWorkspace: "shared",
      members: [{ sessionId: "m", harness: "claude", displayName: "Mara", presence: "working", activity: "Reading notes.md", held: false }],
      tasks: [task("First", "open"), task("Second", "open"), task("Shipped", "complete")], goal: { text: "Ship", state: "active" },
      threads: [{ name: "general", source: "user", creatorId: null, members: ["m"], dm: false, closed: false, planning: false, unreadCount: 0 }] });
    useTeams.setState({ teams: { [detail.id]: { detail, decisions: [], needs: [] } } });
    connect(method => method === "team.turns" ? { turns: [], nextBefore: null } : []);
    render(<div className="app-body" style={{ display: "flex", width: 1200, height: 600 }}><TeamView id={detail.id} /></div>);
    const panel = () => document.querySelector<HTMLElement>(".panel");
    click('[aria-label="Team view"] button:last-child');
    click(".action-center .screen-list button");
    check(panel()?.textContent?.includes("Reading notes.md"), "The agent's details did not open in the panel");
    click(".team-views button:nth-child(2)");
    check(!panel(), "Changing view left the last selection open");
    click('[data-task="First"]');
    check(panel()?.querySelector('[aria-label="First"]'), "The task did not open in the panel");
    flushSync(() => key("ArrowDown"));
    check(panel()?.querySelector('[aria-label="Second"]') && document.activeElement?.matches('[data-task="Second"]'), "Down did not reach the next task");
    flushSync(() => key("ArrowRight"));
    check(document.activeElement?.matches('[data-task="Shipped"]'), "Right did not skip the empty columns");
    flushSync(() => key("Escape"));
    check(!panel() && document.activeElement?.matches('[data-task="Shipped"]'), "Escape did not close the task and stay on its card");
  });

  await test("Escape discards a changed hex color while Enter and blur commit", async render => {
    const changes: string[] = [];
    render(<AccentPicker value="#abcdef" onChange={v => changes.push(v)} />);
    click(".accent-swatch-rainbow");
    edit(".accent-hex-input", "#112233");
    flushSync(() => key("Escape"));
    check(!changes.length && document.activeElement === button(".accent-swatch-rainbow"), "Escape committed the edit");
    click(".accent-swatch-rainbow");
    edit(".accent-hex-input", "#223344");
    flushSync(() => key("Enter"));
    edit(".accent-hex-input", "#334455");
    flushSync(() => button(".accent-swatch-rainbow").focus());
    check(changes.join(",") === "#223344,#334455", "Enter or blur failed to commit: " + JSON.stringify(changes));
  });
  await test("custom themes preview, refuse unreadable colors, save, import and delete", async render => {
    const root = document.documentElement, previous = { ...root.dataset };
    const terret = window.terret, connection = useConnection.getState(), write = navigator.clipboard.writeText;
    Object.assign(window, { terret: { ...window.terret, getSystem: async () => ({ dark: false, reducedMotion: true }),
      onSystemChange: () => () => {}, setThemeSource() {}, setWindowColors() {} } });
    let settings = defaultSettings(), copied = "";
    navigator.clipboard.writeText = async text => { copied = text; };
    function Scene() {
      const appearance = useConnection(s => s.settings!.appearance);
      const [preview, setPreview] = useState<SettingsPatch["appearance"]>();
      useAppearance(preview);
      return <CustomPalettes value={appearance} onPreview={setPreview} save={async patch => {
        settings = applySettingsPatch(settings, SettingsPatch.parse({ appearance: patch }));
        useConnection.setState({ settings });
        return true;
      }} />;
    }
    const press = (text: string) => flushSync(() => {
      const target = [...document.querySelectorAll<HTMLButtonElement>("button")].findLast(b => b.textContent === text);
      check(target, "Missing button " + text);
      target.click();
    });
    const background = () => getComputedStyle(document.body).getPropertyValue("--bg-window").trim();
    const color = (name: string) => {
      const label = [...document.querySelectorAll<HTMLLabelElement>(".palette-color")].find(l => l.textContent === name)!;
      label.control!.id = "color-" + name.toLowerCase();
      return "#color-" + name.toLowerCase();
    };
    try {
      useConnection.setState({ settings });
      render(<Scene />);
      await waitForUi(() => root.dataset.palette === "quartz", "Appearance was not applied");
      for (const theme of ["dark", "light"]) {
        root.dataset.theme = theme;
        for (const { id } of PALETTES) {
          const [problem] = paletteProblems(readPalette(id));
          check(!problem, `A copy of ${id} made in ${theme} can't be saved: ${problem}`);
        }
      }
      press("New theme…");
      edit(color("Background"), "#fff8e8");
      await waitForUi(() => background() === "#fff8e8", "The window did not preview the new color");
      check(Object.keys(settings.appearance.customPalettes).length === 0 && localStorage.getItem("terret.look")?.includes("quartz"), "The preview was saved");
      edit(color("Text"), "#fff0d0");
      await wait(20);
      check(getComputedStyle(root).getPropertyValue("--label").trim() !== "#fff0d0", "An unreadable color was previewed");
      check(button("dialog .btn-filled").disabled && document.querySelector(".palette-problems li"), "An unreadable theme could be saved");
      edit(color("Text"), "#221100");
      click("dialog .btn-filled");
      await waitForUi(() => !document.querySelector("dialog"), "Saving did not close the editor");
      const [id] = Object.keys(settings.appearance.customPalettes);
      check(settings.appearance.palette === id && root.dataset.palette === id && background() === "#fff8e8", "The saved theme was not selected");
      press("Edit…");
      edit(color("Background"), "#ffffff");
      press("Cancel");
      await waitForUi(() => background() === "#fff8e8", "Cancel kept the preview");
      press("Copy as JSON");
      await waitForUi(() => !!copied, "The theme was not copied");
      press("Delete…");
      click("dialog .btn-destructive");
      await waitForUi(() => root.dataset.palette === "quartz" && background() === "#ffffff", "Deleting did not return to Quartz");
      press("Import…");
      edit(".palette-json", "{}");
      click("dialog .btn-filled");
      await waitForUi(() => !!document.querySelector("dialog [role=alert]"), "A broken theme was imported");
      edit(".palette-json", copied);
      click("dialog .btn-filled");
      await waitForUi(() => background() === "#fff8e8" && !document.querySelector("dialog"), "The copied theme could not be imported");
    } finally {
      render(null);
      document.getElementById("custom-palettes")?.remove();
      for (const key of Object.keys(root.dataset)) delete root.dataset[key];
      Object.assign(root.dataset, previous);
      navigator.clipboard.writeText = write;
      useConnection.setState(connection, true);
      window.terret = terret;
    }
  });
  await test("startup keeps the saved theme until settings arrive", async render => {
    const root = document.documentElement, previous = { ...root.dataset }, terret = window.terret, connection = useConnection.getState();
    const sources: string[] = [], windows: string[] = [];
    Object.assign(window, { terret: { ...window.terret, getSystem: async () => ({ dark: true, reducedMotion: true }),
      onSystemChange: () => () => {}, setThemeSource: (source: string) => sources.push(source),
      setWindowColors: ({ background }: { background: string }) => windows.push(background) } });
    const Scene = () => { useAppearance(undefined); return null; };
    try {
      useConnection.setState({ settings: applySettingsPatch(defaultSettings(), { appearance: { palette: "paper", theme: "light" } }) });
      render(<Scene key="before" />);
      await waitForUi(() => root.dataset.theme === "light" && root.dataset.palette === "paper", "Appearance was not applied");
      render(null);
      // A new start on a dark Windows, before the server has sent the settings.
      useConnection.setState({ settings: null });
      delete root.dataset.palette;
      root.dataset.theme = "dark";
      sources.length = windows.length = 0;
      restoreAppearance();
      render(<Scene key="after" />);
      await wait(50);
      check(root.dataset.theme === "light" && root.dataset.palette === "paper", "Startup showed another theme");
      check(sources.every(source => source === "light") && windows.every(color => color === "#faf9f7") && windows.length === 1, "The window frame used another theme");
    } finally {
      render(null);
      document.getElementById("custom-palettes")?.remove();
      localStorage.removeItem("terret.look");
      for (const key of Object.keys(root.dataset)) delete root.dataset[key];
      Object.assign(root.dataset, previous);
      useConnection.setState(connection, true);
      window.terret = terret;
    }
  });
  await test("accent arrows move selection and leave one swatch in the tab order", render => {
    function Picker() {
      const [value, setValue] = useState("#abcdef");
      return <AccentPicker value={value} onChange={setValue} />;
    }
    render(<Picker />);
    const radios = [...document.querySelectorAll<HTMLButtonElement>('.accent-swatches [role="radio"]')];
    const selected = (radio: HTMLButtonElement) =>
      radios.filter(r => r.tabIndex === 0).length === 1 && radio.tabIndex === 0 && radio.getAttribute("aria-checked") === "true";
    const custom = radios.at(-1)!;
    check(selected(custom), "Custom accent was not the single tab stop");
    custom.focus();
    flushSync(() => key("ArrowRight"));
    check(selected(radios[0]!) && document.activeElement === radios[0], "Right did not wrap to the first preset");
    flushSync(() => key("ArrowDown"));
    check(selected(radios[1]!) && document.activeElement === radios[1], "Down did not select and focus the next preset");
    flushSync(() => key("ArrowUp"));
    flushSync(() => key("ArrowLeft"));
    check(document.activeElement?.matches(".accent-hex-input"), "Left did not open the custom editor");
    edit(".accent-hex-input", "#abc123");
    flushSync(() => key("Enter"));
    check(selected(custom), "Edited custom color was not the single tab stop");
  });
  await test("harness sections use the registry and reveal account identity only after confirmation", async render => {
    const harnesses = ["first", "third"].map(id => ({ id, displayName: "Harness " + id, capabilities: {},
      installInstructionsUrl: "https://example.com/" + id, terminalCommands: { interactive: [id], login: [id, "login"] } }));
    const account = "private@example.test";
    const missing = "Harness first was not found.";
    useWorkspace.setState({ harnesses, probes: { first: { ...probe(), installed: false, error: missing, setup: { command: ["installer", "first"] } }, third: { ...probe(), auth: { state: "signed-in", account, detail: "private org" } } } });
    render(<SettingsSheet settings={defaultSettings()} onSetup={() => {}} onPreviewAppearance={() => {}} />);
    button("#tab-General").focus();
    flushSync(() => { key("ArrowDown"); });
    await wait(20);
    const pane = () => document.querySelector<HTMLElement>(".settings-pane")!;
    const press = (label: string) => flushSync(() => [...pane().querySelectorAll("button")].find(b => b.textContent === label)!.click());
    check(document.activeElement?.id === "tab-Harnesses", "ArrowDown did not select and focus Harnesses");
    check(pane().querySelector(".cli-status")?.textContent === missing, "Settings repeated the missing CLI status");
    check(pane().querySelectorAll("section").length === 3 && pane().querySelectorAll("a").length === 1, "Missing registered harness, or install link on an installed CLI");
    check(pane().querySelector('section[aria-label="Custom ACP agents"] .settings-agents-heading button')?.textContent === "Add ACP agent…",
      "ACP agents have no dedicated Add control");
    check(pane().textContent?.includes("Install in terminal") && !pane().textContent?.includes("Update in CLI"), "Incorrect maintenance actions");
    check(!pane().innerHTML.includes(account) && !pane().innerHTML.includes("private org"), "Identity visible on open");
    press("Show…");
    check(pane().textContent?.includes("signed in to Harness third?") && !pane().innerHTML.includes(account), "Confirmation disclosed the account");
    press("Cancel");
    check(!pane().innerHTML.includes(account), "Cancel revealed account");
    press("Show…"); press("Show");
    check(pane().textContent?.includes(account), "Confirmed account was hidden");
    click("#tab-General"); await wait(20); click("#tab-Harnesses"); await wait(20);
    check(!pane().innerHTML.includes(account), "Consent persisted across tabs");
    check(pane().querySelector('input[aria-label="Harness first binary path"]'), "Settings omitted binary path");
    const previous = useConnection.getState();
    try {
      useConnection.setState({ server: { ...previous.server!, dataDir: "C:/fixture" } });
      render(<AgentSettings compact agents={{}} onTerminal={() => {}} />);
      const section = (id: string) => document.querySelector('section[aria-label="Harness ' + id + '"]')!;
      check(section("first").querySelector("button.btn-gray")?.textContent === "Install in terminal", "Missing install button in setup");
      check(section("first").querySelector(".cli-status")?.textContent === missing, "Setup repeated the missing CLI status");
      const link = section("first").querySelector("a")!;
      link.parentElement!.style.setProperty("--accent-text", "#123456");
      check(getComputedStyle(link).color === getComputedStyle(section("first")).color, "Setup instructions should use the label color");
      check(link.textContent === "Install instructions", "Setup omitted instructions");
      check(link.getBoundingClientRect().bottom < section("first").querySelector(".form-group")!.getBoundingClientRect().bottom,
        "Setup instructions touch the edge of the card");
      check(!section("third").querySelector("a"), "Setup offered install instructions for an installed CLI");
      check(!section("third").querySelector("button") && !section("first").querySelector("input"), "Setup exposed advanced or signed-in actions");
      flushSync(() => useWorkspace.setState({ probes: { third: probe(false) } }));
      check(section("third").querySelector("button")?.textContent?.trim() === "Sign in", "Setup omitted sign-in");
      const ready = { ...probe(), ready: true, auth: { state: "unknown" as const, account: null, detail: null } };
      flushSync(() => useWorkspace.setState({ probes: { third: ready } }));
      for (const compact of [true, false]) {
        render(<AgentSettings compact={compact} agents={{}} onTerminal={() => {}} />);
        check(section("third").textContent?.includes("Ready") && !section("third").querySelector(".cli-account-actions, .cli-maintenance"),
          "Ready agent without account details offered sign-in or installation");
      }
    } finally { useConnection.setState(previous); }
  });
  await test("Settings and startup recovery open logs and copy safe diagnostics", async render => {
    let opened = 0;
    let copied = "";
    const restored: string[] = [], folders: string[] = [], deleted: string[] = [];
    const original = { terret: window.terret, write: navigator.clipboard.writeText };
    Object.assign(window, { terret: { ...window.terret,
      getDiagnosticPaths: async () => ({ dataDir: "C:/Users/Test/Terret/data", homeDir: "C:/Users/Test" }),
      openLogsFolder: async () => { opened++; }, getSystem: async () => ({ dark: false, reducedMotion: true }),
      listBackups: async () => [
        { name: "future", version: "0.3.0", schema: 99, time: "2026-12-05T10:20:00Z", protected: true, problem: "Incompatible data" },
        { name: "original", version: "0.1.0", schema: 31, time: "2026-12-04T09:10:00Z", protected: false },
      ].filter(b => !deleted.includes(b.name)),
      deleteBackup: async (name: string) => { deleted.push(name); return true; },
      restoreBackup: async (name: string) => { restored.push(name); return false; },
      openBackupsFolder: async () => { folders.push("backups"); },
      onSystemChange: () => () => {}, setThemeSource() {}, setWindowColors() {},
    } });
    navigator.clipboard.writeText = async value => { copied = value; };
    try {
      useWorkspace.setState({ harnesses: [{ id: "codex", displayName: "Codex", capabilities: {}, terminalCommands: { login: [], interactive: [] } }], probes: { codex: { ...probe(), version: "1.2.3", path: "D:/codex.exe" } } });
      for (const offline of [true, false]) {
        render(offline ? <StartupFailure error="Could not open C:/Users/Test/Terret/data/logs" /> : <SettingsSheet settings={defaultSettings()} onSetup={() => {}} onPreviewAppearance={() => {}} />);
        await wait(25);
        if (!offline) { click("#tab-Server"); await wait(20); }
        else check(document.querySelector(".startup-failure [role=alert]")?.textContent?.includes("~/Terret/data/logs"), "Startup error exposed the home path");
        if (!offline) check(document.querySelector(".diagnostic-details")?.textContent?.includes("D:/codex.exe"), "About omitted the resolved CLI");
        const controls = [...document.querySelectorAll<HTMLButtonElement>(".diagnostic-actions button")];
        controls.find(b => b.textContent === (offline ? "Restore backup…" : "Manage backups…"))!.click();
        await wait(10);
        const choices = [...document.querySelectorAll<HTMLButtonElement>(".backup-list button.btn-gray")];
        check(choices[0]?.disabled && choices[1]?.closest("li")?.textContent?.includes("Schema 31"), "Missing compatibility or schema");
        check(choices[0]?.closest("li")?.textContent?.includes("Incompatible data"), "Missing refusal reason");
        choices[1]!.click();
        await wait(15);
        if (!offline) {
          const remove = document.querySelectorAll<HTMLButtonElement>(".backup-list .btn-destructive");
          check(remove[0]?.disabled && !remove[1]?.disabled, "Protected backup can be deleted");
          remove[1]!.click();
          await waitForUi(() => document.querySelectorAll(".backup-list li").length === 1, "Deletion did not refresh the list");
          check(deleted.join() === "original", "Wrong backup deleted");
        } else check(!document.querySelector(".backup-list .btn-destructive"), "Startup offered deletion");
        await wait(10);
        controls.find(b => b.textContent === "Open backups folder")!.click();
        const heading = document.querySelector(".startup-failure h1");
        const top = heading?.getBoundingClientRect().top;
        controls.find(b => b.textContent === "Open logs folder")?.click();
        controls.find(b => b.textContent === "Copy diagnostics")?.click();
        await wait(10);
        check(heading?.getBoundingClientRect().top === top, "Copying diagnostics moved the heading");
        check(copied.includes(offline ? "Codex: Unavailable (server offline)" : "Codex: 1.2.3 · D:/codex.exe"), "Wrong CLI diagnostics");
        check(copied.includes("~/Terret/data") && !copied.includes("private"), "Diagnostics exposed private text");
      }
      check(opened === 2, "Both pages must open the native logs folder");
      check(restored.join() === "original,original" && folders.length === 2, "Both pages must use the selected backup");
    } finally {
      render(null);
      navigator.clipboard.writeText = original.write;
      window.terret = original.terret;
    }
  });
  await test("new chat retains focus through its probe and cancels on navigation", async render => {
    draftWorkspace();
    useWorkspace.setState({ loaded: true });
    let finish!: (value: HarnessProbe) => void;
    connect(method => method === "harness.probe" ? new Promise(resolve => { finish = resolve; }) : catalog);
    render(<><button id="elsewhere">Elsewhere</button><Main /></>);
    for (const leave of [true, false]) {
      const checking = useWorkspace.getState().refreshProbes();
      flushSync(() => useWorkspace.getState().newSession());
      check(!document.querySelector(".content-composer textarea"), "Composer appeared before its probe");
      button("#elsewhere").focus();
      if (leave) flushSync(() => useWorkspace.getState().select(null));
      finish(probe());
      await checking;
      await wait(20);
      check(document.activeElement?.matches(leave ? "#elsewhere" : ".content-composer textarea"), "Focus did not follow the latest navigation");
    }
  });

  await test("workspace load errors retry the initial lists from the loading view", async render => {
    draftWorkspace();
    let failed = true, lists = 0;
    connect(method => {
      if (method === "harness.catalog") return catalog;
      if (method === "harness.defaultMode") return { mode: "default" };
      if (method === "session.list") {
        lists++;
        if (failed) throw new Error("Sessions unavailable");
      }
      return [];
    });
    await useWorkspace.getState().load();
    render(<Main />);
    check(document.querySelector("[role=alert]")?.textContent?.includes("Sessions unavailable"), "The loading view hid the error");
    failed = false;
    click(".empty-state button");
    await wait(20);
    check(lists === 2 && document.querySelector(".content-composer textarea"), "Retry did not reload the workspace");
  });

  await test("rechecking Git reloads the selected repository", async render => {
    draftWorkspace();
    const project = { id: "p", name: "Project", path: "C:/fixture", createdAt: 1 };
    draftStore.setState({ launch: { projectId: "p", harness: "claude" } });
    useWorkspace.setState({ loaded: true, projects: [project],
      probes: { claude: { ...probe(), setup: { gitAvailable: false } } } });
    let git = false, reads = 0;
    connect(method => {
      if (method === "project.git") { reads++; return { isRepo: git, hasCommits: git, branch: git ? "main" : null }; }
      if (method === "harness.probe") return { ...probe(), setup: { gitAvailable: git } };
      return method === "harness.catalog" ? catalog : {};
    });
    render(draftComposer);
    await wait(10);
    git = true;
    await useWorkspace.getState().refreshProbes();
    await wait(15);
    check(reads === 2 && useWorkspace.getState().git.p?.hasCommits, "The open project kept the previous Git facts");
  });

  await test("Settings waits for the saved installation before opening its terminal", async render => {
    const previous = useConnection.getState();
    const old = { executable: "npm-managed.cmd", extraArgs: "" };
    const edited = { executable: "native.exe", extraArgs: "--verbose" };
    const settings = { ...defaultSettings(), agents: { codex: old } };
    const npm = { ...probe(), installed: false, path: null, setup: { command: ["npm.cmd", "install"] } };
    let finish!: (value: HarnessProbe) => void;
    const commands: ParamsOf<"terminal.open">[] = [];
    connect((method, params) => {
      if (method === "harness.probe") return useConnection.getState().settings?.agents.codex?.executable === old.executable
        ? npm : new Promise(resolve => { finish = resolve; });
      if (method === "terminal.open") { commands.push(params as ParamsOf<"terminal.open">); return { terminalId: "id" }; }
      return {};
    });
    useConnection.setState({ settings, server: { ...previous.server!, dataDir: "C:/fixture" } });
    useWorkspace.setState({ harnesses: [{ id: "codex", displayName: "Codex", capabilities: {},
      terminalCommands: { interactive: ["codex"], login: ["codex", "login"] } }], probes: { codex: npm } });
    try {
      render(<AgentSettings agents={settings.agents} onTerminal={() => {}}
        beforeOpen={async () => { useConnection.setState({ settings: { ...settings, agents: { codex: edited } } }); return true; }} />);
      await wait(10);
      click(".cli-maintenance button");
      await wait(10);
      check(!commands.length, "The npm action ran while the saved override was being checked");
      finish({ ...probe(), path: "resolved-native.exe" });
      await wait(15);
      check(!commands.length, "The installer ran after the CLI became available");
      flushSync(() => useWorkspace.setState({ probes: { codex: { ...probe(), installed: false, setup: { hint: "Change or clear binary path." } } } }));
      check(!document.querySelector("section button") && document.querySelector("section")?.textContent?.includes("Change or clear binary path."),
        "A missing override still offered a terminal action");
    } finally { render(null); useConnection.setState(previous, true); }
  });

  await test("new workspace folders need trust and worktree handoff uses the existing project", async render => {
    const previous = useConnection.getState(), terret = window.terret;
    const session = menuSession("folder-trust");
    const path = "C:/added";
    const checks: string[] = [];
    const writes: { method: string; params: unknown }[] = [];
    let trusted = false;
    window.terret = { ...terret, pickFolder: async () => path, confirmAddFolder: async folder => {
      checks.push(folder);
      return trusted;
    } };
    connect((method, params) => {
      if (method === "project.folderNeedsTrust") return true;
      if (method === "session.workspace" && !(params as ParamsOf<"session.workspace">).folders)
        return { cwd: session.cwd, extraRoots: [], version: "version" };
      if (method === "session.handoffPreview")
        return { root: session.cwd, head: "head", count: 0, ignoredCount: 0, changed: [], ignored: [], fingerprint: "fingerprint" };
      writes.push({ method, params });
      return { cwd: path };
    });
    const press = (name: string) => flushSync(() => {
      const control = [...document.querySelectorAll("button")].find(b => b.textContent === name);
      check(control, "Missing control " + name);
      control.click();
    });
    try {
      render(<WorkspaceFolders sessionId={session.id} blocked={false} close={() => {}} />);
      await wait(10);
      press("Add folder\u2026");
      await wait(10);
      press("Apply folders");
      await wait(10);
      check(checks[0] === path && !writes.length, "An unconfirmed folder was applied");
      trusted = true;
      press("Apply folders");
      await wait(10);
      check(writes[0]?.method === "project.add" && (writes[1]?.params as ParamsOf<"session.workspace">)?.folders?.extraRoots[0] === path,
        "The confirmed workspace folder was not applied");
      render(<HandoffSheet session={session} close={() => {}} />);
      await wait(10);
      trusted = false;
      press("Move conversation");
      await wait(10);
      check(checks.length === 2 && writes.some(w => w.method === "session.handoff"), "Handoff asked again for folder trust");
    } finally {
      render(null);
      useConnection.setState(previous, true);
      window.terret = terret;
    }
  });

  await test("screens keep the sidebar menus and hand focus back to a new chat", async render => {
    const previous = useConnection.getState(), terret = window.terret;
    try {
      draftWorkspace();
      Object.assign(window, { terret: { ...window.terret, getSystem: async () => ({ dark: false, reducedMotion: true }),
        onSystemChange: () => () => {}, setThemeSource() {}, setWindowColors() {} } });
      const chat = { ...menuSession("screen-chat"), projectId: CHATS_PROJECT_ID }, settings = defaultSettings();
      useUi.setState({ settingsOpen: false, panelOpen: false, sidebarOpen: true });
      useWorkspace.setState({ loaded: true, sessions: { [chat.id]: chat } });
      useConnection.setState({ state: "open", client: undefined, server: { ...previous.server!, version: "test", dataDir: "C:/fixture" },
        settings: { ...settings, onboarding: { ...settings.onboarding, completed: true } } });
      flushSync(() => useWorkspace.getState().openScreen("archive"));
      render(<App />);
      check(document.querySelector("main.screen")?.getAttribute("aria-label") === "Archive" && !document.querySelector(".content-composer"),
        "The screen did not replace the conversation");
      click(actionButton(chat));
      check(menuItem("Rename…"), "A sidebar chat's menu did not open beside a screen");
      flushSync(() => key("Escape"));
      click(".sidebar-actions .list-row");
      await wait(40);
      check(document.activeElement?.matches(".content-composer textarea"), "New chat left focus behind");
    } finally {
      render(null);
      useWorkspace.setState({ screen: null });
      useConnection.setState(previous, true);
      window.terret = terret;
    }
  });

  await test("closing onboarding focuses the composer", async render => {
    const previous = useConnection.getState(), terret = window.terret;
    const settings = defaultSettings();
    try {
      draftWorkspace();
      Object.assign(window, { terret: { ...window.terret, getSystem: async () => ({ dark: false, reducedMotion: true }),
        onSystemChange: () => () => {}, setThemeSource() {}, setWindowColors() {} } });
      useUi.setState({ settingsOpen: false, panelOpen: false });
      useConnection.setState({ state: "open", client: undefined, server: { ...previous.server!, version: "test", dataDir: "C:/fixture" }, settings,
        updateSettings: async patch => useConnection.setState({ settings: applySettingsPatch(useConnection.getState().settings!, patch) }) });
      render(<App />);
      key("Escape");
      check(!document.querySelector(".app"), "Setup left the workspace mounted behind it");
      check(!!document.querySelector(".first-run"), "Escape dismissed first run");
      edit('input[aria-label="Display name"]', "Keep this name");
      flushSync(() => key("Enter"));
      check(document.querySelector(".first-run .accent-swatches"), "Enter did not continue to Appearance");
      button('.first-run .accent-swatch[aria-checked="true"]').focus();
      flushSync(() => key("ArrowRight"));
      click(".onboarding-actions button:last-child");
      check(!!document.querySelector(".first-run section[aria-label='Claude Code']"), "Setup did not render the registered harness");
      check(!document.querySelector(".first-run input") && !document.querySelector(".first-run")?.textContent?.includes("CLI settings"), "Setup exposed advanced harness settings");
      check(!document.querySelector(".first-run .sheet-scrim"), "Setup has a dismissible backdrop");
      const page = document.querySelector<HTMLElement>(".first-run")!;
      const body = page.querySelector<HTMLElement>(".onboarding-content")!;
      const footer = page.querySelector(".onboarding-actions")!;
      page.style.height = "230px";
      const footerBottom = footer.getBoundingClientRect().bottom;
      body.scrollTop = body.scrollHeight;
      check(body.scrollTop > 0 && footer.getBoundingClientRect().bottom === footerBottom, "Scrolling the harness list moved the footer");
      check(page.getBoundingClientRect().bottom - footerBottom >= 12, "Footer lost its bottom padding");
      click(".onboarding-actions button:nth-last-child(2)");
      await wait(10);
      check(document.activeElement?.matches(".content-composer textarea"), "Typing would miss the composer");
      const skipped = useConnection.getState().settings!;
      check(skipped.profile.name === "Keep this name" && skipped.onboarding.completed, "Skip did not save the edited name");
      check(skipped.appearance.accent !== settings.appearance.accent, "Skip dropped the edited accent");
      check(skipped.integrations.enabled === settings.integrations.enabled, "Skip changed an unvisited preference");
      flushSync(() => useUi.getState().setSettingsOpen(true));
      flushSync(() => [...document.querySelectorAll("button")].find(b => b.textContent === "Run setup again")!.click());
      await wait(10);
      edit('.first-run input[aria-label="Display name"]', "Chosen name");
      for (let step = 0; step < 3; step++) click(".onboarding-actions button:last-child");
      click('.first-run input[aria-label="Terret integrations"]');
      click(".onboarding-actions button:last-child");
      click(".onboarding-actions button:last-child");
      await wait(10);
      check(!document.querySelector(".first-run") && useConnection.getState().settings?.profile.name === "Chosen name", "Continue did not finish setup or save edits");
      check(useConnection.getState().settings?.integrations.enabled !== settings.integrations.enabled, "Integration preference was lost");
      const appBody = button(".app-body");
      appBody.style.flex = "none";
      appBody.style.width = "680px";
      flushSync(() => useUi.getState().openPanel("details"));
      await wait(30);
      check(appBody.dataset.overlayPanel === "true" && button(".panel") && useUi.getState().panelOpen, "Narrow layout discarded the inspector");
      appBody.style.width = "840px";
      await wait(30);
      check(appBody.dataset.overlayPanel === "false" && button(".panel") && useUi.getState().panelOpen, "Widening did not redock the open inspector");
      appBody.style.height = "200px";
      check(button(".content").getBoundingClientRect().bottom <= appBody.getBoundingClientRect().bottom, "A short window pushed the composer out of view");
      appBody.style.flex = appBody.style.width = appBody.style.height = "";
      flushSync(() => useUi.setState({ panelOpen: false }));
      const chooseFolder = useWorkspace.getState().chooseFolder;
      let picked = 0;
      try {
        const project = { id: "p", name: "Chosen", path: "C:/Chosen", createdAt: 1 };
        useWorkspace.setState({ projects: [project], chooseFolder: async () => {
          picked++;
          if (picked === 3) return null;
          useWorkspace.getState().newSession("p");
          return project;
        } });
        flushSync(() => {
          useUi.setState({ settingsOpen: false });
          useConnection.setState({ settings });
        });
        for (let step = 0; step < 4; step++) click(".onboarding-actions button:last-child");
        check(button(".onboarding-actions button:last-child").textContent === "Choose folder…", "Finish did not name the next step");
        click(".onboarding-actions button:last-child");
        await wait(10);
        check(picked === 1 && draftStore.getState().launch.projectId === "p" && document.activeElement?.matches(".content-composer textarea"),
          "First run did not hand the chosen folder to the focused composer");
        const save = useConnection.getState().updateSettings;
        flushSync(() => useConnection.setState({ settings, updateSettings: async () => { throw new Error("Save failed"); } }));
        for (let step = 0; step < 5; step++) click(".onboarding-actions button:last-child");
        await wait(10);
        check(document.querySelector(".first-run [role=alert]")?.textContent === "Save failed", "Save failure closed setup");
        flushSync(() => useConnection.setState({ updateSettings: save }));
        click(".onboarding-actions button:last-child");
        await wait(10);
        check(!document.querySelector(".first-run") && draftStore.getState().launch.projectId === null,
          "Canceling the second picker retained the previous folder");
      } finally { useWorkspace.setState({ chooseFolder }); }
    } finally {
      render(null);
      useConnection.setState(previous);
      window.terret = terret;
    }
  });
  return results;
}

Object.assign(window, { runReview: run, async contrastLayout() {
  check(matchMedia("(forced-colors: active)").matches, "Contrast emulation inactive");
  const root = createRoot(document.getElementById("root")!);
  const render = (children: ReactNode) => flushSync(() => root.render(children));
  const style = (selector: string) => getComputedStyle(button(selector));
  try {
    const settings = defaultSettings();
    render(<SettingsSheet settings={settings} onSetup={() => {}} onPreviewAppearance={() => {}} />);
    check(button(".sheet").offsetWidth > 860 && button(".sheet").offsetHeight > 680, "Settings did not scale");
    check([...document.querySelectorAll(".form-group-title")].at(-1)?.textContent === "Setup", "Missing Setup title");
    check(style("#tab-General").backgroundColor !== style("#tab-Server").backgroundColor, "Selection lost in contrast mode");
    check(style("#tab-Server").outlineStyle === "solid", "Missing button edge");
    render(<OnboardingSheet settings={settings} onFinish={() => {}} onPreviewAppearance={() => {}} />);
    click(".onboarding-actions button:last-child");
    for (const step of [1, 4]) {
      if (step === 4) for (let i = 0; i < 3; i++) click(".onboarding-actions button:last-child");
      const group = button(".form-group").getBoundingClientRect();
      check(button(".form-row-stacked .segmented") && button(".onboarding-actions").getBoundingClientRect().top - group.bottom < 64,
        "Inconsistent options or distant footer at step " + step);
    }
    render(<><span className="review-cell diff-add" /><span className="review-cell diff-del" /><span className="status-dot" /></>);
    check(style(".diff-add").borderLeftStyle === "solid" && style(".diff-del").borderLeftStyle === "dashed", "Diff edges are indistinguishable");
    check(style(".status-dot").backgroundColor !== style("body").backgroundColor, "Status dot disappeared");
  } finally { root.unmount(); }
}, async systemReferenceJump() {
  document.documentElement.dataset.reducedMotion = String(matchMedia("(prefers-reduced-motion: reduce)").matches);
  check(document.documentElement.dataset.reducedMotion === "true", "System reduced motion is inactive");
  const root = createRoot(document.getElementById("root")!);
  try { await referenceJump(children => flushSync(() => root.render(children))); }
  finally { root.unmount(); }
} });
