import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { changedPaths, commitFiles, committedDiff, createRefs, diffBases, diffPreview, diffWorkingTree, listRefs, listWorktrees, worktreeChanges } from "../src/index.ts";
import { addWorktree, captureCheckpoint, captureScoped, deleteRefs, diffCommits, diffUncommitted, listProjectPaths, mergeAccepted, previewMerge, removeWorktree, repoInfo, treeHash } from "../src/index.ts";
import { emptyTree, git } from "../src/git.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir() {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "mgr-git-")));
  dirs.push(d);
  return d;
}
async function repo(withCommit = true) {
  const d = tempDir();
  await git(d, ["init", "-q", "-b", "main"]);
  writeFileSync(join(d, ".gitignore"), "ignored.txt\n");
  writeFileSync(join(d, "a.txt"), "one\ntwo\n");
  if (withCommit) {
    await git(d, ["add", "-A"]);
    await git(d, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
  }
  return d;
}

describe("git", () => {
  it("lists the main worktree first and preserves spaces, Unicode and prunable entries", async () => {
    const cwd = await repo();
    const base = tempDir();
    const linked = join(base, "résumé & notes"), missing = join(base, "missing");
    await addWorktree(cwd, linked, "linked");
    await addWorktree(cwd, missing, "missing");
    renameSync(missing, join(base, "moved"));
    const [main, ...worktrees] = await listWorktrees(linked);
    expect(main).toEqual({ path: cwd.replaceAll("\\", "/"), bare: false, prunable: false });
    expect(worktrees).toEqual(expect.arrayContaining([
      { path: linked.replaceAll("\\", "/"), bare: false, prunable: false },
      { path: missing.replaceAll("\\", "/"), bare: false, prunable: true },
    ]));
    await git(base, ["init", "--bare", "bare"]);
    expect(await listWorktrees(join(base, "bare"))).toEqual([
      { path: join(base, "bare").replaceAll("\\", "/"), bare: true, prunable: false },
    ]);
  });

  it("keeps a ref creation batch atomic and rejects NUL in its fields", async () => {
    const cwd = await repo();
    const first = "refs/terret/batch/first", second = "refs/terret/batch/second";
    await createRefs(cwd, [[first, "HEAD"]]);
    await expect(createRefs(cwd, [[second, "HEAD"], [first, "HEAD"]])).rejects.toThrow();
    await expect(createRefs(cwd, [[second + "\0HEAD\0create " + second, "HEAD"]])).rejects.toThrow("invalid ref");
    expect(await listRefs(cwd, "refs/terret/batch/")).toEqual([first]);
    await createRefs(cwd, [[second, "HEAD"]]);
    expect(await listRefs(cwd, "refs/terret/batch/")).toEqual([first, second]);
  });

  it("uses literal paths for scoped diffs, even with option prefixes and pathspec metacharacters", async () => {
    const cwd = await repo();
    const before = await captureCheckpoint(cwd);
    for (const path of ["--output=[1].txt", "--output=1.txt"]) writeFileSync(join(cwd, path), path);
    const after = await captureCheckpoint(cwd);
    const paths = ["--output=[1].txt"];
    expect(await changedPaths(cwd, before, after, { paths })).toEqual(paths);
    expect((await diffCommits(cwd, before, after, cwd, undefined, paths)).map(file => basename(file.path))).toEqual(paths);
  });

  it("commits only reviewed working files, reports hook output and preserves unrelated staged content", async () => {
    const cwd = await repo();
    await git(cwd, ["config", "user.name", "Reviewer"]);
    await git(cwd, ["config", "user.email", "reviewer@example.test"]);
    const unrelated = join(cwd, "other.txt");
    writeFileSync(unrelated, "staged version\n");
    await git(cwd, ["add", "other.txt"]);
    writeFileSync(unrelated, "working version\n");
    writeFileSync(join(cwd, "a.txt"), "reviewed\n");
    writeFileSync(join(cwd, "new [1].ts"), "new file\n");
    const hooks = join(cwd, ".git", "hooks");
    await git(cwd, ["config", "core.hooksPath", hooks]);
    const hook = join(hooks, "pre-commit");
    writeFileSync(hook, "#!/bin/sh\necho 'review hook declined' >&2\nexit 1\n", { mode: 0o755 });
    writeFileSync(join(cwd, "previous.txt"), "already intent-to-add\n");
    await git(cwd, ["add", "-N", "previous.txt"]);
    const beforeStatus = await git(cwd, ["status", "--porcelain=v1", "-z"]);
    const before = (await repoInfo(cwd))!.head;
    const paths = ["a.txt", "new [1].ts"];
    await expect(commitFiles(cwd, paths, "Review", { branch: "main", head: before })).rejects.toThrow(/review hook declined/);
    expect((await repoInfo(cwd))!.head).toBe(before);
    expect(await git(cwd, ["status", "--porcelain=v1", "-z"])).toBe(beforeStatus);
    expect(await git(cwd, ["show", ":other.txt"])).toBe("staged version\n");

    writeFileSync(hook, "#!/bin/sh\necho 'review hook passed' >&2\n");
    const result = await commitFiles(cwd, paths, "Reviewed changes", { branch: "main", head: before });
    expect(result.output).toContain("review hook passed");
    expect((await committedDiff(cwd, result.commit)).files.map(f => basename(f.path))).toEqual(paths);
    expect(await git(cwd, ["diff", "--cached", "--name-only"])).toBe("other.txt\n");
    expect(await git(cwd, ["show", ":other.txt"])).toBe("staged version\n");
    expect(readFileSync(unrelated, "utf8")).toBe("working version\n");
    expect(await git(cwd, ["log", "-1", "--format=%an %s"])).toBe("Reviewer Reviewed changes\n");
  });

  it("commits the nested patch, whole partially staged file, rename, deletion and Unicode name", async () => {
    const cwd = await repo();
    await git(cwd, ["config", "user.name", "Reviewer"]);
    await git(cwd, ["config", "user.email", "r@example.test"]);
    mkdirSync(join(cwd, "dir b"));
    for (const path of ["file.ts", "dir b/file.ts", "remove.ts"]) writeFileSync(join(cwd, path), path + "\n");
    await git(cwd, ["add", "."]);
    await git(cwd, ["commit", "-qm", "files"]);
    const head = (await repoInfo(cwd))!.head;
    writeFileSync(join(cwd, "dir b/file.ts"), "staged\n");
    await git(cwd, ["add", "dir b/file.ts"]);
    writeFileSync(join(cwd, "dir b/file.ts"), "nested working\n");
    writeFileSync(join(cwd, "file.ts"), "root working\n");
    renameSync(join(cwd, "a.txt"), join(cwd, "résumé.ts"));
    rmSync(join(cwd, "remove.ts"));
    const files = (await diffUncommitted(cwd)).files;
    expect(files.find(f => f.diff.includes("+nested working"))?.path).toBe(join(cwd, "dir b/file.ts"));
    expect(files.find(f => f.diff.includes("+root working"))?.path).toBe(join(cwd, "file.ts"));
    const selected = files.filter(f => f.path !== join(cwd, "file.ts")).flatMap(f => f.movePath ? [f.path, f.movePath] : [f.path]);
    const receipt = await commitFiles(cwd, selected, "Reviewed", { branch: "main", head });
    expect(receipt.paths.sort()).toEqual(selected.sort());
    expect(await git(cwd, ["show", "HEAD:dir b/file.ts"])).toBe("nested working\n");
    expect(await git(cwd, ["show", "HEAD:file.ts"])).toBe("file.ts\n");
    expect(await git(cwd, ["show", "HEAD:résumé.ts"])).toBe("one\ntwo\n");
    expect(await git(cwd, ["ls-tree", "HEAD", "remove.ts", "a.txt"])).toBe("");
  });

  it("commits the latest selected contents and allows a formatter hook to stage related output", async () => {
    const cwd = await repo();
    await git(cwd, ["config", "user.name", "Reviewer"]);
    await git(cwd, ["config", "user.email", "r@example.test"]);
    writeFileSync(join(cwd, "a.txt"), "reviewed\n");
    const base = { branch: "main", head: (await repoInfo(cwd))!.head };
    writeFileSync(join(cwd, "a.txt"), "saved after review\n");
    const hooks = join(cwd, ".git", "hooks");
    await git(cwd, ["config", "core.hooksPath", hooks]);
    writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\necho formatted > generated.txt\ngit add -- generated.txt\n", { mode: 0o755 });
    const result = await commitFiles(cwd, ["a.txt"], "Format", base);
    expect(result.paths).toEqual([join(cwd, "a.txt"), join(cwd, "generated.txt")]);
    expect(await git(cwd, ["show", "HEAD:a.txt"])).toBe("saved after review\n");
    expect(await git(cwd, ["show", "HEAD:generated.txt"])).toBe("formatted\n");
  });

  it("refuses a moved branch, moved HEAD or detached checkout before touching the index", async () => {
    const cwd = await repo(), file = "new.ts";
    const base = { branch: "main", head: (await repoInfo(cwd))!.head };
    writeFileSync(join(cwd, file), "working\n");
    const commit = () => commitFiles(cwd, [file], "Reviewed", base);
    await git(cwd, ["switch", "-c", "other"]);
    await expect(commit()).rejects.toThrow("Changes moved; refresh");
    await git(cwd, ["switch", "--detach"]);
    await expect(commit()).rejects.toThrow("Changes moved; refresh");
    await git(cwd, ["switch", "main"]);
    await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "moved"]);
    await expect(commit()).rejects.toThrow("Changes moved; refresh");
    expect(await git(cwd, ["ls-files", file])).toBe("");
  });

  it("opens the root commit diff on an unborn branch and rejects directory selections", async () => {
    const cwd = await repo(false);
    await git(cwd, ["config", "user.name", "Reviewer"]);
    await git(cwd, ["config", "user.email", "r@example.test"]);
    await expect(commitFiles(cwd, ["."], "everything", { branch: "main", head: null })).rejects.toThrow(/Refresh/);
    const { commit } = await commitFiles(cwd, ["a.txt"], "First file", { branch: "main", head: null });
    expect((await committedDiff(cwd, commit)).files.map(f => basename(f.path))).toEqual(["a.txt"]);
  });

  it("compares the checkout with a chosen fork point, excluding later changes on the base", async () => {
    const cwd = await repo();
    await git(cwd, ["branch", "feature"]);
    writeFileSync(join(cwd, "upstream"), "only on main\n");
    await git(cwd, ["add", "."]);
    await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "upstream"]);
    await git(cwd, ["switch", "feature"]);
    writeFileSync(join(cwd, "feature"), "committed on feature\n");
    await git(cwd, ["add", "."]);
    await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "feature"]);
    writeFileSync(join(cwd, "new.txt"), "untracked\n");
    expect((await diffBases(cwd)).defaultRef).toBe("refs/heads/main");
    await git(cwd, ["update-ref", "refs/remotes/origin/trunk", "main"]);
    await git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"]);
    expect(await diffBases(cwd)).toEqual({ checkedOut: true, refs: ["refs/heads/feature", "refs/heads/main", "refs/remotes/origin/trunk"], defaultRef: "refs/remotes/origin/trunk" });
    for (const ref of ["refs/heads/main", "refs/remotes/origin/trunk"]) {
      expect((await diffWorkingTree(cwd, { kind: "base", ref })).files.map(f => basename(f.path))).toEqual(["feature", "new.txt"]);
    }
    expect((await diffWorkingTree(cwd, { kind: "base", ref: "refs/heads/feature" })).files.map(f => basename(f.path))).toEqual(["new.txt"]);
    await expect(diffWorkingTree(cwd, { kind: "base", ref: "HEAD~1" })).rejects.toThrow(/branch/);
  });

  it("compares staged contents with disk, including moves, binary and untracked files, without changing the index", async () => {
    const cwd = await repo(false);
    await git(cwd, ["add", "-A"]);
    writeFileSync(join(cwd, "a.txt"), "staged\n");
    writeFileSync(join(cwd, "old name.txt"), "move this unchanged\n");
    writeFileSync(join(cwd, "ignored.txt"), "staged ignored\n");
    await git(cwd, ["add", "-f", "."]);
    writeFileSync(join(cwd, "a.txt"), "working   \n");
    writeFileSync(join(cwd, "ignored.txt"), "still tracked\n");
    renameSync(join(cwd, "old name.txt"), join(cwd, "new name.txt"));
    writeFileSync(join(cwd, "binary"), Buffer.from([0, 7, 255]));
    writeFileSync(join(cwd, "new.txt"), "untracked\n");
    const index = join(cwd, ".git", "index");
    const original = readFileSync(index);
    const { files } = await diffWorkingTree(cwd, { kind: "index" });
    expect(files).toHaveLength(5);
    expect(files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: join(cwd, "a.txt"), diff: expect.stringContaining("-staged\n+working   ") }),
      expect.objectContaining({ path: join(cwd, "old name.txt"), movePath: join(cwd, "new name.txt"), diff: "" }),
      expect.objectContaining({ path: join(cwd, "binary"), diff: expect.stringContaining("Binary files") }),
      expect.objectContaining({ path: join(cwd, "new.txt"), kind: "add" }),
      expect.objectContaining({ path: join(cwd, "ignored.txt"), kind: "update" }),
    ]));
    expect(readFileSync(index)).toEqual(original);
  });

  it("squashes a reviewed rename and restores the user's checkout if a commit hook declines it", async () => {
    const cwd = await repo(), folder = join(tempDir(), "task");
    rmSync(join(cwd, "a.txt"));
    await git(cwd, ["checkout-index", "--", "a.txt"]);
    const original = readFileSync(join(cwd, "a.txt"));
    await addWorktree(cwd, folder, "reviewed", "HEAD");
    renameSync(join(folder, "a.txt"), join(folder, "renamed.txt"));
    const revision = await captureCheckpoint(folder);
    writeFileSync(join(cwd, "mine.txt"), "my staged file");
    await git(cwd, ["add", "mine.txt"]);
    const hooks = join((await repoInfo(cwd))!.gitDir, "hooks");
    await git(cwd, ["config", "core.hooksPath", hooks]);
    const hook = join(hooks, "pre-commit");
    writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const { target } = await previewMerge(cwd, revision);
    await expect(mergeAccepted(cwd, revision, target)).rejects.toThrow();
    expect(readFileSync(join(cwd, "a.txt"))).toEqual(original);
    expect(existsSync(join(cwd, "renamed.txt"))).toBe(false);
    expect(await git(cwd, ["status", "--porcelain"])).toBe("A  mine.txt\n");
    rmSync(hook);
    await mergeAccepted(cwd, revision, target);
    expect(await treeHash(cwd, "HEAD")).toBe(await treeHash(cwd, revision));
    expect(await git(cwd, ["status", "--porcelain"])).toBe("A  mine.txt\n");
  });

  it("keeps omitted sparse files in both checkpoints and directory-scoped revisions", async () => {
    const cwd = await repo(), folder = join(tempDir(), "task");
    for (const dir of ["include", "omit"]) {
      mkdirSync(join(cwd, dir));
      writeFileSync(join(cwd, dir, "file"), dir);
    }
    await git(cwd, ["add", "."]);
    await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "folders"]);
    await addWorktree(cwd, folder, "test-sparse", "HEAD", true);
    await git(folder, ["sparse-checkout", "set", "--cone", "include"]);
    await git(folder, ["checkout"]);
    writeFileSync(join(folder, "include/file"), "changed");
    const base = await captureCheckpoint(folder);
    expect(await git(cwd, ["show", base + ":omit/file"])).toBe("omit");
    const scope = await captureScoped(folder, "HEAD", ["."]);
    expect(await git(cwd, ["show", scope.commit + ":omit/file"])).toBe("omit");
    expect(scope.files).not.toContain("omit/file");
    expect(scope.tree).toBe(await treeHash(folder, base));
  });

  it("builds a scoped revision from the uncommitted baseline across a real commit", async () => {
    const cwd = await repo();
    writeFileSync(join(cwd, "a.txt"), "pre-existing edit\n");
    writeFileSync(join(cwd, "untracked.txt"), "already here\n");
    const base = await captureCheckpoint(cwd);
    writeFileSync(join(cwd, "a.txt"), "mine\n");
    writeFileSync(join(cwd, "untracked.txt"), "somebody else's commit\n");
    await git(cwd, ["add", "-A"]);
    await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "during the task"]);
    writeFileSync(join(cwd, "staged.txt"), "staged separately\n");
    await git(cwd, ["add", "--", "staged.txt"]);
    const index = join((await repoInfo(cwd))!.gitDir, "index");
    const staging = readFileSync(index);
    const ref = "refs/terret/team/t/rev/sub1";
    const rev = await captureScoped(cwd, base, [join(cwd, "A.TXT")], ref);
    expect(rev.files).toEqual(["a.txt"]);
    expect(await treeHash(cwd, ref)).toBe(rev.tree);
    expect((await git(cwd, ["rev-parse", ref + "^"])).trim()).toBe(base);
    expect(await git(cwd, ["show", ref + ":untracked.txt"])).toBe("already here\n");
    expect((await diffCommits(cwd, base, rev.commit)).map(c => [basename(c.path), c.diff])).toEqual([
      ["a.txt", expect.stringContaining("-pre-existing edit\n+mine")],
    ]);
    expect(readFileSync(index)).toEqual(staging);
    expect((await captureScoped(cwd, base, ["a.txt"], ref)).commit).toBe(rev.commit);
    writeFileSync(join(cwd, "a.txt"), "later\n");
    await expect(captureScoped(cwd, base, ["a.txt"], ref)).rejects.toThrow();
    expect(await treeHash(cwd, ref)).toBe(rev.tree);
  });

  it("expands literal directories including deletions, filters ignored paths and matches index spelling", async () => {
    const cwd = await repo();
    mkdirSync(join(cwd, "Src"));
    writeFileSync(join(cwd, "Src", "Old.txt"), "renamed\n");
    writeFileSync(join(cwd, "Src", "gone.txt"), "untracked at claim\n");
    writeFileSync(join(cwd, "outside1.txt"), "baseline\n");
    const base = await captureCheckpoint(cwd);
    renameSync(join(cwd, "Src", "Old.txt"), join(cwd, "Src", "new.txt"));
    rmSync(join(cwd, "Src", "gone.txt"));
    writeFileSync(join(cwd, "Src", "ignored.txt"), "ignored inside\n");
    writeFileSync(join(cwd, "ignored.txt"), "ignored outside\n");
    writeFileSync(join(cwd, "outside[1].txt"), "literal\n");
    writeFileSync(join(cwd, "outside1.txt"), "unrelated\n");
    const rev = await captureScoped(join(cwd, "Src"), base, [".", "../src/OLD.txt", "../ignored.txt", "../outside[1].txt", "created-and-deleted"]);
    expect(rev.files).toEqual(["Src/Old.txt", "Src/created-and-deleted", "Src/gone.txt", "Src/new.txt", "outside[1].txt"]);
    expect(rev.directories).toEqual({ Src: ["Src/Old.txt", "Src/gone.txt", "Src/new.txt"] });
    expect(rev.ignored).toEqual(["Src/ignored.txt", "ignored.txt"]);
    expect((await diffCommits(cwd, base, rev.commit)).map(c => [basename(c.path), c.movePath && basename(c.movePath), c.kind])).toEqual(
      expect.arrayContaining([["Old.txt", "new.txt", "update"], ["gone.txt", null, "delete"], ["outside[1].txt", null, "add"]]));
    expect(await git(cwd, ["show", rev.commit + ":outside1.txt"])).toBe("baseline\n");
    if (process.platform === "win32") {
      const untracked = await captureScoped(cwd, base, ["src/NEW.TXT"]);
      expect(untracked.files).toEqual(["Src/new.txt"]);
    }
    rmSync(join(cwd, "Src"), { recursive: true });
    expect((await captureScoped(cwd, base, ["sRc"])).files).toEqual(["Src/Old.txt", "Src/gone.txt"]);
  });

  it("refuses paths outside the worktree, including a path through a directory link, before pinning", async () => {
    const cwd = await repo(), outside = tempDir();
    symlinkSync(outside, join(cwd, "link"), "junction");
    for (const path of ["../outside", outside, "link", "link/absent", ".git/config"]) {
      await expect(captureScoped(cwd, "HEAD", ["a.txt", path], "refs/terret/team/t/rev/rejected")).rejects.toThrow(/outside|link|metadata/i);
    }
    expect(await git(cwd, ["for-each-ref", "refs/terret/team/"])).toBe("");
  });

  it("lists both sides of directory/file replacements and refuses an implicit out-of-scope deletion", async () => {
    const cwd = await repo();
    mkdirSync(join(cwd, "dir"));
    writeFileSync(join(cwd, "dir", "old"), "old");
    const baseline = await captureCheckpoint(cwd);
    rmSync(join(cwd, "dir"), { recursive: true });
    writeFileSync(join(cwd, "dir"), "replacement");
    const first = await captureScoped(cwd, baseline, ["dir"]);
    expect(first.files).toEqual(["dir", "dir/old"]);
    rmSync(join(cwd, "dir"));
    mkdirSync(join(cwd, "dir"));
    writeFileSync(join(cwd, "dir", "next"), "next");
    await expect(captureScoped(cwd, first.commit, ["dir/next"])).rejects.toThrow(/scope must also include dir/);
    const second = await captureScoped(cwd, first.commit, ["dir"]);
    expect(second.files).toEqual(["dir", "dir/next"]);
  });

  it("removes hundreds of loose and packed refs in one update-ref process", async () => {
    const cwd = await repo();
    const names = Array.from({ length: 400 }, (_, i) => `refs/terret/drop/t${i}/before`);
    await git(cwd, ["update-ref", "--stdin"], { input: names.map(ref => `create ${ref} HEAD\n`).join("") });
    await git(cwd, ["pack-refs", "--all"]);
    await git(cwd, ["update-ref", "refs/terret/drop/loose/after", "HEAD"]);
    await git(cwd, ["update-ref", "refs/terret/drop-other/keep", "HEAD"]);
    const lock = join(cwd, ".git", "refs", "terret", "drop", "loose", "after.lock");
    writeFileSync(lock, "");
    await expect(deleteRefs(cwd, [names[0]!, "refs/terret/drop/loose/after"])).rejects.toThrow(/lock/i);
    expect((await git(cwd, ["show-ref", "--verify", names[0]!])).trim()).toBeTruthy();
    rmSync(lock);
    const trace = join(tempDir(), "trace.json");
    vi.stubEnv("GIT_TRACE2_EVENT", trace);
    try {
      expect(await deleteRefs(cwd, "refs/terret/drop/")).toBe(401);
    } finally {
      vi.unstubAllEnvs();
    }
    const starts = readFileSync(trace, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line))
      .filter(event => event.event === "start" && event.argv.includes("update-ref"));
    expect(starts).toHaveLength(1);
    expect(starts[0].argv).toContain("--stdin");
    expect((await git(cwd, ["for-each-ref", "--format=%(refname)", "refs/terret/"])).trim()).toBe("refs/terret/drop-other/keep");
  });

  it("captures actual working files across staging, ignored paths, index flags and a missing index", async () => {
    const cwd = await repo();
    const { gitDir, head } = (await repoInfo(cwd))!;
    const index = join(gitDir, "index");
    const scratch = join(gitDir, "reference-index");
    const env = { GIT_INDEX_FILE: scratch };
    async function compare(forceStaged = false) {
      const staged = existsSync(index) ? readFileSync(index) : null;
      await git(cwd, ["read-tree", head!], { env });
      await git(cwd, ["add", "-A", "--", "."], { env });
      if (forceStaged) await git(cwd, ["add", "-f", "--", "ignored.txt"], { env });
      const expected = await git(cwd, ["write-tree"], { env });
      rmSync(scratch);
      const actual = await captureCheckpoint(cwd);
      expect(await git(cwd, ["rev-parse", actual + "^{tree}"])).toBe(expected);
      expect(existsSync(index) ? readFileSync(index) : null).toEqual(staged);
    }
    writeFileSync(join(cwd, "a.txt"), "staged\n");
    await git(cwd, ["add", "a.txt"]);
    writeFileSync(join(cwd, "a.txt"), "unstaged\n");
    writeFileSync(join(cwd, "ignored.txt"), "force-staged ignored path\n");
    await git(cwd, ["add", "-f", "ignored.txt"]);
    writeFileSync(join(cwd, "ignored.txt"), "working copy of force-staged path\n");
    expect((await diffUncommitted(cwd)).files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: join(cwd, "ignored.txt"), diff: expect.stringContaining("+working copy of force-staged path") }),
    ]));
    writeFileSync(join(cwd, "new.txt"), "untracked\n");
    await compare(true);
    await git(cwd, ["rm", "--cached", "-f", "a.txt"]);
    writeFileSync(join(cwd, ".gitignore"), "a.txt\nignored.txt\n");
    await compare(true);
    await git(cwd, ["read-tree", head!]);
    await git(cwd, ["update-index", "--assume-unchanged", "a.txt"]);
    await compare();
    await git(cwd, ["update-index", "--no-assume-unchanged", "a.txt"]);
    await git(cwd, ["update-index", "--skip-worktree", "a.txt"]);
    await compare();
    rmSync(index);
    await compare();
  });

  it("captures a timestamp-preserving rewrite even when the index reports the file clean", async () => {
    const cwd = await repo(false);
    await git(cwd, ["config", "core.trustctime", "false"]);
    const path = join(cwd, "generated.txt");
    writeFileSync(path, "first\n");
    utimesSync(path, 1700000000, 1700000000);
    await git(cwd, ["add", "-A"]);
    await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "fixture"]);
    const gitDir = (await repoInfo(cwd))!.gitDir;
    async function copiedIndexTree() {
      const index = join(gitDir, "copied-index");
      cpSync(join(gitDir, "index"), index, { preserveTimestamps: true });
      const env = { GIT_INDEX_FILE: index };
      await git(cwd, ["read-tree", "--reset", "-i", "HEAD"], { env });
      await git(cwd, ["add", "-A", "--", "."], { env });
      return git(cwd, ["write-tree"], { env });
    }
    const cleanTree = await git(cwd, ["rev-parse", "HEAD^{tree}"]);
    expect(await copiedIndexTree()).toBe(cleanTree);
    writeFileSync(path, "other\n");
    utimesSync(path, 1700000000, 1700000000);
    expect(await git(cwd, ["diff-files", "--name-only"])).toBe("");
    expect(await copiedIndexTree()).toBe(cleanTree);
    const commit = await captureCheckpoint(cwd);
    expect(await git(cwd, ["rev-parse", commit + "^{tree}"])).not.toBe(cleanTree);
    expect(await git(cwd, ["show", commit + ":generated.txt"])).toBe("other\n");
  });

  it("reports repository info, or null outside a repo", async () => {
    const d = await repo();
    const info = await repoInfo(d);
    expect(info).toMatchObject({ branch: "main" });
    expect(info!.head).toMatch(/^[0-9a-f]{40}$/);
    expect(await repoInfo(tempDir())).toBeNull();
  });

  it("checkpoints the working tree without touching the user's index", async () => {
    const d = await repo();
    writeFileSync(join(d, "a.txt"), "one\nTWO\n");
    writeFileSync(join(d, "new.txt"), "fresh\n");
    writeFileSync(join(d, "ignored.txt"), "secret\n");
    await git(d, ["add", "a.txt"]); // user staged something
    const stagedBefore = await git(d, ["diff", "--cached", "--name-only"]);

    const before = (await repoInfo(d))!.head!;
    const cp = await captureCheckpoint(d, "refs/terret/test/after");
    expect(await git(d, ["diff", "--cached", "--name-only"])).toBe(stagedBefore);
    expect((await git(d, ["rev-parse", "refs/terret/test/after"])).trim()).toBe(cp);

    const changes = await diffCommits(d, before, cp);
    const byName = Object.fromEntries(changes.map((c) => [basename(c.path), c]));
    expect(Object.keys(byName).sort()).toEqual(["a.txt", "new.txt"]);
    expect(byName["a.txt"]).toMatchObject({ kind: "update" });
    expect(byName["a.txt"]!.diff).toContain("-two\n+TWO");
    expect(byName["new.txt"]).toMatchObject({ kind: "add" });
    expect(byName["a.txt"]!.path).toBe(join(d, "a.txt"));
  });

  it("diffs two checkpoints (a turn), including deletes and renames", async () => {
    const d = await repo();
    writeFileSync(join(d, "b.txt"), "line 1\nline 2\nline 3\nline 4\n");
    const t0 = await captureCheckpoint(d);
    rmSync(join(d, "a.txt"));
    await git(d, ["mv", "-f", "b.txt", "c.txt"]).catch(() => {});
    if (existsSync(join(d, "b.txt"))) {
      writeFileSync(join(d, "c.txt"), readFileSync(join(d, "b.txt")));
      rmSync(join(d, "b.txt"));
    }
    const t1 = await captureCheckpoint(d);
    const changes = await diffCommits(d, t0, t1);
    expect(changes.find((c) => c.kind === "delete")?.path).toBe(join(d, "a.txt"));
    expect(changes.find((c) => c.movePath)).toMatchObject({ path: join(d, "b.txt"), movePath: join(d, "c.txt") });
  });

  it.each(["sha1", "sha256"])("previews and commits the first changes in a %s repository", async format => {
    const d = tempDir();
    await git(d, ["init", "-q", "-b", "main", "--object-format=" + format]);
    await git(d, ["config", "user.name", "Reviewer"]);
    await git(d, ["config", "user.email", "reviewer@example.test"]);
    writeFileSync(join(d, ".gitignore"), "ignored.txt\n");
    writeFileSync(join(d, "a.txt"), "hello\n");
    const changes = (await diffUncommitted(d)).files;
    expect(changes.map((c) => basename(c.path)).sort()).toEqual([".gitignore", "a.txt"]);
    const cp = await captureCheckpoint(d);
    expect(await diffCommits(d, await emptyTree(d), cp)).toHaveLength(2);
    const receipt = await commitFiles(d, ["a.txt"], "First commit", { branch: "main", head: null });
    expect(receipt.paths).toEqual([join(d, "a.txt")]);
    expect(await committedDiff(d, receipt.commit)).toEqual({ files: changes.filter(f => basename(f.path) === "a.txt"), truncated: false });
  });

  it("uses the observed HEAD even if the checkout advances before the comparison", async () => {
    const cwd = await repo();
    const info = (await repoInfo(cwd))!;
    writeFileSync(join(cwd, "a.txt"), "new head\n");
    await git(cwd, ["add", "a.txt"]);
    await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "advance"]);
    expect((await diffUncommitted(cwd)).files).toEqual([]);
    expect((await diffUncommitted(cwd, info)).files).toEqual([
      expect.objectContaining({ path: join(cwd, "a.txt"), diff: expect.stringContaining("+new head") }),
    ]);
  });

  it("reads patch text only for displayed paths, including when a file becomes a directory", async () => {
    const cwd = await repo();
    await git(cwd, ["config", "diff.hidden.textconv", "false"]);
    writeFileSync(join(cwd, ".gitattributes"), "z.txt/hidden.txt diff=hidden\n");
    writeFileSync(join(cwd, "z.txt"), "file replaced with directory\n");
    await git(cwd, ["add", "-A"]);
    await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "before"]);
    for (let i = 0; i < 299; i++) writeFileSync(join(cwd, `a[${i}].txt`), "visible change\n");
    rmSync(join(cwd, "z.txt"));
    mkdirSync(join(cwd, "z.txt"));
    writeFileSync(join(cwd, "z.txt", "hidden.txt"), "undisplayed change\n");
    await git(cwd, ["add", "-A"]);
    await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "after"]);
    const commit = (await repoInfo(cwd))!.head!;
    await expect(diffCommits(cwd, commit + "^", commit)).rejects.toThrow();
    const { files, truncated } = await committedDiff(cwd, commit);
    expect(truncated).toBe(true);
    expect(files).toHaveLength(300);
    expect(files.find(f => basename(f.path) === "a[1].txt")?.diff).toContain("+visible change");
    expect(files.at(-1)).toMatchObject({ path: join(cwd, "z.txt"), kind: "delete", diff: expect.stringContaining("-file replaced with directory") });
    const filtered = await diffPreview(cwd, commit + "^", commit, undefined, undefined, file => basename(file.path) === "a[1].txt");
    expect(filtered).toEqual({ truncated: false, files: [files.find(file => basename(file.path) === "a[1].txt")] });
  });

  it("returns an empty Git listing and surfaces a broken repository index", async () => {
    const cwd = await repo();
    const folder = join(cwd, "folder");
    mkdirSync(folder);
    writeFileSync(join(folder, "ignored.txt"), "ignored");
    expect(await listProjectPaths(folder)).toEqual([]);
    expect(await listProjectPaths(tempDir())).toBeNull();
    writeFileSync(join(cwd, ".git", "index"), "invalid index");
    await expect(listProjectPaths(folder)).rejects.toThrow(/index/i);
  });

  it("counts staged renames, tracked edits, untracked and ignored files before worktree removal", async () => {
    const d = await repo(), wt = join(tempDir(), "wt");
    await addWorktree(d, wt, "preview");
    expect(await worktreeChanges(wt)).toMatchObject({ count: 0, ignored: [] });
    await git(wt, ["mv", "a.txt", "two words"]);
    writeFileSync(join(wt, ".gitignore"), ".env\ncache/\n");
    mkdirSync(join(wt, "cache"));
    for (const path of [".env", "cache/local", "cache/data", "new file"]) writeFileSync(join(wt, path), "local");
    expect(await worktreeChanges(wt)).toMatchObject({ count: 6, ignored: [".env", "cache/data", "cache/local"] });
    await expect(removeWorktree(d, wt)).rejects.toThrow();
    expect(existsSync(join(wt, ".env"))).toBe(true);
  });

  it("declines to authorize removal when Git hides tracked changes", async () => {
    const d = await repo(), cwd = join(tempDir(), "wt");
    await addWorktree(d, cwd, "flagged");
    await git(cwd, ["update-index", "--assume-unchanged", "a.txt"]);
    writeFileSync(join(cwd, "a.txt"), "local edit");
    await expect(worktreeChanges(cwd)).rejects.toThrow("cannot list all changes");
  });

  it("creates and removes worktrees on their own branch", async () => {
    const d = await repo();
    const wt = join(tempDir(), "wt");
    await addWorktree(d, wt, "terret/test-1");
    // core.autocrlf may convert line endings on checkout.
    expect(readFileSync(join(wt, "a.txt"), "utf8").replace(/\r\n/g, "\n")).toBe("one\ntwo\n");
    expect((await repoInfo(wt))!.branch).toBe("terret/test-1");
    await removeWorktree(d, wt, { deleteBranch: "terret/test-1" });
    expect(existsSync(wt)).toBe(false);
    // Finishing an interrupted removal: git forgot it, an empty folder remains.
    await addWorktree(d, wt, "terret/test-2");
    await git(d, ["worktree", "remove", "--force", wt]);
    mkdirSync(wt);
    await removeWorktree(d, wt);
    expect(existsSync(wt)).toBe(false);
    expect((await git(d, ["branch", "--list", "terret/test-1"])).trim()).toBe("");
  });
});
