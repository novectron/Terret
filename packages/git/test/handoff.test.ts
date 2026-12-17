import { afterEach, expect, it, vi } from "vitest";
import { closeSync, existsSync, mkdtempSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { addWorktree, handoffPreview, transferChanges } from "../src/index.ts";
import { git } from "../src/git.ts";

const faults = vi.hoisted(() => ({ rejectCopy: "", observeGit: undefined as ((cwd: string, args: string[]) => void) | undefined }));
vi.mock("../src/git.ts", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/git.ts")>();
  return { ...actual, git: (...args: Parameters<typeof actual.git>) => {
    faults.observeGit?.(args[0], args[1]);
    return actual.git(...args);
  } };
});
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, copyFile: async (...args: Parameters<typeof fs.copyFile>) => {
    if (faults.rejectCopy && args[1] === faults.rejectCopy) throw new Error("simulated disk full");
    return fs.copyFile(...args);
  } };
});

const roots: string[] = [];
afterEach(() => {
  faults.rejectCopy = "";
  faults.observeGit = undefined;
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
async function fixture(trackedEnv = false) {
  const dir = mkdtempSync(join(tmpdir(), "terret-handoff-"));
  roots.push(dir);
  const root = join(dir, "project"), target = join(dir, "worktree");
  mkdirSync(root);
  await git(root, ["init", "-q", "-b", "main"]);
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.test"];
  writeFileSync(join(root, ".gitignore"), ".env\ncache/\n");
  writeFileSync(join(root, "old"), "original");
  await git(root, ["add", "."]);
  if (trackedEnv) {
    writeFileSync(join(root, ".env"), "committed contents");
    await git(root, ["add", "-f", ".env"]);
  }
  await git(root, [...identity, "commit", "-qm", "base"]);
  if (trackedEnv) await git(root, ["rm", "--cached", ".env"]);
  await git(root, ["mv", "old", "renamed"]);
  writeFileSync(join(root, "renamed"), "unstaged");
  const binary = Buffer.from([255, 0, 128, 2, 13, 10]);
  writeFileSync(join(root, "binary"), binary);
  writeFileSync(join(root, "staged.bin"), binary);
  await git(root, ["add", "staged.bin"]);
  const stagedObject = await git(root, ["rev-parse", ":staged.bin"]);
  writeFileSync(join(root, "staged.bin"), Buffer.from([128, 0, 5]));
  writeFileSync(join(root, ".env"), "setup");
  mkdirSync(join(root, "cache"));
  writeFileSync(join(root, "cache", "ignored.bin"), binary);
  const preview = await handoffPreview(root);
  await addWorktree(root, target, "feature");
  const cleanup = { backup: join(dir, "backup"), owner: "fixture", checkBackup() {}, beforeCleanup() {}, retainBackup() {} };
  mkdirSync(cleanup.backup);
  return { root, target, binary, preview, stagedObject, cleanup };
}
const noop = async () => {};

it.each([true, false])("transfers rename, partial staging, binary, ignored setup and native setup (clean %s)", async clean => {
  const { root, target, binary, preview, stagedObject, cleanup } = await fixture();
  expect(preview.ignored).toEqual([".env", "cache/ignored.bin"]);
  await transferChanges(root, target, preview.fingerprint, clean ? cleanup : undefined,
    async () => { writeFileSync(join(target, "setup-result"), "done"); }, () => {}, { gitDir: preview.gitDir, branch: preview.sourceBranch });
  expect(await git(target, ["show", ":renamed"])).toBe("original");
  expect(readFileSync(join(target, "renamed"), "utf8")).toBe("unstaged");
  expect(existsSync(join(target, "old"))).toBe(false);
  expect(readFileSync(join(target, "binary"))).toEqual(binary);
  expect(readFileSync(join(target, "staged.bin"))).toEqual(Buffer.from([128, 0, 5]));
  expect(await git(target, ["rev-parse", ":staged.bin"])).toBe(stagedObject);
  for (const cwd of [target, root]) {
    expect(readFileSync(join(cwd, ".env"), "utf8")).toBe("setup");
    expect(readFileSync(join(cwd, "cache", "ignored.bin"))).toEqual(binary);
  }
  if (clean) {
    expect(await git(root, ["status", "--porcelain"])).toBe("");
    expect(readFileSync(join(root, "old"), "utf8")).toBe("original");
  } else expect((await handoffPreview(root)).fingerprint).toBe(preview.fingerprint);
});

it.each(["copy", "setup", "binding"])("preserves the original checkout and index on %s failure", async phase => {
  const { root, target, preview, cleanup } = await fixture();
  const index = readFileSync(join(root, ".git", "index"));
  if (phase === "copy") faults.rejectCopy = join(target, ".env");
  await expect(transferChanges(root, target, preview.fingerprint, cleanup,
    async () => { if (phase === "setup") writeFileSync(join(target, "binary"), "overwritten"); },
    () => { if (phase === "binding") throw new Error("database busy"); }, { gitDir: preview.gitDir, branch: preview.sourceBranch })).rejects.toThrow();
  expect(readFileSync(join(root, ".git", "index"))).toEqual(index);
  expect((await handoffPreview(root)).fingerprint).toBe(preview.fingerprint);
  expect(existsSync(join(root, ".git", "index.lock"))).toBe(false);
  if (phase === "copy") expect(existsSync(join(target, "renamed"))).toBe(true);
});

it("retains a write through an open source file during final verification", async () => {
  const { root, target, preview, cleanup } = await fixture();
  const commit = vi.fn();
  const original = join(root, "renamed");
  const fd = openSync(original, "r+");
  let wrote = false;
  faults.observeGit = (cwd, args) => {
    if (!wrote && cwd === target && args[0] === "ls-files" && !existsSync(original)) {
      writeSync(fd, "new edit", 0, "utf8");
      wrote = true;
    }
  };
  try { await transferChanges(root, target, preview.fingerprint, cleanup, noop, commit, { gitDir: preview.gitDir, branch: preview.sourceBranch }); }
  finally { closeSync(fd); }
  expect(wrote).toBe(true);
  expect(commit).toHaveBeenCalledOnce();
  expect((await handoffPreview(root)).count).toBe(0);
  expect(readFileSync(join(target, "renamed"), "utf8")).toBe("unstaged");
  const manifest = JSON.parse(readFileSync(join(cleanup.backup, "recovery.json"), "utf8"));
  const { saved } = manifest.files.find((file: { path: string }) => file.path === "renamed");
  expect(readFileSync(join(cleanup.backup, saved), "utf8")).toBe("new edit");
});

it("keeps a staged .env deletion and the ignored replacement separate", async () => {
  const { root, target, preview, cleanup } = await fixture(true);
  expect(preview.changed).toContain(".env");
  expect(preview.ignored).toContain(".env");
  await transferChanges(root, target, preview.fingerprint, cleanup, noop, () => {}, { gitDir: preview.gitDir, branch: preview.sourceBranch });
  for (const cwd of [root, target]) {
    expect(readFileSync(join(cwd, ".env"), "utf8")).toBe("setup");
    const rows = (await git(cwd, ["status", "--porcelain", "--ignored", "--", ".env"])).trimEnd().split(/\r?\n/);
    expect(rows).toEqual(["D  .env", "!! .env"]);
  }
});

it("keeps post-checkout setup output and refuses a merge in progress", async () => {
  const { root, target, preview, cleanup } = await fixture();
  const hooks = join(root, ".git", "hooks");
  await git(root, ["config", "core.hooksPath", hooks]);
  writeFileSync(join(hooks, "post-checkout"), "#!/bin/sh\necho setup > hook-output\n", { mode: 0o755 });
  const next = target + "-hook";
  await addWorktree(root, next, "hooked");
  await transferChanges(root, next, preview.fingerprint, cleanup, noop, () => {}, { gitDir: preview.gitDir, branch: preview.sourceBranch });
  expect(readFileSync(join(next, "hook-output"), "utf8").trim()).toBe("setup");
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.test"];
  await git(target, [...identity, "commit", "--allow-empty", "-qm", "other"]);
  await git(root, [...identity, "merge", "--no-ff", "--no-commit", "feature"]);
  await expect(handoffPreview(root)).rejects.toThrow(/operation in progress/);
});

it("refuses a same-size edit after preview and an initialized dirty submodule", async () => {
  const { root, target, preview, cleanup } = await fixture();
  writeFileSync(join(root, "renamed"), "replaced");
  await expect(transferChanges(root, target, preview.fingerprint, cleanup, noop, () => {}, { gitDir: preview.gitDir, branch: preview.sourceBranch })).rejects.toThrow(/changed/);
  await git(root, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", target, "child"]);
  writeFileSync(join(root, "child", "old"), "child edit");
  await expect(handoffPreview(root)).rejects.toThrow(/submodules/);
  expect(readFileSync(join(root, "child", "old"), "utf8")).toBe("child edit");
});
