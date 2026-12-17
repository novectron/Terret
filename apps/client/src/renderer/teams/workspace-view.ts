import { RpcError, type ResultOf, type TeamTask } from "@terret/protocol";

export type Workspace = TeamTask["workspace"];
export type Estimate = ResultOf<"team.estimateWorktree">;
export type MergePreview = ResultOf<"team.previewMerge">;

export const workspaceLabels = { shared: "Shared folder", worktree: "Separate folder per task" };
/** The same choice said about one task. */
export const taskWorkspaceLabels = { shared: "Works in the shared project folder", worktree: "Works in its own folder" };
export const workspaceHelp = {
  shared: "Agents edit your project directly.",
  worktree: "Each task gets its own partial copy. Merge when accepted.",
};

export function canChooseWorkspace(task: TeamTask) {
  return !task.parent && task.state === "open" && !task.worktree &&
    !task.workspaceLocked;
}

export function needsFolderEstimate(task: TeamTask) {
  const state = task.worktree?.state;
  return task.state !== "complete" && task.state !== "dismissed" && task.workspace === "worktree" &&
    state !== "ready" && state !== "removing";
}

export function folderState(task: TeamTask) {
  const state = task.worktree?.state;
  if (state !== "ready") return state;
  if (!task.acceptedRevision) return "active";
  return task.mergedRevision === task.acceptedRevision ? "merged" : "accepted";
}

export function mergeableRevision(task: TeamTask) {
  return !task.parent && task.state === "complete" && folderState(task) === "accepted" ? task.acceptedRevision : null;
}

export const folderLabels = {
  active: "Active", accepted: "Ready to merge", merged: "Merged",
  creating: "Creating folder…", removing: "Removing", removed: "Folder removed",
};

export function shortFolder(path: string) {
  return path.split(/[/\\]/).filter(Boolean).slice(-2).join(path.includes("\\") ? "\\" : "/");
}

/** A later merge of the prerequisite doesn't change where this folder started. */
export function folderBase(task: TeamTask, tasks: TeamTask[]) {
  const { worktree } = task;
  if (!worktree?.baseTaskId) return "From HEAD";
  const source = tasks.find(t => t.id === worktree.baseTaskId);
  return source ? "From " + (tasks.find(t => t.id === source.workspaceTaskId) ?? source).title + "'s accepted work"
    : "From " + worktree.base.slice(0, 8);
}

function bytes(count: number) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let size = count, unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit++; }
  return Number(size.toFixed(1)) + " " + units[unit];
}

/** Disk use in words for the inspector: small copies don't need a byte count. */
export function estimateDisk({ trackedBytes, diskNote }: Estimate) {
  if (trackedBytes === null) return "Size unknown, " + diskNote + ".";
  if (trackedBytes < 1024) return "Under 1 KB on disk, " + diskNote + ".";
  return "About " + bytes(trackedBytes) + " on disk, " + diskNote + ".";
}

export function estimateWarning(estimate: Estimate) {
  if (estimate.allowed) return null;
  if (estimate.pathLength !== null && estimate.pathLength >= 260) return {
    message: "This folder can't be created. The path needs " + (estimate.pathLength + 1) + " characters and the Windows limit is 260.",
    path: estimate.longestPath,
  };
  return { message: estimate.reason ?? "This folder can't be created.", path: null };
}

export function mergeConfirmation(title: string, { fileCount, target }: MergePreview) {
  const branch = target.branch ?? "detached HEAD";
  if (!fileCount) return branch + " already contains these changes. Marks " + title + " as merged.";
  return "Creates one commit on " + branch + " with " + title + "'s changes (" + fileCount + (fileCount === 1 ? " file)." : " files).");
}

export function mergeFailure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const data = error instanceof RpcError ? error.data : null;
  const files: string[] = data && typeof data === "object" && "files" in data && Array.isArray(data.files)
    ? data.files.filter((f): f is string => typeof f === "string") : [];
  const suffix = ": " + files.join(", ");
  return { message: files.length && message.endsWith(suffix) ? message.slice(0, -suffix.length) : message, files };
}
