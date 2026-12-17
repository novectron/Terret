import { insideFolder } from "@terret/platform";
import { dirname, join, resolve } from "node:path";
import { diffFileChanges, firstParent, listCachedPaths } from "@terret/git";
import { fileKey } from "./attribution.ts";

/** Checkpoints include scratch files. Only the real index and the starting HEAD establish tracked paths. */
export async function planningFiles(cwd: string, before: string, after: string, dataDir: string): Promise<string[]> {
  const [changes, head] = await Promise.all([
    diffFileChanges(cwd, before, after, { relative: true, renames: false }),
    firstParent(cwd, before),
  ]);
  if (!changes.length) return [];
  // Include paths removed with git rm during the turn. An unborn repository has only its real index.
  const tracked = new Set((await listCachedPaths(cwd, head)).map(path => fileKey(cwd, path)));
  const folders = new Set([...tracked].map(path => dirname(path)));
  const worktree = insideFolder(join(dataDir, "worktrees"), cwd);
  const files: string[] = [];
  for (const { path, kind } of changes) {
    const key = fileKey(cwd, path);
    // Thread storage belongs to Terret. Its managed worktrees still contain ordinary project files.
    if (!worktree && insideFolder(dataDir, resolve(cwd, path))) continue;
    if (tracked.has(key) || (kind === "add" && folders.has(dirname(key)))) files.push(path);
  }
  return files;
}
