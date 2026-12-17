import type { CommitBase } from "@terret/protocol";
import { join } from "node:path";
import { lstatSync } from "node:fs";
import { changedPaths, diffPreview, emptyTree, git, repoInfo } from "./git.ts";
import { firstParent, relativeGitPath } from "./scoped.ts";

/** Porcelain paths are repository-relative even when the pathspec is a session subfolder. */
export async function commitCandidates(cwd: string, root: string) {
  const rows = await git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--", "."]);
  const entries = new Map<string, string>();
  for (const row of rows.split("\0")) {
    if (!row) continue;
    const path = join(root, row.slice(3));
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) entries.set(path, row.slice(0, 2));
  }
  return entries;
}

/** Let Git build its partial-commit index and run the user's normal hooks and identity. */
export async function commitFiles(cwd: string, selection: string[], message: string, base: CommitBase) {
  if (!message.trim() || !selection.length) throw new Error("Choose files and enter a commit message.");
  const info = await repoInfo(cwd);
  if (!info || info.branch !== base.branch || info.head !== base.head) throw new Error("Changes moved; refresh");
  const paths = [...new Set(selection.map(file => {
    relativeGitPath(cwd, cwd, file);
    return relativeGitPath(info.root, cwd, file);
  }))];
  const entries = await commitCandidates(cwd, info.root);
  for (const path of paths) {
    if (!entries.has(join(info.root, path))) {
      throw new Error("This file has changed since review. Refresh Changes: " + path);
    }
  }
  const specs = ["--pathspec-from-file=-", "--pathspec-file-nul"];
  const env = { GIT_LITERAL_PATHSPECS: "1" };
  const input = (files: string[]) => files.join("\0") + "\0";
  const added = paths.filter(path => entries.get(join(info.root, path)) === "??");
  let output: string;
  try {
    if (added.length) await git(info.root, ["add", "--intent-to-add", ...specs], { env, input: input(added) });
    output = await git(info.root, ["commit", "--only", "-m", message, ...specs], { env, input: input(paths), includeStderr: true });
  } catch (error) {
    if (added.length) {
      // Compare Git's two index views so even a removed working file retains its intent flag.
      const indexAdds = async (ita: string) => new Set((await git(info.root,
        ["diff", "--cached", ita, "--no-renames", "--diff-filter=A", "--name-only", "-z"])).split("\0"));
      const visible = await indexAdds("--ita-visible-in-index");
      const staged = await indexAdds("--ita-invisible-in-index");
      const remaining = added.filter(path => visible.has(path) && !staged.has(path));
      if (remaining.length) await git(info.root, ["rm", "--cached", ...specs], { env, input: input(remaining) });
    }
    throw error;
  }
  const commit = (await git(info.root, ["rev-parse", "HEAD"])).trim();
  const changed = await changedPaths(info.root, base.head ?? await emptyTree(info.root), commit);
  return { commit, output: output.trim(), paths: changed.map(p => join(info.root, p)) };
}

export async function committedDiff(cwd: string, commit: string) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw new Error("Invalid commit id.");
  const parent = await firstParent(cwd, commit);
  return diffPreview(cwd, parent ?? await emptyTree(cwd), commit);
}
