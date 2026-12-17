export {
  GitError,
  addBranchWorktree,
  addDetachedWorktree,
  addWorktree,
  captureCheckpoint,
  changedPaths,
  createRefs,
  currentBranch,
  deleteRef,
  deleteRefs,
  diffCommits,
  diffFileChanges,
  diffFilePatch,
  diffPreview,
  diffUncommitted,
  isLiteralBranchName,
  listRefs,
  listWorktrees,
  packRefs,
  removeWorktree,
  repairWorktrees,
  repoInfo,
  repoLocation,
  resolveCommit,
  updateRef,
  withScratchIndex,
  worktreeChanges,
  type RepoInfo,
} from "./git.ts";
export { git } from "./git.ts";
export { captureScoped, checkedWorktreePath, composeAcceptance, firstParent, listCachedPaths, listProjectPaths, listTreePaths,
  relativeGitPath, resolveScope, restoreTreePaths, treeHash, workingChangedPaths } from "./scoped.ts";
export { canRenameHandoffFiles, handoffPreview, releaseHandoffLock, transferChanges } from "./handoff.ts";
export { commitCandidates, commitFiles, committedDiff } from "./commit-files.ts";
export { diffBases, diffWorkingTree, worktreeBranches } from "./working-diff.ts";
export { checkpointRemainder, checkoutCones, mergeAccepted, MergeRefusal, planSparseCheckout, previewMerge } from "./task-worktrees.ts";
export { CheckpointPathError, restoreCheckpointPaths } from "./restore-checkpoint.ts";
export { registeredWorktree } from "./git.ts";
export { pullRequestRepository } from "./github.ts";
export { remoteStatus, remoteFailure, syncBranch } from "./remote.ts";
export { createPullRequest, pullRequestInfo } from "./pull-request.ts";
