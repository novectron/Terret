import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createPullRequest, git, pullRequestInfo, remoteFailure, remoteStatus, syncBranch, GitError } from "../src/index.ts";
import { githubRepository } from "../src/remote.ts";
import * as commands from "../src/git.ts";

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "terret-remote-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const a = join(root, "a"), b = join(root, "b"), remote = join(root, "remote.git");
  await git(root, ["init", "--bare", "-b", "main", remote]);
  await git(root, ["init", "-b", "main", a]);
  await git(a, ["remote", "add", "origin", remote]);
  async function commit(cwd: string, file: string) {
    writeFileSync(join(cwd, file), "new");
    await git(cwd, ["add", file]);
    await git(cwd, ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-m", file]);
  }
  await commit(a, "first");
  async function checkout() {
    const s = (await remoteStatus(a))!;
    return { branch: s.branch!, head: s.head!, destination: s.destination!, targetId: s.targetId!, remote: s.remote!, sessionId: "a" };
  }
  return { root, a, b, remote, commit, checkout };
}

it("publishes only the reviewed branch, tracks it and fast-forwards a clean checkout", async () => {
  const { root, a, b, remote, commit, checkout } = await fixture();
  const initial = await checkout();
  await git(a, ["update-ref", "refs/terret/private", initial.head]);
  const idle = vi.fn();
  expect(await syncBranch(a, "push", initial, idle)).toMatchObject({ tracks: true, published: true });
  expect((await git(remote, ["for-each-ref", "--format=%(refname)"])).trim()).toBe("refs/heads/main");
  await git(root, ["clone", remote, b]);
  await commit(b, "second");
  await git(b, ["push"]);
  expect((await syncBranch(a, "fetch", initial, idle)).behind).toBe(1);
  writeFileSync(join(a, "dirty"), "mine");
  await expect(syncBranch(a, "pull", initial, idle)).rejects.toThrow(/untracked/);
  rmSync(join(a, "dirty"));
  expect(await syncBranch(a, "pull", initial, idle)).toMatchObject({ ahead: 0, behind: 0 });
  await expect(syncBranch(a, "push", initial, idle)).rejects.toThrow(/changed/);
  await commit(b, "third");
  await git(b, ["push"]);
  await commit(a, "fourth");
  const diverged = await checkout();
  await expect(syncBranch(a, "pull", diverged, idle).catch(e => { throw remoteFailure(e); })).rejects.toThrow(/diverged/);
  expect(await checkout()).toEqual(diverged);
  await git(a, ["checkout", "--detach"]);
  expect((await remoteStatus(a))?.branch).toBeNull();
});

it("rejects changed remotes, busy peers, and ignored files that a pull would overwrite", async () => {
  const { root, a, b, remote, commit, checkout } = await fixture();
  const initial = await checkout();
  await expect(syncBranch(a, "push", initial, () => { throw new Error("busy"); })).rejects.toThrow("busy");
  await git(a, ["remote", "set-url", "origin", join(root, "other.git")]);
  await expect(syncBranch(a, "push", initial, () => {})).rejects.toThrow(/changed/);
  await git(a, ["remote", "set-url", "origin", remote]);
  await syncBranch(a, "push", initial, () => {});
  await git(root, ["clone", remote, b]);
  await commit(b, "local.log");
  await git(b, ["push"]);
  writeFileSync(join(a, ".git", "info", "exclude"), "local.log\n");
  writeFileSync(join(a, "local.log"), "original");
  await expect(syncBranch(a, "pull", initial, () => {})).rejects.toThrow(/overwrit/i);
  expect((await remoteStatus(a))?.head).toBe(initial.head);
});

it("prepares a same-repository draft and returns the existing pull request without creating a duplicate", async () => {
  const { a, checkout, commit } = await fixture();
  const repository = "https://github.com/example/project";
  mkdirSync(join(a, ".github"));
  await commit(a, ".github/pull_request_template.md");
  await git(a, ["remote", "set-url", "origin", "git@github.com:example/project.git"]);
  const ref = await checkout();
  const url = repository + "/pull/7";
  const run = vi.fn(async (_cwd: string, args: string[]) => args[0] === "repo" ?
    JSON.stringify({ defaultBranchRef: { name: "stable" } }) : "[]");
  const info = await pullRequestInfo(a, ref, run);
  expect(info).toMatchObject({ base: "stable", body: "new", repository, existing: null });
  const original = commands.git;
  const lookup = vi.spyOn(commands, "git").mockImplementation((cwd, args, options) =>
    args[0] === "ls-remote" ? Promise.resolve(ref.head + "\trefs/heads/main\n") : original(cwd, args, options));
  onTestFinished(() => lookup.mockRestore());
  run.mockResolvedValueOnce("[]").mockResolvedValueOnce(url);
  expect(await createPullRequest(a, { ...ref, ...info, draft: true }, run)).toEqual({ url, number: 7 });
  expect(run).toHaveBeenCalledWith(a, ["pr", "create", "--repo", repository, "--head", "main", "--base", "stable",
    "--title", info.title, "--body-file", "-", "--draft"], info.body);
  run.mockResolvedValue(JSON.stringify([{ url, isCrossRepository: false, headRefName: "main" }]));
  expect(await createPullRequest(a, { ...ref, ...info, draft: true }, run)).toEqual({ url, number: 7 });
  expect(run.mock.calls.filter(([, args]) => args[1] === "create")).toHaveLength(1);
  run.mockResolvedValue(JSON.stringify([{ url: "https://example.com", isCrossRepository: false, headRefName: "main" }]));
  await expect(createPullRequest(a, { ...ref, ...info, draft: true }, run)).rejects.toThrow(/confirm/);
  expect(githubRepository("https://github.com/example/project.git")).toBe(repository);
  expect(githubRepository("https://example.com/example/project.git")).toBeNull();
  expect(String(remoteFailure(new GitError(["fetch"], "private remote details")))).not.toContain("private remote");
});
