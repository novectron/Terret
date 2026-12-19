import { hasRunningTurn, type SessionSummary } from "@terret/protocol";
import { Bot, FileDiff, Files, Globe, History, Info, SquareTerminal, Target } from "lucide-react";
import { BrowserPanel } from "../panels/BrowserPanel.tsx";
import { useShallow } from "zustand/react/shallow";
import { ChangesPanel } from "../panels/ChangesPanel.tsx";
import { CheckpointsPanel } from "../panels/CheckpointsPanel.tsx";
import { DetailsPanel } from "../panels/DetailsPanel.tsx";
import { FileBrowser } from "../panels/FileBrowser.tsx";
import { GoalPanel } from "../panels/GoalPanel.tsx";
import { Subagents } from "../panels/Subagents.tsx";
import { TerminalPanel } from "../panels/TerminalPanel.tsx";
import { delegationIndex } from "../state/delegated-chats.ts";
import { useHeld, useSessionView, useViewLoading } from "../state/session-view.ts";
import { useUi } from "../state/ui.ts";
import { useWorkspace } from "../state/workspace.ts";
import { useSessionGoal } from "./use-session-goal.ts";
import { PanelPane, type Panel } from "./PanelPane.tsx";

/** What a chat's panels can use. `session` is missing while a new chat is a draft. */
type Chat = { session?: SessionSummary; hasGoal: boolean; hasSubagents: boolean };

/** Every panel a chat offers, in tab order. Details is always there, so a tab that goes away falls back to it. */
const PANELS: readonly Panel<Chat>[] = [
  { id: "details", title: "Details", icon: Info, ready: true, Body: ({ subject }) => <DetailsPanel key={subject.session?.id ?? "draft"} /> },
  { id: "changes", title: "Changes", icon: FileDiff, shortcut: "changes", Body: () => <ChangesPanel /> },
  { id: "checkpoints", title: "Checkpoints", icon: History, available: chat => !!chat.session, Body: ({ subject }) => subject.session && <CheckpointsPanel key={subject.session.id} session={subject.session} /> },
  { id: "files", title: "Files", icon: Files, Body: () => <FileBrowser /> },
  { id: "browser", title: "Browser", icon: Globe, fill: true, available: chat => !!chat.session,
    Body: ({ subject }) => subject.session && <BrowserPanel key={subject.session.id} sessionId={subject.session.id} /> },
  { id: "terminal", title: "Terminal", icon: SquareTerminal, shortcut: "terminal", fill: true, ready: true, Body: () => <TerminalPanel /> },
  { id: "subagents", title: "Subagents", icon: Bot, available: chat => chat.hasSubagents, Body: ({ subject }) => <SubagentsPanel {...subject} /> },
  { id: "goal", title: "Goal", icon: Target, available: chat => chat.hasGoal, Body: ({ subject }) => <ChatGoal {...subject} /> },
];

export function ChatPanels() {
  const { panelTab, togglePanel, openPanel } = useUi(useShallow(s => ({ panelTab: s.panelTab, togglePanel: s.togglePanel, openPanel: s.openPanel })));
  const selectedId = useWorkspace(s => s.selectedSessionId);
  const session = useWorkspace(s => selectedId ? s.sessions[selectedId] : undefined);
  const draftLoading = useWorkspace(s => !s.selectedSessionId && (!s.probesChecked || !!s.loadError));
  const { goal } = useSessionGoal(selectedId);
  // The tab appears when the chat has subagents, delegated chats or a parent to return to.
  const children = useSessionView(s => s.sessionId === session?.id ? s.view?.children : undefined);
  const hasSubagents = useWorkspace(s => !!session && (!!session.delegatedBy ||
    !!delegationIndex(s.sessions).row(session.id).ids)) || !!children?.some(child => child.subagent);
  // While a switched-to chat loads, keep the tabs it had so the panel does not fall back to Details and back.
  const viewLoading = useViewLoading(selectedId ?? undefined);
  const loading = viewLoading || draftLoading;
  const subject = { session, hasGoal: useHeld(goal !== undefined, loading), hasSubagents: useHeld(hasSubagents, loading) };
  return <PanelPane panels={PANELS} subject={subject} selected={panelTab} loading={loading} onSelect={openPanel} onClose={() => togglePanel()} />;
}

function SubagentsPanel({ session }: Chat) {
  const children = useSessionView(s => s.sessionId === session?.id ? s.view?.children : undefined);
  return session && <div className="details"><Subagents key={session.id} session={session} childrenWork={children ?? []} /></div>;
}

function ChatGoal({ session }: Chat) {
  const { goal, adapter, harness, startGoal } = useSessionGoal(session?.id ?? null);
  const view = useSessionView(s => s.sessionId === session?.id ? s.view : undefined);
  if (goal === undefined) return null;
  return <GoalPanel key={(session?.id ?? "draft") + "/" + (view?.cliAttached ? "cli" : !goal ? "new" : adapter?.key(goal))}
    harness={harness} sessionId={session?.id} goal={goal} inCli={session && view?.cliAttached} working={!!session && !!view && hasRunningTurn(view)}
    continuing={!!view?.nativeFollowUp} startGoal={startGoal} />;
}
