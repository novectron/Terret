import "./title-bar.css";
import { useShallow } from "zustand/react/shallow";
import { CHATS_PROJECT_ID, resolveDefaults } from "@terret/protocol";
import { ChevronDown, PanelRight } from "lucide-react";
import { IconButton, Button } from "../ui/primitives.tsx";
import { useDisplayPath } from "../ui/path-display.ts";
import { useHarnessColors } from "../ui/harness-colors.ts";
import { HarnessLogo } from "../ui/HarnessLogo.tsx";
import { useUi } from "../state/ui.ts";
import { draftStore } from "../state/composer-drafts.ts";
import { useCatalog, useWorkspace } from "../state/workspace.ts";
import { useConnection } from "../state/connection.ts";
import { useTeams } from "../state/teams.ts";
import { PresenceDot } from "../teams/TeamBits.tsx";
import { shortFolder } from "../teams/workspace-view.ts";
import { ContextUsagePopover } from "../panels/ContextUsagePopover.tsx";
import { SessionMenuTrigger } from "./SessionMenu.tsx";
import { OutputStyleMenu } from "./OutputStyleMenu.tsx";
import { Popover } from "../ui/Popover.tsx";
import { ActiveWorkButton } from "./ActiveWorkButton.tsx";
import { SidebarToggle } from "./SidebarToggle.tsx";
import { outputStyleChoices, supportsAdapterOption } from "../state/composer-adapters.ts";

/**
 * Header of a chat: what it shows, then its actions. The whole strip is a drag region.
 * Electron draws the Windows caption buttons over the pane on the far right, which keeps clear of
 * them. The panel toggle lives here only while that pane is hidden.
 */
export function TitleBar({ title }: { title: string }) {
  const { panelOpen, togglePanel } = useUi(useShallow(s => ({ panelOpen: s.panelOpen, togglePanel: s.togglePanel })));
  const session = useWorkspace((s) => (s.selectedSessionId ? s.sessions[s.selectedSessionId] : undefined));
  const draftHarness = draftStore(s => s.launch.harness);
  const colors = useHarnessColors(session?.harness ?? draftHarness);
  const enabled = useConnection(s => s.settings?.integrations.enabled);
  const folder = useTeams(s => {
    if (enabled && session?.team) {
      for (const team of Object.values(s.teams)) {
        const member = team.detail.members.find(m => m.sessionId === session.id);
        if (member) return member.workFolder;
      }
    }
  });
  const project = useWorkspace(s => session && s.projects.find(p => p.id === session.projectId));
  const place = session && session.projectId !== CHATS_PROJECT_ID &&
    [project?.name, (session.worktree ?? session.sharedWorktree)?.branch].filter(Boolean).join(" · ");
  const reset = session?.rateLimitResetAt ? new Date(session.rateLimitResetAt) : null;
  const shownPath = useDisplayPath(true);
  return (
    <header className="titlebar drag" {...colors}>
      <SidebarToggle />
      <div className="titlebar-center">
        {session && <HarnessLogo harness={session.harness} size={18} />}
        <div className="titlebar-text">{session && !session.nativeGone ? <div className="session-heading"><SessionMenuTrigger key={session.id} session={session} />
          {enabled && session.team && session.presence && <PresenceDot presence={session.presence} label={!folder || session.presence !== "working"} />}
          {folder && <span className="session-folder no-drag" title={shownPath(folder)}>Working in {shortFolder(folder)}</span>}
          {session.rateLimitResetAt !== 0 && <span className="session-limit-time">Usage limit{reset &&
            <> · resets <time title={reset.toLocaleString()} dateTime={reset.toISOString()}>
              {reset.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time></>}</span>}
        </div> : draftHarness ? <DraftTitle title={title} /> : <div className="titlebar-title">{title}</div>}
          {place && <p title={shownPath(session.cwd)}>{place}</p>}</div>
      </div>
      <div className="titlebar-trailing no-drag">
        <ActiveWorkButton />
        {session && <ContextUsagePopover harness={session.harness} sessionId={session.id} />}
        {!panelOpen && <IconButton icon={PanelRight} label="Show panel" onClick={() => togglePanel()} />}
      </div>
    </header>
  );
}

function DraftTitle({ title }: { title: string }) {
  const draft = draftStore(s => s.launch);
  const project = useWorkspace(s => s.projects.find(project => project.id === draft.projectId));
  const defaults = useConnection(s => s.settings?.defaults);
  const catalog = useCatalog(draft.harness, project?.path ?? "")?.catalog ?? null;
  const choice = resolveDefaults(draft.harness, draft, project?.defaults, defaults, catalog, undefined, { supportsOption: supportsAdapterOption });
  const choices = outputStyleChoices(choice, catalog?.outputStyles, true);
  if (!choices) return <div className="titlebar-title">{title}</div>;
  return <Popover side="bottom" trigger={({ open, toggle }) =>
    <Button className="titlebar-title no-drag" aria-label={title + " actions"} aria-haspopup="menu"
      aria-expanded={open} onClick={toggle}>{title} <ChevronDown size={12} /></Button>}>
    {close => <OutputStyleMenu draft choices={choices}
      onSelect={id => { useWorkspace.getState().updateDraft(choices.patch(id)); close(); }} />}
  </Popover>;
}
