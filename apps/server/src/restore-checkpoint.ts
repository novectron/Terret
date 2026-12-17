import { relativePath } from "@terret/platform";
import { existsSync } from "node:fs";
import { changedPaths as diffPaths, CheckpointPathError, repoInfo, restoreCheckpointPaths } from "@terret/git";
import { ErrorCode, RpcError } from "@terret/protocol";
import type { CheckpointRow, Repos } from "@terret/store";

function checkpoint(repos: Repos, sessionId: string, turnId: string) {
  const row = repos.checkpoints.getCheckpoint(sessionId, turnId);
  if (!row) throw new RpcError(ErrorCode.NotFound, "No checkpoint for this turn");
  return row;
}

/** Use both rename endpoints and the full diff, even when the changes card was truncated. */
async function changedPaths(cwd: string, before: string, after: string | null): Promise<string[]> {
  if (!after) throw new RpcError(ErrorCode.Conflict, "The turn has no final checkpoint to list its changed files");
  return diffPaths(cwd, before, after, { relative: true });
}

export async function checkpointPaths(repos: Repos, cwd: string, sessionId: string, turnId: string): Promise<string[]> {
  const { before, after } = checkpoint(repos, sessionId, turnId);
  if (!existsSync(cwd)) {
    const session = repos.sessions.getSession(sessionId)!;
    const source = session.worktreeSource ?? repos.projects.getProject(session.projectId)!.path;
    cwd = (await repoInfo(source))?.root ?? cwd;
  }
  return changedPaths(cwd, before, after);
}

export async function restoreFromCheckpoint(repos: Repos, cwd: string, sessionId: string, turnId: string, paths?: string[]): Promise<string[]> {
  return restoreFiles(cwd, checkpoint(repos, sessionId, turnId), paths);
}

export async function rewindFromCheckpoints(repos: Repos, cwd: string, sessionId: string, turnId: string, timeline: string[]): Promise<string[]> {
  return restoreFiles(cwd, rewindCheckpointRange(repos, cwd, sessionId, turnId, timeline));
}

export function rewindCheckpointRange(repos: Repos, cwd: string, sessionId: string, turnId: string, timeline: string[]) {
  const history = repos.checkpoints.checkpointHistory(sessionId);
  const start = history.findIndex(row => row.turnId === turnId);
  const target = history[start];
  if (!target) throw new RpcError(ErrorCode.NotFound, "No checkpoint for this turn");
  const turns = history.slice(start);

  // A failed capture can leave a turn only in the transcript, and an interrupted turn can have only a checkpoint.
  let cut = timeline.indexOf(turnId);
  if (cut < 0) {
    const earlier = new Set(history.slice(0, start).map(row => row.turnId));
    cut = timeline.findLastIndex(id => earlier.has(id));
  }
  const recorded = new Set(turns.map(row => row.turnId));
  const missing = timeline.slice(cut + 1).find(id => !recorded.has(id));
  if (missing) throw new RpcError(ErrorCode.Conflict, `Cannot rewind files because turn ${missing} has no checkpoint.`);
  for (const row of turns) {
    if (!row.after) throw new RpcError(ErrorCode.Conflict, `Cannot rewind files because turn ${row.turnId} has no final checkpoint.`);
    if (relativePath(cwd, row.cwd) || row.checkoutBranch !== target.checkoutBranch) {
      throw new RpcError(ErrorCode.Conflict, `Cannot rewind files because turn ${row.turnId} belongs to a different checkout.`);
    }
  }
  return { ...target, after: turns.at(-1)!.after };
}

async function restoreFiles(cwd: string, { before, after, checkoutBranch }: Pick<CheckpointRow, "before" | "after" | "checkoutBranch">, paths?: string[]): Promise<string[]> {
  if (!existsSync(cwd)) throw new RpcError(ErrorCode.Conflict, "This turn's checkout has been removed.");
  const requested = paths ?? await changedPaths(cwd, before, after);
  if (!requested.length) return [];
  try {
    await restoreCheckpointPaths(cwd, before, after, checkoutBranch, requested);
  } catch (error) {
    const code = error instanceof CheckpointPathError ? ErrorCode.InvalidParams : ErrorCode.Conflict;
    throw new RpcError(code, error instanceof Error ? error.message : String(error));
  }
  return requested;
}
