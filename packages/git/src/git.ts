import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import type { FileChange } from "@terret/protocol";
import { nativeExecutable, relativePath } from "@terret/platform";


export async function emptyTree(cwd: string): Promise<string> {
  return (await git(cwd, ["hash-object", "-t", "tree", "--stdin"], { input: "" })).trim();
}

export class GitError extends Error {
  readonly args: string[];
  readonly stderr: string;
  readonly exitCode: number | null;
  constructor(args: string[], stderr: string, exitCode: number | null = null) {
    super(`git ${args[0] ?? ""} failed: ${stderr.trim() || "unknown error"}`);
    this.name = "GitError";
    this.args = args;
    this.stderr = stderr;
    this.exitCode = exitCode;
  }
}

type RunOptions = { env?: Record<string, string>; allowFail?: boolean; allowExitCode?: number; keepStdout?: boolean; includeStderr?: boolean; input?: string | Buffer };
type GitEnv = Record<string, string>;

/** Runs git without a shell. Checkpoint commits get a fixed identity so a missing user.name never breaks them. */
export function git(cwd: string, args: string[], opts: RunOptions = {}): Promise<string> {
  const gitExecutable = nativeExecutable("git");
  if (!gitExecutable) return opts.allowFail ? Promise.resolve("") : Promise.reject(new GitError(args, "Git was not found."));
  return new Promise((resolvePromise, reject) => {
    const child = execFile(
      gitExecutable,
      ["-c", "core.quotepath=off", "-c", "core.longpaths=true", ...args],
      {
        cwd,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_OPTIONAL_LOCKS: "0",
          LC_ALL: "C",
          ...opts.env,
        },
        maxBuffer: 256 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err && !opts.allowFail && (opts.allowExitCode === undefined || err.code !== opts.allowExitCode)) reject(new GitError(args, (opts.includeStderr ? stdout + stderr : stderr) || err.message, typeof err.code === "number" ? err.code : null));
        else resolvePromise(err && !opts.keepStdout ? "" : opts.includeStderr ? stdout + stderr : stdout);
      },
    );
    if (opts.input !== undefined) {
      child.stdin?.on("error", (err: NodeJS.ErrnoException) => { if (err.code !== "EPIPE") reject(new GitError(args, err.message)); });
      child.stdin?.end(opts.input);
    }
  });
}

export type RepoInfo = {
  root: string;
  gitDir: string;
  commonDir: string;
  branch: string | null;
  head: string | null;
};

export async function repoLocation(cwd: string): Promise<Pick<RepoInfo, "root" | "gitDir" | "commonDir"> | null> {
  const out = await git(cwd, ["rev-parse", "--show-toplevel", "--absolute-git-dir", "--path-format=absolute", "--git-common-dir"], { allowFail: true });
  const [root, gitDir, commonDir] = out.trim().split(/\r?\n/);
  if (!root || !gitDir || !commonDir) return null;
  return { root: resolve(root), gitDir: resolve(gitDir), commonDir: resolve(commonDir) };
}

/** Repository facts for `cwd`, or null when it is not inside a git work tree. */
export async function repoInfo(cwd: string): Promise<RepoInfo | null> {
  const location = await repoLocation(cwd);
  if (!location) return null;
  const head = (await git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"], { allowFail: true })).trim() || null;
  const branch = (await git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], { allowFail: true })).trim() || null;
  return { ...location, branch, head };
}

const IDENTITY = {
  GIT_AUTHOR_NAME: "Terret",
  GIT_AUTHOR_EMAIL: "terret@localhost",
  GIT_COMMITTER_NAME: "Terret",
  GIT_COMMITTER_EMAIL: "terret@localhost",
};

export async function withScratchIndex<T>(cwd: string | RepoInfo, work: (info: RepoInfo, env: GitEnv) => Promise<T>, readOnly = false): Promise<T> {
  const info = typeof cwd === "string" ? await repoInfo(cwd) : cwd;
  if (!info) throw new GitError(["checkpoint"], "not a git repository");
  const temp = readOnly ? mkdtempSync(join(tmpdir(), "terret-diff-")) : undefined;
  const index = temp ? join(temp, "index") : join(info.gitDir, `terret-index-${randomUUID()}`);
  const env = { GIT_INDEX_FILE: index, ...IDENTITY };
  try {
    if (temp) {
      // A diff writes trees and blobs. Use the repository's objects as a read-only alternate.
      const objects = join(temp, "objects");
      mkdirSync(objects);
      return await work(info, { ...env, GIT_OBJECT_DIRECTORY: objects,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: [JSON.stringify(join(info.commonDir, "objects").replaceAll("\\", "/")),
          process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES].filter(Boolean).join(delimiter) });
    }
    return await work(info, env);
  } finally {
    if (temp) rmSync(temp, { recursive: true, force: true });
    else {
      rmSync(index, { force: true });
      rmSync(`${index}.lock`, { force: true });
    }
  }
}

export async function captureWorkingTrees(info: RepoInfo, env: GitEnv, comparison: "head" | "index" | "base") {
  const { root, gitDir, head } = info;
  const scratch = env.GIT_INDEX_FILE!;
  const index = join(gitDir, "index");
  if (existsSync(index)) copyFileSync(index, scratch);
  const staged = (await git(root, ["write-tree"], { env, allowFail: comparison !== "index" })).trim();
  if (staged) {
    // A fresh index reads even same-size rewrites with preserved timestamps. Seed it
    // from the staged tree so force-added ignored files are still tracked.
    rmSync(scratch, { force: true });
    await git(root, ["read-tree", staged], { env });
  }
  if (head && comparison === "head") {
    // A staged removal may leave an ignored working file that is still tracked in HEAD.
    const removed = (await git(root, ["diff", "--cached", "--no-renames", "--diff-filter=D", "--name-only", "-z", head, "--"], { env }))
      .split("\0").filter(path => path && lstatSync(join(root, path), { throwIfNoEntry: false })?.isDirectory() === false);
    if (removed.length) await git(root, ["add", "-f", "-N", "--pathspec-from-file=-", "--pathspec-file-nul"], {
      env: { ...env, GIT_LITERAL_PATHSPECS: "1" }, input: removed.join("\0") + "\0",
    });
  }
  await git(root, ["add", "-A", "--", "."], { env });
  return { staged, tree: (await git(root, ["write-tree"], { env })).trim() };
}

/** Snapshot the working tree, including non-ignored untracked files, without changing the user's index. */
export async function captureCheckpoint(cwd: string, ref?: string): Promise<string> {
  return withScratchIndex(cwd, async (info, env) => {
    const { tree } = await captureWorkingTrees(info, env, "head");
    const parents = info.head ? ["-p", info.head] : [];
    const commit = (await git(info.root, ["commit-tree", tree, ...parents, "-m", "Terret checkpoint"], { env })).trim();
    if (ref) await updateRef(info.root, ref, commit);
    return commit;
  });
}

/** Per-file changes between two commits (or trees), with rename detection. */
export async function diffCommits(cwd: string, from: string, to: string, displayRoot?: string, env?: GitEnv, paths?: readonly string[]): Promise<FileChange[]> {
  const out = await readPatch(cwd, from, to, paths ?? [], paths ? { ...env, GIT_LITERAL_PATHSPECS: "1" } : env);
  return parseUnifiedDiff(out, displayRoot ?? (await repoInfo(cwd))?.root ?? cwd);
}

function readPatch(cwd: string, from: string, to: string, pathspecs: readonly string[], env?: GitEnv) {
  return git(cwd, ["diff", "--no-color", "--no-ext-diff", "-M", "--src-prefix=a/", "--dst-prefix=b/",
    "--end-of-options", from, to, "--", ...pathspecs], { env });
}

function exactPathspec(path: string) {
  // Escaping the first character forces glob matching, which excludes descendants of the path.
  return ":(top,glob)\\" + path[0] + path.slice(1).replace(/[\\*?[\]]/g, "\\$&");
}

export async function diffFilePatch(cwd: string, from: string, to: string, entry: Pick<FileChange, "path" | "movePath">, env?: GitEnv): Promise<string> {
  const pathspecs = (entry.movePath ? [entry.path, entry.movePath] : [entry.path]).map(exactPathspec);
  const patch = await readPatch(cwd, from, to, pathspecs, { ...env, GIT_LITERAL_PATHSPECS: "0" });
  const expectedPath = join(cwd, entry.path);
  const expectedMove = entry.movePath ? join(cwd, entry.movePath) : null;
  return parseUnifiedDiff(patch, cwd).find(file => file.path === expectedPath && file.movePath === expectedMove)?.diff ?? "";
}

export async function changedPaths(cwd: string, from: string, to?: string, opts: {
  relative?: boolean; paths?: readonly string[]; env?: GitEnv;
} = {}): Promise<string[]> {
  const { relative, paths, env } = opts;
  const out = await git(cwd, ["diff", "--no-renames", "--name-only", "-z", ...(relative ? ["--relative"] : []),
    "--end-of-options", from, ...(to === undefined ? [] : [to]), "--", ...(paths ?? (relative ? ["."] : []))],
    { env: paths ? { ...env, GIT_LITERAL_PATHSPECS: "1" } : env });
  return out.split("\0").filter(Boolean);
}

export async function diffFileChanges(cwd: string, from: string, to: string, opts: {
  relative?: boolean; renames?: boolean; env?: GitEnv;
} = {}): Promise<Omit<FileChange, "diff">[]> {
  const out = await git(cwd, ["diff", "--name-status", "-z", opts.renames === false ? "--no-renames" : "-M",
    ...(opts.relative ? ["--relative"] : []), "--end-of-options", from, to, "--", ...(opts.relative ? ["."] : [])], { env: opts.env });
  const fields = out.split("\0");
  const changes: Omit<FileChange, "diff">[] = [];
  for (let i = 0; fields[i];) {
    const status = fields[i++]!, path = fields[i++]!;
    changes.push({ path, kind: status === "A" ? "add" : status === "D" ? "delete" : "update",
      movePath: status.startsWith("R") ? fields[i++]! : null });
  }
  return changes;
}

export async function diffPreview(cwd: string, from: string, to: string, displayRoot?: string, env?: GitEnv, include?: (change: Omit<FileChange, "diff">) => boolean) {
  const root = (await repoLocation(cwd))?.root ?? cwd;
  const display = displayRoot ?? root;
  const changes = await diffFileChanges(root, from, to, { env });
  const limit = 300;
  if (!include && changes.length <= limit) return { files: await diffCommits(root, from, to, display, env), truncated: false };
  const matching = include ? changes.filter(({ path, movePath, kind }) =>
    include({ path: join(display, path), movePath: movePath && join(display, movePath), kind })) : changes;
  const visible = matching.slice(0, limit);
  const patches = new Map<string, string>();
  let batch: string[] = [], length = 0;
  const readBatch = async () => {
    const patch = await readPatch(root, from, to, batch, { ...env, GIT_LITERAL_PATHSPECS: "0" });
    for (const file of parseUnifiedDiff(patch, display)) patches.set(file.path, file.diff);
    batch = [];
    length = 0;
  };
  for (const { path, movePath } of visible) {
    const paths = (movePath ? [path, movePath] : [path]).map(exactPathspec);
    const size = paths.reduce((sum, path) => sum + path.length + 3, 0);
    // Keep both sides of a rename in the same Windows command line.
    if (batch.length && length + size > 24_000) await readBatch();
    batch.push(...paths);
    length += size;
  }
  if (batch.length) await readBatch();
  const files = visible.map(({ path, movePath, kind }) => {
    const absolute = join(display, path);
    return { path: absolute, movePath: movePath && join(display, movePath), kind, diff: patches.get(absolute) ?? "" };
  });
  return { files, truncated: matching.length > limit };
}

/** Everything not yet committed, untracked files included, relative to HEAD. */
export async function diffUncommitted(cwd: string, info?: RepoInfo) {
  info ??= await repoInfo(cwd) ?? undefined;
  if (!info) return { files: [], truncated: false };
  return withScratchIndex(info, async (repo, env) => {
    const { tree } = await captureWorkingTrees(repo, env, "head");
    return diffPreview(repo.root, repo.head ?? await emptyTree(repo.root), tree, repo.root, env);
  }, true);
}

/** Splits `git diff` output into one FileChange per file, paths made absolute. */
function parseUnifiedDiff(text: string, root: string): FileChange[] {
  const changes: FileChange[] = [];
  const blocks = text.split(/^(?=diff --git )/m).filter((b) => b.startsWith("diff --git "));
  for (const block of blocks) {
    const lines = block.split("\n");
    // Ordinary headers repeat the exact same name. Renames supply separate paths below.
    const header = /^diff --git a\/(.+) b\/\1$/.exec(lines[0] ?? "");
    let oldPath = header?.[1] ?? "";
    let newPath = oldPath;
    let kind: FileChange["kind"] = "update";
    let renamed = false;
    for (const l of lines.slice(1, 8)) {
      if (l.startsWith("new file mode")) kind = "add";
      else if (l.startsWith("deleted file mode")) kind = "delete";
      else if (l.startsWith("rename from ")) {
        oldPath = l.slice("rename from ".length);
        renamed = true;
      } else if (l.startsWith("rename to ")) newPath = l.slice("rename to ".length);
    }
    // Drop the patch terminator, preserving whitespace on the last source line for review quotes.
    const body = lines.slice(lines.findIndex((l) => l.startsWith("--- ") || l.startsWith("Binary files"))).join("\n").replace(/\n$/, "");
    const abs = (p: string) => (isAbsolute(p) ? p : join(root, p));
    changes.push({
      path: abs(kind === "delete" ? oldPath : renamed ? oldPath : newPath),
      kind,
      movePath: renamed ? abs(newPath) : null,
      diff: body.startsWith("--- ") || body.startsWith("Binary") ? body : "",
    });
  }
  return changes;
}

// ── Worktrees ───────────────────────────────────────────────────────

/** Creates `branch` at the current HEAD (or `base`) and checks it out at `path`. */
export async function addWorktree(repoCwd: string, path: string, branch: string, base?: string, noCheckout = false): Promise<void> {
  const info = await repoInfo(repoCwd);
  if (!info) throw new GitError(["worktree"], "not a git repository");
  if (!info.head && !base) throw new GitError(["worktree"], "the repository has no commits yet");
  await git(info.root, ["worktree", "add", ...(noCheckout ? ["--no-checkout"] : []), "-b", branch, "--", path, base ?? info.head!]);
}

export async function addBranchWorktree(cwd: string, path: string, branch: string): Promise<void> {
  await git(cwd, ["worktree", "add", "--no-checkout", "--", path, branch]);
}

export async function addDetachedWorktree(cwd: string, path: string, revision: string): Promise<void> {
  await git(cwd, ["worktree", "add", "--detach", "--", path, revision]);
}

export async function listWorktrees(cwd: string) {
  const out = await git(cwd, ["worktree", "list", "--porcelain", "-z"], { allowFail: true });
  return out.split("\0\0").flatMap(record => {
    const [first, ...fields] = record.split("\0");
    if (!first?.startsWith("worktree ")) return [];
    return [{ path: first.slice("worktree ".length), bare: fields.includes("bare"),
      prunable: fields.some(field => field === "prunable" || field.startsWith("prunable ")) }];
  });
}

export async function repairWorktrees(cwd: string, paths: Iterable<string>): Promise<void> {
  await git(cwd, ["worktree", "repair", "--", ...paths]);
}

export async function isLiteralBranchName(cwd: string, branch: string): Promise<boolean> {
  if (!branch || branch.includes("\0")) return false;
  const checked = await git(cwd, ["check-ref-format", "--branch", branch], { allowFail: true });
  // Git can expand checkout shorthand such as @{-1}.
  return checked.replace(/\r?\n$/, "") === branch;
}

export async function currentBranch(cwd: string): Promise<string> {
  return (await git(cwd, ["branch", "--show-current"])).trim();
}

/** Bind the destructive choice to the paths Git actually reported, including ignored files inside directories. */
export async function worktreeChanges(path: string) {
  if (!lstatSync(join(path, ".git"), { throwIfNoEntry: false })?.isFile()) throw new Error("The folder is no longer a linked Git worktree.");
  // Status omits flagged index entries and doesn't enumerate the contents of a submodule.
  const index = await git(path, ["ls-files", "-v", "--stage", "-z"]);
  for (const entry of index.split("\0")) {
    if (/^[a-zS] /.test(entry) || entry.startsWith("H 160000 ")) {
      throw new Error("Git cannot list all changes in this worktree.");
    }
  }
  const status = await git(path, ["status", "--porcelain=v1", "-z", "--renames", "--untracked-files=all", "--ignored=traditional", "--ignore-submodules=none"]);
  const records = status.split("\0").filter(Boolean);
  const paths = new Set<string>();
  const ignored: string[] = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!, file = record.slice(3);
    if (file.endsWith("/")) throw new Error("Git could not list every file in " + file);
    paths.add(file);
    if (record.startsWith("!! ")) ignored.push(file);
    if (/[RC]/.test(record.slice(0, 2))) i++; // The next field is the old name.
  }
  return { count: paths.size, ignored, fingerprint: createHash("sha256").update(path).update("\0").update(status).digest("hex") };
}

/** A team task can finish an interrupted removal from its final checkpoint. Session cleanup may only remove an empty remainder. */
export async function removeWorktree(repoCwd: string, path: string, opts: { deleteBranch?: string; force?: boolean; checkpointedTask?: boolean } = {}): Promise<void> {
  try {
    await git(repoCwd, ["worktree", "remove", ...(opts.force || opts.checkpointedTask ? ["--force"] : []), "--", path]);
  } catch (err) {
    if (!(err instanceof GitError) || !/not a working tree|is not a git repository|does not exist/i.test(err.stderr)) throw err;
  }
  if (existsSync(path)) {
    if (opts.checkpointedTask) rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    else rmdirSync(path);
  }
  await git(repoCwd, ["worktree", "prune"], { allowFail: true });
  if (opts.deleteBranch) await git(repoCwd, ["branch", "-D", "--", opts.deleteBranch], { allowFail: true });
}

export async function listRefs(cwd: string, prefix: string): Promise<string[]> {
  return (await git(cwd, ["for-each-ref", "--format=%(refname)", "--", prefix])).split(/\r?\n/).filter(Boolean);
}

export async function resolveCommit(cwd: string, revision: string): Promise<string | null> {
  const commit = await git(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", revision + "^{commit}"], { allowExitCode: 1 });
  return commit.trim() || null;
}

export async function updateRef(cwd: string, ref: string, commit: string): Promise<void> {
  await git(cwd, ["update-ref", "--", ref, commit]);
}

export async function deleteRef(cwd: string, ref: string, expectedCommit: string): Promise<void> {
  await git(cwd, ["update-ref", "-d", "--", ref, expectedCommit]);
}

export async function createRefs(cwd: string, refs: readonly (readonly [ref: string, commit: string])[]): Promise<void> {
  if (!refs.length) return;
  if (refs.some(([ref, commit]) => ref.includes("\0") || commit.includes("\0"))) {
    throw new GitError(["update-ref"], "invalid ref name or commit");
  }
  await git(cwd, ["update-ref", "--stdin", "-z"], { input: refs.map(([ref, commit]) => `create ${ref}\0${commit}\0`).join("") });
}

export async function packRefs(cwd: string): Promise<void> {
  await git(cwd, ["pack-refs", "--all"]);
}

/** Deletes a namespace or exact ref names atomically, without a command-line length limit. */
export async function deleteRefs(cwd: string, refsOrPrefix: string | readonly string[]): Promise<number> {
  const refs = typeof refsOrPrefix === "string"
    ? await listRefs(cwd, refsOrPrefix)
    : [...new Set(refsOrPrefix)];
  if (!refs.length) return 0;
  if (refs.some(ref => ref.includes("\0"))) throw new GitError(["update-ref"], "invalid ref name");
  await git(cwd, ["update-ref", "--no-deref", "--stdin", "-z"], { input: refs.map(ref => `delete ${ref}\0\0`).join("") });
  return refs.length;
}

export async function registeredWorktree(project: string, folder: string, branch: string | null) {
  if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() ||
    !lstatSync(join(folder, ".git"), { throwIfNoEntry: false })?.isFile()) return;
  const [work, main] = await Promise.all([repoInfo(folder), repoLocation(project)]);
  if (!work || !main || relativePath(folder, work.root) || relativePath(main.commonDir, work.commonDir) || work.branch !== branch) return;
  return work;
}
