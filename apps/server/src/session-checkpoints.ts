import { activeTeam, turnCwd } from "./session-membership.ts";
import type { Router } from "./router.ts";
import { committedDiff, commitFiles, diffBases as gitDiffBases } from "@terret/git";
import { ErrorCode, RpcError, type DiffResult, type ParamsOf } from "@terret/protocol";
import { checkpointPaths as savedCheckpointPaths, restoreFromCheckpoint as restoreCheckpoint } from "./restore-checkpoint.ts";
import type { SessionCore } from "./session-core.ts";
import { fileFolder } from "./session-transcript.ts";
import { withHistoryAction } from "./session-lifecycle.ts";

type CheckpointHost = Pick<SessionCore, "entry" | "checkpoints" | "fabric" | "repos" | "lifecycle" | "requireNativeHistory" |
  "teamsEnabled" | "view" | "isBusy" | "refreshPresence" | "onActivity">;

export async function turnDiff(core: CheckpointHost, sessionId: string, turnId: string, planningOnly = false): Promise<DiffResult> {
  const entry = core.entry(sessionId);
  return core.checkpoints.turnDiff(sessionId, turnCwd(core, entry, turnId), turnId, !!activeTeam(core, entry), planningOnly);
}

export function checkpointPaths(core: CheckpointHost, sessionId: string, turnId: string) {
  return savedCheckpointPaths(core.repos, turnCwd(core, core.entry(sessionId), turnId), sessionId, turnId);
}

export async function restoreFromCheckpoint(core: CheckpointHost, { sessionId, turnId, paths }: { sessionId: string; turnId: string; paths?: string[] }) {
  const entry = core.entry(sessionId);
  core.requireNativeHistory(sessionId);
  core.lifecycle.requireIdle(entry, "restoring files");
  return withHistoryAction(core, entry, "rewind", async () => {
    await core.checkpoints.settled(sessionId);
    const cwd = turnCwd(core, entry, turnId);
    const restored = await core.checkpoints.inRepo(cwd, () => {
      core.lifecycle.requireIdle(entry, "restoring files");
      return restoreCheckpoint(core.repos, cwd, sessionId, turnId, paths);
    }, true);
    if (!restored) throw new RpcError(ErrorCode.Conflict, "This turn's Git checkout is unavailable.");
    return restored;
  });
}

export async function commitReviewedFiles(core: CheckpointHost, sessionId: string, paths: string[], message: string, base: ParamsOf<"diff.commitFiles">["base"]) {
  const entry = core.entry(sessionId);
  const requireIdle = () => {
    core.lifecycle.requireIdle(entry, "committing");
    if (core.isBusy(entry, "dispatching")) throw new RpcError(ErrorCode.Conflict, "Wait for the current turn before committing.");
  };
  requireIdle();
  const cwd = fileFolder(core, sessionId);
  return withHistoryAction(core, entry, "commit", async () => {
    const result = await core.checkpoints.inRepo(cwd, () => {
      requireIdle();
      return commitFiles(cwd, paths, message, base);
    }, true);
    if (!result) throw new Error("Committing needs a Git working tree.");
    return result;
  });
}

export function diffBases(core: CheckpointHost, sessionId: string) {
  const cwd = fileFolder(core, sessionId);
  return core.checkpoints.inRepo(cwd, () => gitDiffBases(cwd));
}

export function workingTreeDiff(core: CheckpointHost, sessionId: string, target: ParamsOf<"diff.workingTree">["target"]) {
  return core.checkpoints.workingTreeDiff(fileFolder(core, sessionId), target);
}

export function registerCheckpointRoutes(router: Router, sm: CheckpointHost) {
  const ok = { ok: true as const };
  router
    .handle("session.checkpointPaths", ({ sessionId, turnId }) => checkpointPaths(sm, sessionId, turnId))
    .handle("session.restoreFromCheckpoint", async params => ({ ...ok, filesChanged: await restoreFromCheckpoint(sm, params) }))
    .handle("diff.commitFiles", ({ sessionId, paths, message, base }) => commitReviewedFiles(sm, sessionId, paths, message, base))
    .handle("diff.commit", ({ sessionId, commit }) => committedDiff(fileFolder(sm, sessionId), commit))
    .handle("diff.turn", ({ sessionId, turnId, planningOnly }) => turnDiff(sm, sessionId, turnId, planningOnly))
    .handle("diff.bases", ({ sessionId }) => diffBases(sm, sessionId))
    .handle("diff.workingTree", ({ sessionId, target }) => workingTreeDiff(sm, sessionId, target));
}
