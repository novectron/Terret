import { IconButton } from "../ui/primitives.tsx";
import { useDisplayPath } from "../ui/path-display.ts";
import { Reveal } from "../ui/Reveal.tsx";
import type { Project } from "@terret/protocol";
import { Folder, FolderOpen, MessageSquarePlus, UsersRound } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useWorkspace } from "../state/workspace.ts";
import { useUi } from "../state/ui.ts";
import { SidebarTeam } from "../teams/SidebarTeam.tsx";
import { FolderMenu } from "./FolderMenu.tsx";
import type { FolderGroup, HistoryEntry, HistoryFolder } from "./sidebar-history.ts";

type Actions = {
  teamsEnabled: boolean;
  onImport(projectId: string): void;
  onNew(projectId: string): void;
  renderEntry(entry: HistoryEntry): ReactNode;
};

export function SidebarFolderGroup({ group, expandRecent, ...actions }: { group: FolderGroup; expandRecent?: boolean } & Actions) {
  const active = !!group.root?.entries.length || group.worktrees.some(tree => tree.entries.length);
  return <FolderRow path={group.path} folder={group.root} pinned={group.pinned} worktrees={group.worktrees}
    expandRecent={expandRecent && active} {...actions} />;
}

function FolderRow({ path, folder, pinned, worktrees, expandRecent, ...actions }: {
  path: string; folder?: HistoryFolder; pinned: boolean; worktrees?: HistoryFolder[]; expandRecent?: boolean;
} & Actions) {
  const shownPath = useDisplayPath();
  const [expanded, setExpanded] = useState<boolean>();
  const open = expanded ?? (pinned || !!expandRecent);
  const project = folder?.project;
  const Icon = open ? FolderOpen : Folder;
  const name = project?.name ?? path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
  return <div className="project-group">
    <div className="project-row" title={shownPath(path)}>
      <button type="button" className="project-toggle" aria-expanded={open} onClick={() => setExpanded(!open)}>
        <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
        <span className="label">{name}</span>
      </button>
      {project && <FolderActions project={project} teamsEnabled={actions.teamsEnabled} onNew={actions.onNew} />}
      <FolderMenu project={project ?? { name, path }} onImport={project && (() => actions.onImport(project.id))} />
    </div>
    <Reveal open={open}>{() => <>
      {folder && <>
        {folder.teams.map(team => <SidebarTeam key={team.id} team={team} />)}
        {folder.entries.slice().sort((a, b) => b.updatedAt - a.updatedAt).map(actions.renderEntry)}
        {!folder.entries.length && !folder.teams.length && !worktrees?.length && (folder.hasArchived
          ? <button type="button" className="list-row sidebar-archived" onClick={() => useWorkspace.getState().openScreen("archive")}>
            View archived chats
          </button>
          : <p className="sidebar-empty">No chats</p>)}
      </>}
      {!!worktrees?.length && <div className="sidebar-worktrees">{worktrees.map(tree =>
        <FolderRow key={tree.project.id} path={tree.project.path} folder={tree} pinned={tree.project.pinned}
          expandRecent={expandRecent && !!tree.entries.length} {...actions} />
      )}</div>}
    </>}</Reveal>
  </div>;
}

function FolderActions({ project, teamsEnabled, onNew }: { project: Project } & Pick<Actions, "teamsEnabled" | "onNew">) {
  return <>
    {teamsEnabled && <IconButton className="project-add" label={`New team in ${project.name}`}
      title="New team" onClick={() => useUi.getState().setTeamSheet({ projectId: project.id })}>
      <UsersRound size={14} strokeWidth={1.75} />
    </IconButton>}
    <IconButton className="project-add" label={`New chat in ${project.name}`}
      title="New chat" onClick={() => onNew(project.id)}><MessageSquarePlus size={14} strokeWidth={1.75} /></IconButton>
  </>;
}
