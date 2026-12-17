import { join } from "node:path";
import { addWorktree, repoInfo } from "@terret/git";
import { git } from "../../../packages/git/src/git.ts";
import { expect, it, vi } from "vitest";
import { folder } from "./fabric-fixture.ts";
import { isolateGit } from "./git-isolation.ts";

it("stops Git discovery at the test boundary and keeps new refs in the fixture's own repository", async () => {
  const cwd = folder();
  expect(await repoInfo(cwd)).toBeNull();
  await git(cwd, ["init", "-q"]);
  expect((await repoInfo(cwd))?.commonDir).toBe(join(cwd, ".git"));
  await git(cwd, ["-c", "user.name=test", "-c", "user.email=test@test", "commit", "--allow-empty", "-qm", "test"]);
  await git(cwd, ["update-ref", "refs/terret/test", "HEAD"]);
  expect(await git(cwd, ["show-ref", "refs/terret/test"])).toContain("refs/terret/test");
});

it("blocks checkpoint refs and branches from a linked checkout even when its Git directory and temp path are inherited", async () => {
  const source = folder(), linked = join(folder(), "linked");
  await git(source, ["init", "-q", "-b", "main"]);
  await git(source, ["-c", "user.name=test", "-c", "user.email=test@test", "commit", "--allow-empty", "-qm", "source"]);
  await addWorktree(source, linked, "feature");
  await git(source, ["config", "core.hooksPath", ".custom-hooks"]);
  for (const key of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(key, linked);
  vi.stubEnv("GIT_DIR", join(source, ".git"));
  const restore = isolateGit(linked);
  try {
    expect(await repoInfo(folder())).toBeNull();
    for (const cwd of [source, linked]) {
      await expect(git(cwd, ["update-ref", "refs/terret/probe", "HEAD"])).rejects.toThrow(/Tests cannot change source repository refs/);
      await expect(git(cwd, ["branch", "terret/probe"])).rejects.toThrow(/Tests cannot change source repository refs/);
    }
    expect(await git(source, ["for-each-ref", "refs/terret", "refs/heads/terret"])).toBe("");
  } finally {
    restore();
    vi.unstubAllEnvs();
  }
});
