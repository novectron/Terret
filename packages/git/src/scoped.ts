import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { nativeExecutable, relativePath } from "@terret/platform";
import { changedPaths, diffFileChanges, git, GitError, resolveCommit, updateRef, withScratchIndex } from "./git.ts";

/** Git consumes slash-separated paths relative to the worktree root. */
export function relativeGitPath(root: string, cwd: string, input: string): string {
  if (!input || input.includes("\0")) throw new GitError(["path"], "invalid empty or NUL path");
  const path = relativePath(root, resolve(cwd, input));
  if (isAbsolute(path) || path === ".." || path.startsWith(".." + sep)) throw new GitError(["path"], `outside the project: ${input}`);
  const parts = path.split(sep);
  if (parts.some(p => p.toLowerCase() === ".git")) throw new GitError(["path"], `git metadata: ${input}`);
  return parts.join("/") || ".";
}

/** Git for Windows can traverse a junction supplied as a literal leaf path. */
export function checkedWorktreePath(root: string, path: string) {
  let parent = root;
  for (const part of path.split("/").slice(0, -1)) {
    parent = join(parent, part);
    if (lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) relativeGitPath(root, root, realpathSync(parent));
  }
  const absolute = join(root, path);
  const stat = lstatSync(absolute, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    const target = statSync(absolute, { throwIfNoEntry: false }) ? realpathSync(absolute) : resolve(dirname(absolute), readlinkSync(absolute));
    relativeGitPath(root, root, target);
  }
  return stat;
}

function indexPaths(files: string[]) {
  const exact = new Set<string>();
  const folded = new Map<string, string | null>();
  const directories = new Set<string>();
  for (let path of files) {
    while (path && !exact.has(path)) {
      exact.add(path);
      const key = path.toLowerCase();
      folded.set(key, folded.has(key) ? null : path);
      const slash = path.lastIndexOf("/");
      if (slash < 0) break;
      path = path.slice(0, slash);
      directories.add(path);
    }
  }
  function spelling(path: string) {
    const parts = path.split("/");
    for (let n = parts.length; n > 0; n--) {
      const prefix = parts.slice(0, n).join("/");
      if (exact.has(prefix)) break;
      const match = folded.get(prefix.toLowerCase());
      if (match === null) throw new GitError(["path"], `ambiguous index spelling: ${prefix}`);
      if (match) return [match, ...parts.slice(n)].join("/");
    }
    return path;
  }
  return { directories, spelling };
}

const splitPaths = (output: string) => output.split("\0").filter(Boolean);
const pathInput = (paths: string[]) => paths.join("\0") + "\0";
const pathspecStdin = ["--pathspec-from-file=-", "--pathspec-file-nul", "--"];

export async function listProjectPaths(cwd: string): Promise<string[] | null> {
  if (!nativeExecutable("git")) return null;
  try {
    return splitPaths(await git(cwd, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]));
  } catch (err) {
    if (err instanceof GitError && /^fatal: not a git repository\b/.test(err.stderr)) return null;
    throw err;
  }
}

export async function listCachedPaths(cwd: string, includeTree?: string): Promise<string[]> {
  return splitPaths(await git(cwd, ["ls-files", "--cached", ...(includeTree ? ["--with-tree=" + includeTree] : []), "-z", "--", "."]));
}

export async function listTreePaths(cwd: string, tree: string): Promise<string[]> {
  return splitPaths(await git(cwd, ["ls-tree", "-r", "--name-only", "-z", "--end-of-options", tree]));
}

export async function firstParent(cwd: string, commit: string): Promise<string | undefined> {
  const out = await git(cwd, ["rev-list", "--parents", "-1", "--end-of-options", commit, "--"]);
  return out.trim().split(" ")[1];
}

/** Seed the scratch index from the final checkpoint so restoring also removes turn additions. */
export async function restoreTreePaths(cwd: string, before: string, after: string | null, paths: readonly string[], scratch: Record<string, string>): Promise<void> {
  const env = { ...scratch, GIT_LITERAL_PATHSPECS: "1" };
  await git(cwd, ["read-tree", "--", after ?? before], { env });
  await git(cwd, ["checkout", "--no-overlay", "--pathspec-from-file=-", "--pathspec-file-nul", "--end-of-options", before, "--"],
    { env, input: paths.join("\0") + "\0" });
}

export function workingChangedPaths(cwd: string, before: string): Promise<string[]> {
  return withScratchIndex(cwd, async ({ gitDir }, env) => {
    await git(cwd, ["read-tree", "--", before], { env });
    const [tracked, untracked, included] = await Promise.all([
      changedPaths(cwd, before, undefined, { relative: true, env }),
      git(cwd, ["ls-files", "--others", "--exclude-standard", "-z", "--", "."], { env }),
      checkoutPathFilter(cwd, gitDir),
    ]);
    return [...tracked, ...splitPaths(untracked)].filter(included);
  });
}

/** A baseline scratch index has no skip-worktree flags. Absent sparse entries are not deletions. */
async function checkoutPathFilter(cwd: string, gitDir: string) {
  if (!existsSync(join(gitDir, "info", "sparse-checkout"))) return (_path: string) => true;
  const entries = splitPaths(await git(cwd, ["ls-files", "-t", "-z", "--", "."]));
  const skipped = new Set(entries.filter(line => line.startsWith("S ")).map(line => line.slice(2)));
  return (path: string) => !skipped.has(path) || !!lstatSync(join(cwd, path), { throwIfNoEntry: false });
}

async function expandPaths(root: string, gitDir: string, cwd: string, paths: readonly string[], env: Record<string, string>) {
  const [listing, included] = await Promise.all([git(root, ["ls-files", "--cached", "-z"], { env }), checkoutPathFilter(root, gitDir)]);
  const tracked = splitPaths(listing);
  const indexed = new Set(tracked);
  const index = indexPaths(tracked);
  const entries = new Map<string, string[]>();
  const directories = new Map<string, string[]>();
  const candidates = new Set<string>();
  for (const input of new Set(paths)) {
    let path = index.spelling(relativeGitPath(root, cwd, input));
    const stat = checkedWorktreePath(root, path);
    if (process.platform === "win32" && stat && !stat.isSymbolicLink() && !indexed.has(path) && !index.directories.has(path)) {
      path = index.spelling(relativeGitPath(root, root, realpathSync.native(join(root, path))));
    }
    let files = [path];
    const junction = process.platform === "win32" && stat?.isSymbolicLink() && statSync(join(root, path), { throwIfNoEntry: false })?.isDirectory();
    const directory = stat?.isDirectory() || junction || index.directories.has(path);
    if (directory) {
      // The cached side includes deleted files. Collapse ignored directories such as node_modules.
      const listed = await git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", path], { env });
      const excluded = await git(root, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory", "--", path], { env });
      files = [...new Set(splitPaths(listed))].sort();
      for (const f of splitPaths(excluded)) candidates.add(f);
    }
    files = files.filter(included);
    if (directory) directories.set(path, files);
    entries.set(input, files);
    for (const f of files) candidates.add(f);
  }
  const untracked = [...candidates].filter(path => !indexed.has(path));
  // check-ignore rejects Git's literal pathspec magic. In --no-index mode it checks individual
  // filenames against ignore rules. Prefix ./ so even a leading colon is an ordinary character.
  const ignored = new Set(untracked.length ? splitPaths(await git(root, ["check-ignore", "--no-index", "--stdin", "-z"], {
    env: { ...env, GIT_LITERAL_PATHSPECS: "0" }, input: pathInput(untracked.map(p => "./" + p)), allowExitCode: 1,
  })).map(p => p.replace(/^\.\//, "")) : []);
  for (const [input, files] of entries) entries.set(input, files.filter(f => !ignored.has(f)));
  return {
    files: [...new Set([...entries.values()].flat())].sort(), ignored: [...ignored].sort(),
    directories: Object.fromEntries(directories), entries,
  };
}

/** Maps each declaration (including a directory) to its eligible files for attribution. */
export function resolveScope(cwd: string, base: string, paths: readonly string[]) {
  return withScratchIndex(cwd, async ({ root, gitDir }, env) => {
    env.GIT_LITERAL_PATHSPECS = "1";
    await git(root, ["read-tree", base], { env });
    const scope = await expandPaths(root, gitDir, cwd, paths, env);
    for (const file of scope.files) checkedWorktreePath(root, file);
    return { root, ...scope };
  });
}

/** A review contains the baseline plus exactly the scoped working-tree entries, even across commits. */
export function captureScoped(cwd: string, base: string, paths: readonly string[], ref?: string) {
  return withScratchIndex(cwd, async ({ root, gitDir }, env) => {
    env.GIT_LITERAL_PATHSPECS = "1";
    const parent = (await git(root, ["rev-parse", "--verify", "--end-of-options", base + "^{commit}"])).trim();
    await git(root, ["read-tree", parent], { env });
    const scope = await expandPaths(root, gitDir, cwd, paths, env);
    const present: string[] = [], missing: string[] = [];
    for (const file of scope.files) {
      if (checkedWorktreePath(root, file)) present.push(file);
      else missing.push(file);
    }
    if (missing.length) await git(root, ["rm", "--cached", "--ignore-unmatch", ...pathspecStdin], { env, input: pathInput(missing) });
    if (present.length) await git(root, ["add", "-A", ...pathspecStdin], { env, input: pathInput(present) });
    const tree = (await git(root, ["write-tree"], { env })).trim();
    // A file/directory collision can implicitly delete an ancestor, or expand a junction.
    // Check the resulting tree before making any revision visible to a reviewer.
    const included = new Set(scope.files);
    for (const path of await changedPaths(root, parent, tree)) {
      if (!included.has(path)) throw new GitError(["checkpoint"], `scope must also include ${path}`);
    }
    let commit = (await git(root, ["commit-tree", tree, "-p", parent, "-m", "Terret scoped revision"], { env })).trim();
    if (ref) {
      try {
        await git(root, ["update-ref", ref, commit, ""]);
      } catch (err) {
        // Concurrent retries may reuse a submission id. Keep the first reviewed contents pinned.
        const pinned = (await git(root, ["rev-parse", "--verify", ref], { allowFail: true })).trim();
        if (!pinned || await treeHash(root, pinned) !== tree) throw err;
        commit = pinned;
      }
    }
    return { root, commit, tree, ...scope };
  });
}

export async function treeHash(cwd: string, revision: string): Promise<string> {
  return (await git(cwd, ["rev-parse", "--verify", "--end-of-options", revision + "^{tree}"])).trim();
}

/** Composes an accepted revision over the initial submission and any reviewed fixes. */
export async function composeAcceptance(root: string, initial: string, fixes: readonly string[], files: readonly string[],
  ref: string, message: string): Promise<{ revisionId: string; reviewedTree: string; tree: string }> {
  const base = (await firstParent(root, initial))!;
  const reviewed = fixes.length ? await withScratchIndex(root, async (_, env) => {
    env.GIT_LITERAL_PATHSPECS = "1";
    await git(root, ["read-tree", initial], { env });
    for (const fix of fixes) {
      const changes = await diffFileChanges(root, fix + "^", fix, { renames: false });
      const deleted = changes.filter(file => file.kind === "delete").map(file => file.path);
      const paths = changes.filter(file => file.kind !== "delete").map(file => file.path);
      if (deleted.length) await git(root, ["update-index", "--force-remove", "-z", "--stdin"], { env, input: deleted.join("\0") + "\0" });
      if (paths.length) await git(root, ["restore", "--staged", "--ignore-skip-worktree-bits", "--source=" + fix, "--pathspec-from-file=-", "--pathspec-file-nul"],
        { env, input: paths.join("\0") + "\0" });
    }
    const tree = (await git(root, ["write-tree"], { env })).trim();
    return (await git(root, ["commit-tree", tree, "-p", base, "-m", "Terret reviewed task family"], { env })).trim();
  }) : initial;
  const reviewedTree = await treeHash(root, reviewed);
  const pinned = await resolveCommit(root, ref);
  if (pinned) return { revisionId: pinned, reviewedTree, tree: await treeHash(root, pinned) };
  const captured = await captureScoped(root, reviewed, files);
  const revisionId = (await git(root, ["-c", "user.name=Terret", "-c", "user.email=terret@localhost",
    "commit-tree", captured.tree, "-p", base, "-m", message])).trim();
  await updateRef(root, ref, revisionId);
  return { revisionId, reviewedTree, tree: captured.tree };
}
