import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { captureCheckpoint, captureScoped } from "@terret/git";
import { git } from "../../../packages/git/src/git.ts";
import { expect, it } from "vitest";
import { checkpointPaths, restoreFromCheckpoint } from "../src/restore-checkpoint.ts";
import { draft, folder, setup } from "./fabric-fixture.ts";

async function fixture() {
  const cwd = folder();
  await git(cwd, ["init", "-q", "-b", "main"]);
  const base = { commit: await captureCheckpoint(cwd), at: 100 };
  const { sessions, repos, project } = setup(cwd);
  for (const id of ["me", "other", "elsewhere"]) {
    repos.sessions.insertSession({ id, projectId: project.id, cwd: id === "elsewhere" ? folder() : cwd, title: id, harness: "fake", nativeId: null,
      settings: draft, archived: false, worktree: null, usage: null, createdAt: 1, updatedAt: 1 });
    repos.teams.insertTeamMember({ sessionId: id, teamId: "team", displayName: id, held: false, joinedAt: 1 });
  }
  function turn(session: string, id: string, start: number, end: number, files: string[], unknown = false) {
    repos.checkpoints.setCheckpointBefore(session, id, base.commit, start);
    repos.checkpoints.setCheckpointEnded(session, id, end);
    repos.checkpoints.setCheckpointAfter(session, id, base.commit, files.map(path => ({ path: join(cwd, path), movePath: null })), unknown);
  }
  function edit(session: string, turnId: string, at: number, ...paths: string[]) {
    repos.checkpoints.recordTeamEdits(session, turnId, "edit-" + at, paths.map(p => join(cwd, p)), at);
  }
  return { cwd, base, repos, revisions: sessions.revisions, turn, edit };
}

it("pins the echo-bound claiming or assignment turn, falls back to the preceding after, and inherits the reviewed parent", async () => {
  const { cwd, repos, revisions, base } = await fixture();
  const claim = { kind: "claim", sessionId: "me", turnId: "now" } as const;
  expect(await revisions.baseline(cwd, "team", "task", claim)).toBeNull();
  await revisions.captureJoin(cwd, repos.teams.getTeamMember("me")!);
  const earlier = await captureScoped(cwd, base.commit, []);
  repos.checkpoints.setCheckpointBefore("me", "prior", base.commit, 1);
  repos.checkpoints.setCheckpointEnded("me", "prior", 10);
  repos.checkpoints.setCheckpointAfter("me", "prior", earlier.commit, []);
  repos.checkpoints.setCheckpointBefore("me", "incomplete", base.commit, 50);
  repos.checkpoints.setCheckpointBefore("me", "now", base.commit, 100, true);
  const fallback = { commit: earlier.commit, at: 10 };
  // Ordinary private turns can have pre-send receipts without a team echo.
  expect(await revisions.baseline(cwd, "team", "task", claim)).toEqual(fallback);
  repos.queue.insertQueueItem({ id: "q", sessionId: "me", origin: "fabric", mode: "queue", operation: "send", sender: null,
    input: [{ type: "text", text: "notice" }], clientMessageId: "notice", turnId: "now", state: "folded", createdAt: 1, updatedAt: 1 });
  expect(await revisions.baseline(cwd, "team", "task", claim)).toEqual(fallback);
  repos.queue.updateQueueItem("q", { state: "dispatched" });
  expect(await revisions.baseline(cwd, "team", "task", claim)).toEqual(fallback);
  repos.queue.updateQueueItem("q", { state: "bound" });
  expect(await revisions.baseline(cwd, "team", "task", claim)).toEqual(base);
  expect((await git(cwd, ["rev-parse", "refs/terret/team/team/base/task"])).trim()).toBe(base.commit);
  expect(await revisions.baseline(cwd, "team", "task", { ...claim, kind: "assignment" })).toEqual(base);
  repos.checkpoints.setCheckpointBefore("me", "now", "f".repeat(40), 100, true);
  expect(await revisions.baseline(cwd, "team", "task", claim)).toEqual(fallback);
  repos.checkpoints.setCheckpointBefore("me", "now", base.commit, 100, false);
  expect(await revisions.baseline(cwd, "team", "task", { ...claim, kind: "assignment" })).toEqual(fallback);
  expect(await revisions.baseline(cwd, "team", "task", { ...claim, kind: "assignment", turnId: "failed-capture", startedAt: 80 })).toEqual(fallback);
  const child = await revisions.baseline(cwd, "team", "child", { kind: "corrective", lastReviewed: fallback });
  expect(child).toEqual(fallback);
  expect((await git(cwd, ["rev-parse", "refs/terret/team/team/base/child"])).trim()).toBe(earlier.commit);
  expect(await revisions.baseline(cwd, "team", "task", { kind: "corrective", lastReviewed: null })).toBeNull();
  expect(await revisions.baseline(folder(), "team", "text-only", claim)).toBeNull();
});

it("uses interval-specific edit evidence in both directions across concurrent turns", async () => {
  const { cwd, base, revisions, turn, edit, repos } = await fixture();
  mkdirSync(join(cwd, "src"));
  writeFileSync(join(cwd, "src", "declared.ts"), "current");
  turn("me", "planning", 20, 50, ["src/declared.ts"]);
  turn("me", "work", 90, 190, ["own.ts", "other.ts", "shell.ts", "shared.ts", "later.ts"]);
  turn("other", "early", 65, 99, ["outside-parent.ts", "inside-parent.ts"]);
  turn("other", "concurrent", 110, 170, ["own.ts", "shell-overlap.ts", "shared.ts", "src/declared.ts"], true);
  turn("other", "separate", 180, 200, ["src/declared.ts"]);
  edit("me", "work", 130, "own.ts", "src/declared.ts", "shared.ts");
  edit("other", "concurrent", 150, "other.ts", "shared.ts");
  edit("other", "separate", 195, "later.ts"); // after my interval, keep my suggestion
  edit("other", "early", 95, "old.ts");
  edit("elsewhere", "unrelated", 140, "shell.ts", "src/declared.ts");
  repos.checkpoints.markDiscarded("other", ["concurrent"]);
  const submission = {
    sessionId: "me", turnId: "work", claimedAt: 120, declared: ["src", "old.ts", "shell-overlap.ts", "outside-parent.ts", "inside-parent.ts"],
    parent: { claimedAt: 80, files: ["inside-parent.ts", "old.ts"] },
  };
  const expected = {
    files: ["inside-parent.ts", "old.ts", "outside-parent.ts", "own.ts", "shared.ts", "shell-overlap.ts", "src/declared.ts"],
    undeclared: ["own.ts", "shared.ts"], suggestions: ["later.ts", "shell.ts"],
    overlaps: {
      certain: [{ sessionId: "other", path: "shared.ts" }],
      possible: ["outside-parent.ts", "shell-overlap.ts", "src/declared.ts"].map(path => ({ sessionId: "other", path })),
      unknown: [{ sessionId: "other", turnId: "concurrent" }],
    },
  };
  const revision = await revisions.snapshot(cwd, "team", "sub", base, submission);
  expect(revision).toMatchObject({ ...expected, beforeClaim: ["src/declared.ts"] });
  expect((await git(cwd, ["rev-parse", "refs/terret/team/team/rev/sub"])).trim()).toBe(revision!.revisionId);
});

it("suggests shell edits made in the still-running submitting turn", async () => {
  const { cwd, repos, base, revisions, edit } = await fixture();
  writeFileSync(join(cwd, "unchanged.txt"), "leave alone");
  writeFileSync(join(cwd, "changed.txt"), "before");
  repos.checkpoints.setCheckpointBefore("me", "now", await captureCheckpoint(cwd), 125);
  writeFileSync(join(cwd, "changed.txt"), "later");
  writeFileSync(join(cwd, "shell.txt"), "possibly mine");
  writeFileSync(join(cwd, "editor.txt"), "other");
  edit("other", "also-running", 140, "editor.txt");
  expect(await revisions.snapshot(cwd, "team", "running", base, { sessionId: "me", turnId: "now", claimedAt: 130, declared: [] }))
    .toMatchObject({ files: [], suggestions: ["changed.txt", "shell.txt"] });
});

it("reports out-of-scope changes at the start of a review", async () => {
  const { cwd, base, revisions, repos } = await fixture();
  writeFileSync(join(cwd, "parent.txt"), "original\n");
  const parent = await captureScoped(cwd, base.commit, ["parent.txt"]);
  writeFileSync(join(cwd, "fix.txt"), "correction\n");
  const child = await captureScoped(cwd, parent.commit, ["fix.txt"]);
  writeFileSync(join(cwd, "outside.txt"), "unreviewed dependency\n");
  const before = await captureCheckpoint(cwd);
  repos.checkpoints.setCheckpointBefore("other", "review", before);
  writeFileSync(join(cwd, "after-review-start.txt"), "later\n");
  expect(await revisions.checksState(cwd, "other", "review", child.commit, ["parent.txt", "fix.txt"])).toEqual({ before, files: ["outside.txt"] });
  expect(await revisions.checksState(cwd, "other", "missing", child.commit, [])).toBeNull();
});

it("takes a fresh task revision over the union of the chunks' files", async () => {
  const { cwd, base, revisions } = await fixture();
  mkdirSync(join(cwd, "sub"));
  writeFileSync(join(cwd, "early.txt"), "first chunk\n");
  const one = await captureScoped(cwd, base.commit, ["early.txt"]);
  writeFileSync(join(cwd, "sub", "later.txt"), "last chunk\n");
  const two = await captureScoped(cwd, base.commit, ["sub/later.txt"]);
  writeFileSync(join(cwd, "early.txt"), "at last submission\n");
  writeFileSync(join(cwd, "unrelated.txt"), "outside\n");
  const task = await revisions.snapshotTask(join(cwd, "sub"), "team", "combined", base, [one, two], {
    sessionId: "author", turnId: "turn", declared: [], claimedAt: base.at,
  });
  expect(task?.files).toEqual(["early.txt", "sub/later.txt"]);
  expect(await git(cwd, ["show", "refs/terret/team/team/rev/combined:early.txt"])).toBe("at last submission\n");
});

it("keeps restore inside a nested project and protects unselected files blocking a checkout", async () => {
  const { cwd, repos } = await fixture();
  const project = join(cwd, "project");
  const path = join(project, "dir", "file");
  mkdirSync(join(project, "dir"), { recursive: true });
  writeFileSync(path, "before");
  writeFileSync(join(cwd, "sibling"), "outside");
  const before = await captureCheckpoint(cwd);
  repos.checkpoints.setCheckpointBefore("me", "turn", before);
  writeFileSync(path, "during");
  await restoreFromCheckpoint(repos, project, "me", "turn", ["dir/file"]);
  expect(readFileSync(path, "utf8")).toBe("before");
  writeFileSync(path, "after");
  writeFileSync(join(cwd, "sibling"), "also changed");
  repos.checkpoints.setCheckpointAfter("me", "turn", await captureCheckpoint(cwd), []);
  expect(await checkpointPaths(repos, project, "me", "turn")).toEqual(["dir/file"]);
  await expect(restoreFromCheckpoint(repos, project, "me", "turn", ["../sibling"])).rejects.toThrow(/outside/);
  rmSync(join(project, "dir"), { recursive: true });
  writeFileSync(join(project, "dir"), "unrelated later work");
  await expect(restoreFromCheckpoint(repos, project, "me", "turn", ["dir/file"])).rejects.toThrow(/unselected/);
  expect(readFileSync(join(project, "dir"), "utf8")).toBe("unrelated later work");
});
