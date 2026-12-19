import { errorText } from "../../shared/error-text.ts";
import { useShallow } from "zustand/react/shallow";
import { Reveal } from "../ui/Reveal.tsx";
import { binding } from "@terret/protocol";
import { useShortcutOverrides } from "../state/shortcuts.ts";
import type { SyncedConversation } from "@terret/protocol";
import { ArrowLeft, ArrowRight, ChevronRight, FolderPlus, MessageSquarePlus, PanelLeft, Plus, Search, Settings as SettingsIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { navigateHistory, useCanNavigate } from "../state/nav-history.ts";
import { useUi } from "../state/ui.ts";
import { IconButton, Sheet } from "../ui/primitives.tsx";
import { useWorkspace } from "../state/workspace.ts";
import { useTeams } from "../state/teams.ts";
import { SidebarFolderGroup } from "./SidebarFolder.tsx";
import { groupSidebarHistory, type HistoryEntry } from "./sidebar-history.ts";
import { useSidebarHistory } from "./use-sidebar-history.ts";
import { SessionRow } from "./SessionRow.tsx";
import { SCREENS } from "./screens.ts";
import { updateCount, updateLabel } from "../../shared/updates.ts";
import { useUpdateState } from "./UpdateSettings.tsx";

/** Projects → sessions, newest first, with live status. */
export function Sidebar({ onNewSession }: { onNewSession: (projectId?: string | null) => void }) {
  const overrides = useShortcutOverrides();
  const count = updateCount(useUpdateState(), useConnection(s => s.settings?.updates.app ?? "notify"), useConnection(s => s.updates));
  const setSettingsOpen = useUi((s) => s.setSettingsOpen);
  const toggleSidebar = useUi((s) => s.toggleSidebar);
  const { projects, sessions, selectedSessionId, selectedTeamId, screen, chooseFolder } = useWorkspace(useShallow(s => ({ projects: s.projects, sessions: s.sessions, selectedSessionId: s.selectedSessionId, selectedTeamId: s.selectedTeamId, screen: s.screen, chooseFolder: s.chooseFolder })));
  const teams = useTeams(s => s.teams);
  const archivedTeams = useUi(s => s.archivedTeams);
  const enabled = useConnection(s => s.settings?.integrations.enabled);
  const agentTeams = useConnection(s => s.settings?.integrations.agentTeams);
  const { facts, catalog, error: historyError } = useSidebarHistory();
  const [moreOpen, setMoreOpen] = useState(false);
  const setBrowser = useUi(s => s.setBrowser);
  const canGoBack = useCanNavigate("past"), canGoForward = useCanNavigate("future");
  const [error, setError] = useState("");
  const [opening, setOpening] = useState<{ native: SyncedConversation } | null>(null);

  const { chats, pinned, recent, more } = useMemo(() => groupSidebarHistory(projects, facts, sessions, catalog,
    enabled ? Object.values(teams).map(t => t.detail) : [], archivedTeams), [projects, facts, sessions, catalog, teams, enabled, archivedTeams]);
  async function open(native: SyncedConversation, menuIntent?: AbortSignal) {
    const attempt = { native };
    const finish = () => setOpening(current => current === attempt ? null : current);
    setOpening(attempt);
    menuIntent?.addEventListener("abort", finish, { once: true });
    try { return await useWorkspace.getState().openSynced(native, menuIntent); }
    catch (err) { setError(errorText(err)); }
    finally { menuIntent?.removeEventListener("abort", finish); finish(); }
  }
  function renderEntry({ session, native }: HistoryEntry) {
    const entry = session ?? native;
    const busy = !session && !!native && opening?.native.harness === native.harness && opening.native.nativeId === native.nativeId;
    return <SessionRow key={native ? JSON.stringify([native.harness, native.nativeId]) : session!.id} session={session}
      native={native} title={entry.title} harness={entry.harness} selected={session?.id === selectedSessionId} busy={busy}
      openNative={!session && native ? intent => open(native, intent) : undefined} />;
  }
  const screenRows = (place: (typeof SCREENS)[number]["place"]) => SCREENS.filter(s => s.place === place).map(({ id, title, icon: Icon }) =>
    <button key={id} type="button" className="list-row" aria-current={screen === id} onClick={() => useWorkspace.getState().openScreen(id)}>
      <Icon size={16} strokeWidth={1.75} className="icon" />
      <span className="label">{title}</span>
    </button>);
  const folderActions = { teamsEnabled: !!enabled && !!agentTeams, renderEntry, onImport: (projectId: string) => setBrowser({ projectId }),
    onNew: onNewSession };

  return (
    <nav className="sidebar" aria-label="Sessions">
      <div className="sidebar-header drag">
        <IconButton className="no-drag" icon={PanelLeft} label="Hide sidebar" shortcut={binding("sidebar", overrides)} onClick={toggleSidebar} />
        <div className="sidebar-history no-drag">
          <IconButton icon={ArrowLeft} label="Back" disabled={!canGoBack} onClick={() => navigateHistory("past")} />
          <IconButton icon={ArrowRight} label="Forward" disabled={!canGoForward} onClick={() => navigateHistory("future")} />
        </div>
      </div>
      <div className="sidebar-actions">
        <button
          type="button"
          className="list-row"
          aria-current={selectedSessionId === null && !(enabled && selectedTeamId) && !screen}
          onClick={() => onNewSession()}
        >
          <MessageSquarePlus size={16} strokeWidth={1.75} className="icon" />
          <span className="label">New chat</span>
          <span className="accessory">{binding("newSession", overrides)}</span>
        </button>
        <button type="button" className="list-row" onClick={() => setBrowser({})}>
          <Search size={16} strokeWidth={1.75} className="icon" />
          <span className="label">Search</span>
          <span className="accessory">{binding("search", overrides)}</span>
        </button>
        {screenRows("top")}
      </div>

      <div className="sidebar-scroll">
        <div className="section-header">
          <span>Projects</span>
          <IconButton label="Add a folder…" title="Add a folder"
            onClick={() => void chooseFolder(true).catch(err => setError(errorText(err)))}>
            <FolderPlus size={14} strokeWidth={1.75} />
          </IconButton>
        </div>
        {!pinned.length && !recent.length && <button type="button" className="sidebar-empty-action"
          onClick={() => void chooseFolder().catch(err => setError(errorText(err)))}>Choose folder…</button>}
        {[...pinned, ...recent].map(group => <SidebarFolderGroup key={group.path} group={group}
          expandRecent={recent.includes(group)} {...folderActions} />)}
        {more.length > 0 && <>
          <button type="button" className="list-row" aria-expanded={moreOpen} onClick={() => setMoreOpen(!moreOpen)}>
            <ChevronRight size={12} className={`chevron ${moreOpen ? "is-open" : ""}`} />
            <span className="label">More folders ({more.length})</span>
          </button>
          <Reveal open={moreOpen}>{() => more.map(group => <SidebarFolderGroup key={group.path} group={group} {...folderActions} />)}</Reveal>
        </>}
        <div className="section-header">
          <span>Chats</span>
          <IconButton label="New chat without a folder" title="New chat without a folder"
            onClick={() => onNewSession(null)}><Plus size={14} strokeWidth={1.75} /></IconButton>
        </div>
        {chats.map(s =>
          <SessionRow key={s.id} session={s} selected={s.id === selectedSessionId} title={s.title} harness={s.harness} />)}
        {historyError && <p role="alert" className="sheet-error">{historyError}</p>}
      </div>

      <div className="sidebar-footer">
        {screenRows("footer")}
        <button type="button" className="list-row" onClick={() => setSettingsOpen(true, count > 0 ? "Updates" : undefined)}>
          <SettingsIcon size={16} strokeWidth={1.75} className="icon" />
          <span className="label">Settings</span>
          {count > 0 && <small aria-label={updateLabel(count)} title={updateLabel(count)}>{count} {count === 1 ? "update" : "updates"}</small>}
        </button>
      </div>
      {error && <Sheet title="Couldn’t open" onClose={() => setError("")}><p role="alert" className="sheet-error">{error}</p></Sheet>}
    </nav>
  );
}
