import type { SettingsPatch } from "@terret/protocol";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { focusPane } from "./ui/control-focus.ts";
import { useWindowShortcuts } from "./state/shortcuts.ts";
import { Main, type MainHandle } from "./shell/Main.tsx";
import { OnboardingSheet } from "./shell/OnboardingSheet.tsx";
import { CONVERSATION_MIN, PANEL_MIN } from "./shell/inspector-sizing.ts";
import { ChatPanels } from "./shell/ChatPanels.tsx";
import { StartupFailure } from "./shell/StartupFailure.tsx";
import { SettingsSheet } from "./shell/SettingsSheet.tsx";
import { Sidebar } from "./shell/Sidebar.tsx";
import { PrivatePath } from "./ui/Disclosure.tsx";
import { useDisplayPath } from "./ui/path-display.ts";
import { Sheet } from "./ui/primitives.tsx";
import { ConversationBrowser } from "./shell/ConversationBrowser.tsx";
import { SessionMenu } from "./shell/SessionMenu.tsx";
import { SCREENS } from "./shell/screens.ts";
import { bindNavHistory } from "./state/nav-history.ts";
import { TitleBar } from "./shell/TitleBar.tsx";
import { useAppearance } from "./state/appearance.ts";
import { connect, useConnection } from "./state/connection.ts";
import { bindSessionView } from "./state/session-view.ts";
import { bindTeams, useTeams } from "./state/teams.ts";
import { NewTeamSheet } from "./teams/NewTeamSheet.tsx";
import { TeamView } from "./teams/TeamView.tsx";
import { useUi } from "./state/ui.ts";
import { bindWorkspace, useWorkspace } from "./state/workspace.ts";

export function App() {
  const ready = useConnection(s => !!s.server);
  const error = useConnection(s => s.state === "closed" ? s.error : undefined);
  useEffect(() => { void connect(); }, []);
  return error ? <StartupFailure error={error} /> : ready ? <WorkspaceWindow /> : <div className="empty-state" role="status">Loading workspace…</div>;
}

function WorkspaceWindow() {
  const [previewAppearance, setPreviewAppearance] = useState<SettingsPatch["appearance"]>();
  const { sidebarOpen, panelOpen, panelExpanded, settingsOpen, teamSheet, setTeamSheet, browser, setBrowser } = useUi();
  const client = useConnection((s) => s.client);
  const displayPath = useDisplayPath(true);
  const kept = useUi(s => s.keptWorktree);
  const panelWidth = useUi(s => s.panelWidth);
  const settings = useConnection((s) => s.settings);
  const [replaySetup, setReplaySetup] = useState(false);
  const onboarding = replaySetup || settings?.onboarding.completed === false;
  const enabled = settings?.integrations?.enabled === true;
  const agentTeams = enabled && settings?.integrations.agentTeams === true;
  const teamId = useWorkspace(s => enabled ? s.selectedTeamId : null);
  const project = useWorkspace(s => s.projects.find(p => p.id === teamSheet?.projectId));
  const source = useWorkspace(s => teamSheet?.sessionId ? s.sessions[teamSheet.sessionId] : undefined);
  const creating = agentTeams && teamSheet && project && (!teamSheet.sessionId || source);
  useEffect(() => {
    if (!agentTeams && teamSheet) setTeamSheet(null);
  }, [agentTeams, teamSheet, setTeamSheet]);
  useAppearance(previewAppearance);
  const main = useRef<MainHandle>(null);
  const probesChecked = useWorkspace(s => s.probesChecked);
  const wasOnboarding = useRef(onboarding);
  useEffect(() => {
    if (onboarding) wasOnboarding.current = true;
    else if (wasOnboarding.current && probesChecked) {
      main.current?.focusComposer();
      wasOnboarding.current = false;
    }
  }, [onboarding, probesChecked]);
  const screen = useWorkspace(s => SCREENS.find(screen => screen.id === s.screen));
  const sessionId = useWorkspace(s => s.selectedSessionId);
  // Opening another conversation shows it, even when the last one was behind its panel.
  useEffect(() => { useUi.setState({ panelExpanded: false }); }, [sessionId, teamId, screen]);
  useEffect(bindNavHistory, []);
  const body = useRef<HTMLDivElement>(null);
  const [overlayPanel, setOverlayPanel] = useState(false);
  useLayoutEffect(() => {
    const element = body.current;
    if (!element) return;
    const dockWidth = CONVERSATION_MIN + PANEL_MIN;
    setOverlayPanel(element.clientWidth < dockWidth);
    const observer = new ResizeObserver(([entry]) => setOverlayPanel(entry!.contentRect.width < dockWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, [onboarding]);
  const title = useWorkspace((s) => (s.selectedSessionId ? (s.sessions[s.selectedSessionId]?.title ?? "Session") : "New chat"));


  // (Re)bind stores whenever a new client is created (e.g. after the server restarted).
  useEffect(() => {
    if (!client) return;
    const unbindWorkspace = bindWorkspace();
    const unbindSessionView = bindSessionView();
    return () => { unbindWorkspace(); unbindSessionView(); };
  }, [client]);

  useEffect(() => {
    if (!client || !settings?.integrations?.syncConversations) return;
    const sync = () => {
      if (client.state === "open") void client.request("nativeSessions.sync").catch(() => {});
    };
    sync();
    window.addEventListener("focus", sync);
    return () => { window.removeEventListener("focus", sync); };
  }, [client, settings?.integrations?.syncConversations]);

  useEffect(() => {
    if (client && enabled) return bindTeams(client);
    if (settings && !enabled) {
      if (useWorkspace.getState().selectedTeamId) useWorkspace.getState().select(null);
      setTeamSheet(null);
    }
  }, [client, enabled, !!settings, setTeamSheet]);

  const ui = useUi.getState();
  useWindowShortcuts(onboarding || teamSheet ? {} : {
    nextPane: () => focusPane(1),
    previousPane: () => focusPane(-1),
    sidebar: ui.toggleSidebar,
    search: () => ui.setBrowser({}),
    newSession: () => useWorkspace.getState().newSession(),
    settings: () => ui.setSettingsOpen(true),
    terminal: !teamId && !screen && (() => ui.togglePanel("terminal")),
    changes: !teamId && !screen && (() => ui.togglePanel("changes")),
  }, true); // Handle app chords before xterm consumes them.

  if (settings && onboarding) {
    return <OnboardingSheet settings={settings} onPreviewAppearance={setPreviewAppearance} onFinish={() => setReplaySetup(false)} />;
  }

  return (
    <>
      <div className="app" style={panelWidth ? { "--panel-width": panelWidth + "px" } as CSSProperties : undefined} data-sidebar={sidebarOpen}>
        {/* The sidebar runs the full window height, header included, so its edge is one line. */}
        {sidebarOpen && <Sidebar onNewSession={useWorkspace.getState().newSession} />}
        <div className="app-body" ref={body} data-overlay-panel={overlayPanel} data-expanded={panelExpanded && !overlayPanel}>
          {screen ? <screen.Body key={screen.id} /> : teamId ? <TeamView key={teamId} id={teamId} /> : <>
            <div className="main-column">
              <TitleBar title={title} />
              <Main ref={main} />
            </div>
            {panelOpen && <ChatPanels />}
          </>}
        </div>
      </div>
      <SessionMenu />
      {creating && <NewTeamSheet key={teamSheet.suggestion?.id ?? teamSheet.sessionId ?? project.id} project={project} source={source}
        suggestion={teamSheet.suggestion} onClose={() => setTeamSheet(null)} />}
      {browser && <ConversationBrowser key={browser.projectId ?? ""} projectId={browser.projectId} onClose={() => setBrowser(null)} />}
      {kept && <Sheet title={kept.path ? "Worktree folder kept" : "Archive cleanup warning"} onClose={() => useUi.setState({ keptWorktree: null })}>
        <p className="sheet-text">{kept.deleted
          ? "The conversation was deleted. Its folder is now outside Terret’s management. Its branch and Git checkpoints were kept."
          : kept.path ? "The session was archived and its worktree was kept." : "The session was archived."}</p>
        {kept.warning && <p className="sheet-text" role="alert">{displayPath(kept.warning)}</p>}
        {kept.path && <p className="sheet-text selectable"><PrivatePath path={kept.path} /></p>}
      </Sheet>}
      {settings && settingsOpen && <SettingsSheet settings={settings} onSetup={() => setReplaySetup(true)} onPreviewAppearance={setPreviewAppearance} />}
    </>
  );
}
