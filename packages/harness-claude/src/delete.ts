import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { deleteSession } from "@anthropic-ai/claude-agent-sdk";
import { claudeProjectsDir } from "./native-info.ts";

async function statIfPresent(path: string) {
  try { return await lstat(path); }
  catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return;
    throw err;
  }
}

/** A worktree or relocated project can file the transcript under a different directory name. */
async function remainder(id: string, removeEmpty: boolean): Promise<string | undefined> {
  const root = claudeProjectsDir();
  const projects = await readdir(root, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  let remainingFolder: string | undefined;
  for (const project of projects) {
    if (!project.isDirectory() && !project.isSymbolicLink()) continue;
    const folder = join(root, project.name, id);
    const transcript = folder + ".jsonl";
    const file = await statIfPresent(transcript);
    if (file) {
      // The SDK skips zero-byte placeholders when looking for a session to delete.
      if (!removeEmpty || !file.isFile() || file.size) return `The transcript still exists at ${transcript}.`;
      await rm(transcript, { force: true });
    }
    if (await statIfPresent(folder)) remainingFolder = folder;
  }
  if (remainingFolder) return `The transcript is gone, but its session folder remains at ${remainingFolder}.`;
}

export async function deleteClaudeSession(id: string, cwd: string, remove: typeof deleteSession) {
  if (!/^[\w-]+$/.test(id)) throw new Error("Invalid Claude session id");
  let failure: Error | undefined;
  try { await remove(id, { dir: cwd }); }
  catch (err) { failure = err instanceof Error ? err : new Error(String(err)); }

  // The SDK removes the transcript and subagent folder separately. A Windows lock can leave either behind.
  const missing = failure?.message === `Session ${id} not found in project directory for ${cwd}`
    || failure?.message === `Session ${id} not found in any project directory` || failure?.message === `Session ${id} not found`;
  const remaining = await remainder(id, missing).catch(err => {
    if (failure && !missing) throw failure;
    throw new Error(`Could not verify the Claude Code deletion. ${err instanceof Error ? err.message : String(err)}`);
  });
  if (remaining) throw new Error(failure ? `${remaining} ${failure.message}` : remaining);
  if (failure && !missing) throw failure;
}
