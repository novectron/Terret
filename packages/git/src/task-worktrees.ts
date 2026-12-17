import { dirname, join } from "node:path";
import { changedPaths, git, repoInfo, withScratchIndex, type RepoInfo } from "./git.ts";
import { relativeGitPath } from "./scoped.ts";

/** Cone mode includes files in each ancestor directory as well as whole selected subtrees. */
export async function planSparseCheckout(root: string, project: string, folder: string, base: string, paths: readonly string[]) {
  const listing = await git(root, ["ls-tree", "-rlz", base]);
  const entries = listing.split("\0").filter(Boolean).map(line => {
    const tab = line.indexOf("\t");
    return { path: line.slice(tab + 1), size: Number(line.slice(0, tab).trim().split(/\s+/).at(-1)) || 0 };
  });
  const key = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
  const files = new Map(entries.map(e => [key(e.path), e.path]));
  const dirs = new Set<string>();
  for (const p of paths) {
    const path = relativeGitPath(root, project, p);
    if (path === ".") return measure(null);
    const file = files.get(key(path));
    const dir = file ? dirname(file).replaceAll("\\", "/") : path;
    if (dir !== ".") dirs.add(dir);
  }
  return measure(paths.length ? [...dirs] : null);

  function measure(cones: string[] | null) {
    const selected = new Set(cones?.map(key)), ancestors = new Set(["."]);
    for (let dir of selected) {
      while (dir.includes("/")) {
        dir = dir.slice(0, dir.lastIndexOf("/"));
        ancestors.add(dir);
      }
    }
    let trackedBytes = 0, longestPath = join(folder, ".git");
    for (const e of entries) {
      let parent = key(dirname(e.path).replaceAll("\\", "/"));
      if (cones && !ancestors.has(parent)) {
        while (parent.includes("/") && !selected.has(parent)) parent = parent.slice(0, parent.lastIndexOf("/"));
        if (!selected.has(parent)) continue;
      }
      trackedBytes += e.size;
      const path = join(folder, e.path);
      if (path.length > longestPath.length) longestPath = path;
    }
    return { cones, trackedBytes, longestPath, pathLength: longestPath.length };
  }
}

export async function checkoutCones(folder: string, cones: string[] | null) {
  if (cones) await git(folder, ["sparse-checkout", "set", "--cone", "--stdin"], {
    input: cones.map(path => JSON.stringify(path) + "\n").join(""),
  });
  else if ((await git(folder, ["config", "--bool", "core.sparseCheckout"], { allowExitCode: 1 })).trim() === "true") {
    await git(folder, ["sparse-checkout", "disable"]);
  }
  await git(folder, ["checkout"]);
}

/** Windows can leave locked files behind after Git unlinks a worktree. Overlay them on its last checkpoint. */
export function checkpointRemainder(project: string, folder: string, ref: string) {
  return withScratchIndex(project, async ({ gitDir }, scratch) => {
    const env = { ...scratch, GIT_DIR: gitDir, GIT_WORK_TREE: folder };
    const previous = (await git(project, ["rev-parse", "--verify", ref + "^{commit}"])).trim();
    await git(folder, ["read-tree", previous], { env });
    await git(folder, ["-c", "core.sparseCheckout=false", "add", "--ignore-removal", "--", "."], { env });
    const tree = (await git(folder, ["write-tree"], { env })).trim();
    if (tree === (await git(project, ["rev-parse", previous + "^{tree}"])).trim()) return previous;
    const commit = (await git(folder, ["commit-tree", tree, "-p", previous, "-m", "Terret removal checkpoint"], { env })).trim();
    await git(project, ["update-ref", ref, commit, previous]);
    return commit;
  });
}

export class MergeRefusal extends Error {
  readonly files: string[];
  constructor(files: string[], reason: string) { super(files.length ? reason + ": " + files.join(", ") : reason); this.files = files; }
}
const names = (out: string) => out.split("\0").filter(Boolean);

/** The confirmation and the commit use the same Git preflight, including changes inherited from a prerequisite. */
async function mergePlan({ root, head, branch }: RepoInfo, revision: string) {
  if (!head) throw new Error("A squash merge needs a project commit.");
  const common = (await git(root, ["merge-base", head, revision])).trim();
  const affected = await changedPaths(root, common, revision);
  const [staged, unstaged, untracked] = await Promise.all([
    git(root, ["diff", "--cached", "--name-only", "--no-renames", "-z"]),
    git(root, ["diff", "--name-only", "--no-renames", "-z"]),
    git(root, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);
  const key = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
  const targets = affected.map(key);
  const dirty = names(staged + unstaged + untracked).filter(path => {
    const name = key(path);
    return targets.some(f => f === name || f.startsWith(name + "/") || name.startsWith(f + "/"));
  });
  if (dirty.length) throw new MergeRefusal([...new Set(dirty)], "Uncommitted changes in the project checkout");
  const [tree, ...conflicts] = names(await git(root, ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", head, revision],
    { allowExitCode: 1, keepStdout: true }));
  if (!tree || conflicts.length) throw new MergeRefusal(conflicts, "Merge conflicts");
  const changed = await changedPaths(root, head, tree);
  return { tree, changed, target: { head, branch } };
}

export async function previewMerge(cwd: string, revision: string) {
  const info = await repoInfo(cwd);
  if (!info) throw new Error("The project checkout is unavailable.");
  const { target, changed } = await mergePlan(info, revision);
  return { target, fileCount: changed.length };
}

/** An alternate index keeps unrelated staged work out of the squash commit. */
export async function mergeAccepted(cwd: string, revision: string, target: { head: string; branch: string | null }) {
  await withScratchIndex(cwd, async (info, env) => {
    if (target.head !== info.head || target.branch !== info.branch) {
      throw new MergeRefusal([], "The project checkout changed. Review the merge again.");
    }
    const { tree, changed, target: { head } } = await mergePlan(info, revision);
    const { root } = info;
    if (!changed.length) return;
    await git(root, ["read-tree", head], { env });
    await git(root, ["update-index", "-q", "--refresh"], { env, allowExitCode: 1 });
    await git(root, ["merge", "--squash", "--no-overwrite-ignore", revision], { env });
    const pathspec = ["--pathspec-from-file=-", "--pathspec-file-nul"];
    const options = { env: { GIT_LITERAL_PATHSPECS: "1" }, input: changed.join("\0") + "\0" };
    // Publish only these index entries. Git's path-limited commit advances HEAD and the real index together.
    await git(root, ["restore", "--staged", "--source=" + tree, ...pathspec], options);
    try {
      await git(root, ["-c", "user.name=Terret", "-c", "user.email=terret@localhost", "commit", "--only",
        "-m", "Merge accepted Terret revision " + revision, ...pathspec], options);
    } catch (err) {
      // A rejecting commit hook can edit files itself. Roll back our staged entries and only our untouched output.
      const modified = new Set(names(await git(root, ["diff", "--name-only", "--no-renames", "-z"])));
      const unchanged = changed.filter(path => !modified.has(path));
      if (unchanged.length) await git(root, ["restore", "--staged", "--worktree", "--source=" + head, ...pathspec],
        { ...options, input: unchanged.join("\0") + "\0" });
      const remaining = changed.filter(path => modified.has(path));
      if (remaining.length) await git(root, ["restore", "--staged", "--source=" + head, ...pathspec],
        { ...options, input: remaining.join("\0") + "\0" });
      throw err;
    }
  });
}
