import { useAction } from "../ui/use-action.ts";
import type { TeamDetail, TeamTask } from "@terret/protocol";
import { Check, ChevronDown, Copy, FolderOpen } from "lucide-react";
import { useEffect, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { useWorkspace } from "../state/workspace.ts";
import { Menu, Popover } from "../ui/Popover.tsx";
import { Button, IconButton } from "../ui/primitives.tsx";
import { canChooseWorkspace, estimateDisk, estimateWarning, folderBase, folderLabels, folderState, needsFolderEstimate, shortFolder,
  taskWorkspaceLabels, workspaceHelp, workspaceLabels, type Estimate } from "./workspace-view.ts";

/** Estimates depend on the scope and accepted bases. Chat or presence updates shouldn't re-read the Git tree. */
export function useFolderEstimate(team: TeamDetail, task: TeamTask) {
  const client = useConnection(s => s.client)!;
  const root = team.tasks.find(t => t.id === task.workspaceTaskId) ?? task;
  const needed = needsFolderEstimate(task);
  const bases = root.dependencies.map(id => {
    const dep = team.tasks.find(t => t.id === id);
    return [id, dep?.acceptedRevision, dep?.mergedRevision];
  });
  const key = needed ? JSON.stringify([team.id, root.id, root.expectedPaths, bases, root.worktree?.generation]) : null;
  const [result, setResult] = useState<{ key: string; value?: Estimate; error?: string }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!key) return;
    let current = true;
    void client.request("team.estimateWorktree", { teamId: team.id, taskId: root.id }).then(
      value => { if (current) setResult({ key, value }); },
      (err: Error) => { if (current) setResult({ key, error: err.message }); });
    return () => { current = false; };
  }, [client, key, team.id, root.id, attempt]);
  const current = result?.key === key ? result : undefined;
  return { needed, value: current?.value, error: current?.error, retry() { setResult(undefined); setAttempt(n => n + 1); } };
}

export function TaskFolder({ team, task, estimate }: { team: TeamDetail; task: TeamTask; estimate: ReturnType<typeof useFolderEstimate> }) {
  const client = useConnection(s => s.client)!;
  const git = useWorkspace(s => s.git[team.projectId]);
  const act = useAction();
  const state = folderState(task);
  const tree = task.worktree;
  const editable = canChooseWorkspace(task);
  const warning = estimate.value && estimateWarning(estimate.value);
  const parent = task.parent && team.tasks.find(t => t.id === task.workspaceTaskId);
  const workspace = task.workspace;
  const choice = task.workspaceOverride ?? "default";
  return <section className="inspector-section task-folder"><h3>Folder</h3>
    <div className="inspector-row">
      <span>{parent ? "Shares " + parent.title + "'s folder" : taskWorkspaceLabels[workspace]}
        {editable && choice === "default" && <span className="inspector-value"> · team default</span>}
        {!editable && !parent && !tree && <span className="inspector-value"> · fixed once work started</span>}</span>
      {editable && <Popover side="bottom" align="end" width={260} trigger={({ toggle }) =>
        <Button variant="gray" disabled={act.pending} onClick={toggle}>Change<ChevronDown size={12} /></Button>}>
        {close => <Menu items={[
          { id: "default" as const, label: "Team default", description: workspaceLabels[team.defaultWorkspace], selected: choice === "default" },
          { id: "shared" as const, label: workspaceLabels.shared, description: workspaceHelp.shared, selected: choice === "shared" },
          { id: "worktree" as const, label: workspaceLabels.worktree, description: workspaceHelp.worktree, selected: choice === "worktree",
            disabled: !!git && !git.hasCommits },
        ]} onSelect={value => {
          close();
          const override = value === "default" ? null : value;
          if (override !== task.workspaceOverride) void act.act(() =>
            client.request("team.setWorkspace", { teamId: team.id, taskId: task.id, workspace: override }));
        }} />}
      </Popover>}
    </div>
    {estimate.needed && <p className="inspector-note" aria-live="polite">
      {estimate.value ? estimateDisk(estimate.value) : estimate.error || "Estimating size…"}
      {(estimate.error || warning) && <Button className="team-link" onClick={estimate.retry}>Check again</Button>}</p>}
    {warning && <p className="folder-warning" role="status">{warning.message}{warning.path && <code className="selectable">{warning.path}</code>}</p>}
    {tree && state && <>
      {state !== "removed" && <FolderPath path={tree.folder} available={state !== "creating" && state !== "removing"} />}
      <p className="inspector-note"><span title={tree.base}>{folderBase(task, team.tasks)}</span>
        {(state === "creating" || state === "removed") && " · " + folderLabels[state]}</p>
      {state === "removing" && !act.error && !act.pending && <p className="folder-warning">Folder in use. Close programs using it, then try again.</p>}
      {!task.parent && (state === "merged" || state === "removing" || task.state === "dismissed" && state !== "removed") && <div className="inspector-row">
        <span className="inspector-value">{state === "merged" ? "Merged. The folder is no longer needed." : task.state === "dismissed" && state !== "removing" ? "Save any remaining changes before removing this folder." : ""}</span>
        <Button variant="gray" disabled={act.pending} onClick={() => void act.act(() =>
          client.request("team.removeWorktree", { teamId: team.id, taskId: task.id }))}>
          {act.pending ? "Removing…" : state === "removing" ? "Try again" : task.state === "dismissed" ? "Checkpoint and remove" : "Remove folder"}
        </Button></div>}
    </>}
    {act.error && <p className="sheet-error" role="alert">{act.error}</p>}
  </section>;
}

export function FolderPath({ path, available = true }: { path: string; available?: boolean }) {
  const act = useAction();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(timer);
  }, [copied]);
  return <><div className="folder-path">
    <code className="selectable" title={path}>{shortFolder(path)}</code>
    <IconButton icon={copied ? Check : Copy} size={14} label={copied ? "Path copied" : "Copy full path"} disabled={act.pending}
      onClick={() => void act.act(async () => { await navigator.clipboard.writeText(path); setCopied(true); })} />
    {available && <IconButton icon={FolderOpen} size={14} label="Open in File Explorer" disabled={act.pending}
      onClick={() => void act.act(() => window.terret.openWorkFolder(path))} />}
  </div>{act.error && <p className="sheet-error" role="alert">{act.error}</p>}</>;
}
