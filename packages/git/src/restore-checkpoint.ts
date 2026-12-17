import { lstatSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { currentBranch, withScratchIndex } from "./git.ts";
import { checkedWorktreePath, listTreePaths, relativeGitPath, restoreTreePaths } from "./scoped.ts";

export class CheckpointPathError extends Error {}

function checkDirectory(root: string, path: string, selected: Set<string>): void {
  for (const entry of readdirSync(join(root, path), { withFileTypes: true })) {
    const child = path + "/" + entry.name;
    if (entry.isDirectory() && !entry.isSymbolicLink()) checkDirectory(root, child, selected);
    else if (!selected.has(child)) throw new Error(`Restoring would overwrite an unselected file: ${child}`);
  }
}

export async function restoreCheckpointPaths(cwd: string, before: string, after: string | null, checkoutBranch: string | null, requested: string[]) {
  await withScratchIndex(cwd, async ({ root }, env) => {
    if (checkoutBranch && await currentBranch(cwd) !== checkoutBranch) {
      throw new Error("This turn belongs to a previous task worktree generation.");
    }
    const selected = new Set(requested.map(path => {
      // A project can be a subdirectory of the repository.
      if (cwd !== root) checkedWorktreePath(cwd, relativeGitPath(cwd, cwd, path));
      return relativeGitPath(root, cwd, path);
    }));
    const [oldFiles, newFiles] = await Promise.all([listTreePaths(root, before), after ? listTreePaths(root, after) : []]);
    const known = new Set([...oldFiles, ...newFiles]);
    for (const file of selected) {
      const stat = checkedWorktreePath(root, file);
      if (!known.has(file)) throw new CheckpointPathError(`No checkpoint file at ${file}`);
      if (stat?.isSymbolicLink() && statSync(join(root, file), { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error(`Restoring would replace a linked directory: ${file}`);
      }
      if (stat?.isDirectory()) checkDirectory(root, file, selected);
      let parent = file;
      while (parent.includes("/")) {
        parent = parent.slice(0, parent.lastIndexOf("/"));
        const stat = lstatSync(join(root, parent), { throwIfNoEntry: false });
        if (stat && !stat.isDirectory() && !selected.has(parent)) throw new Error(`Restoring would replace an unselected file: ${parent}`);
      }
    }
    // A literal path naming a former file can also select a directory in the other tree.
    for (const file of known) {
      if (selected.has(file)) continue;
      let parent = file;
      while (parent.includes("/")) {
        parent = parent.slice(0, parent.lastIndexOf("/"));
        if (selected.has(parent)) throw new Error(`Restoring would include an unselected file: ${file}`);
      }
    }
    await restoreTreePaths(root, before, after, [...selected], env);
  });
}
