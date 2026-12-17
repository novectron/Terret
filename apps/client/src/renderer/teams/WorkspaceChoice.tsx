import { useEffect } from "react";
import { useWorkspace } from "../state/workspace.ts";
import { SegmentedControl } from "../ui/primitives.tsx";
import { workspaceHelp, workspaceLabels, type Workspace } from "./workspace-view.ts";

export function WorkspaceChoice({ projectId, value, change }: {
  projectId: string; value: Workspace; change(value: Workspace): void;
}) {
  const git = useWorkspace(s => s.git[projectId]);
  const loadGit = useWorkspace(s => s.loadGit);
  useEffect(() => { void loadGit(projectId); }, [projectId, loadGit]);
  const unavailable = git && (!git.isRepo || !git.hasCommits);
  return <fieldset className="workspace-choice">
    <legend>Where agents work</legend>
    <SegmentedControl label="Where agents work" value={value}
      options={[{ value: "shared", label: workspaceLabels.shared }, { value: "worktree", label: workspaceLabels.worktree, disabled: unavailable }]}
      onChange={v => { if (v !== value) change(v); }} />
    <p className="team-meta">{unavailable ? "Separate folders need a Git project with at least one commit." : workspaceHelp[value]}</p>
  </fieldset>;
}
