import { basename, join } from "node:path";
import { folderKey, insideFolder, relativePath } from "@terret/platform";
import { existsSync, realpathSync, statSync } from "node:fs";
import { GitError, addWorktree, isLiteralBranchName, removeWorktree, repoInfo, worktreeBranches } from "@terret/git";
import { ErrorCode, RpcError, type ParamsOf, type Project } from "@terret/protocol";

import type { Checkpointer } from "./checkpoints.ts";

export type WorktreeOptions = ParamsOf<"session.create">["worktree"];

export async function addSessionWorktree(cwd: string, path: string, branch: string, base?: string, commit?: string) {
  if (!branch) throw new RpcError(ErrorCode.InvalidParams, "Enter a name for the new branch.");
  if (!await isLiteralBranchName(cwd, branch)) {
    throw new RpcError(ErrorCode.InvalidParams, `“${branch}” is not a valid Git branch name.`);
  }
  const branches = await worktreeBranches(cwd);
  const ref = "refs/heads/" + branch;
  for (const existing of branches) {
    if (existing.ref === ref) throw new RpcError(ErrorCode.Conflict, `A branch named “${branch}” already exists.`);
    if (existing.ref.startsWith(ref + "/") || ref.startsWith(existing.ref + "/")) {
      throw new RpcError(ErrorCode.Conflict, `The name “${branch}” conflicts with the existing branch “${existing.ref.slice(11)}”.`);
    }
  }
  const picked = base === undefined ? undefined : branches.find(b => b.ref === base);
  if (base !== undefined && !picked) throw new RpcError(ErrorCode.InvalidParams, "The base branch no longer exists. Choose another base.");
  if (existsSync(path)) throw new RpcError(ErrorCode.Conflict, "The worktree folder already exists. Start a new session to choose a different folder.");
  try {
    await addWorktree(cwd, path, branch, commit ?? picked?.commit);
  } catch (err) {
    // Git also catches concurrent creations and case collisions on Windows.
    if (err instanceof GitError && /a branch named .* already exists|reference already exists/.test(err.stderr)) {
      throw new RpcError(ErrorCode.Conflict, `A branch named “${branch}” already exists.`);
    }
    throw err;
  }
}

export function newWorktreeLocation(directory: string, root: string, id: string) {
  const slug = id.slice(0, 8);
  return { path: join(directory, basename(root), slug), branch: "terret/" + slug };
}

export function requireWorktreeFolder(root: string, cwd: string) {
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory() ||
      !insideFolder(realpathSync.native(root), realpathSync.native(cwd))) {
    throw new RpcError(ErrorCode.Conflict, "The conversation folder is missing or linked outside the new worktree.");
  }
}

export async function createSessionWorktree(checkpoints: Checkpointer, directory: string, project: Project, id: string, options?: WorktreeOptions) {
  const info = await checkpoints.repo(project.path);
  if (!info) throw new RpcError(ErrorCode.InvalidParams, "Worktrees need a git repository");
  if (!info.head) throw new RpcError(ErrorCode.InvalidParams, "Worktrees need at least one commit");
  const location = newWorktreeLocation(directory, info.root, id);
  const branch = options?.branchName ?? location.branch;
  await addSessionWorktree(project.path, location.path, branch, options?.baseBranch);
  return { worktree: { path: location.path, branch }, cwd: join(location.path, relativePath(info.root, project.path)) };
}

export async function createDelegatedWorktree(worktreesDir: string, projectPath: string, id: string, sourceCwd: string,
  check: () => void, requireFolder: (path: string) => Promise<void>) {
  const source = await repoInfo(sourceCwd);
  const root = await repoInfo(projectPath);
  if (!source?.head || !root || folderKey(root.commonDir) !== folderKey(source.commonDir))
    throw new Error("A new worktree needs a commit in the parent's project.");
  check();
  const { path, branch } = newWorktreeLocation(worktreesDir, root.root, id);
  await addSessionWorktree(root.root, path, branch, undefined, source.head);
  const cleanup = () => removeWorktree(root.root, path, { deleteBranch: branch });
  let cwd = sourceCwd;
  try {
    cwd = join(path, relativePath(source.root, sourceCwd));
    await requireFolder(cwd);
    requireWorktreeFolder(path, cwd);
  } catch (err) {
    await cleanup();
    throw err;
  }
  return { cwd, worktree: { path, branch }, cleanup };
}
