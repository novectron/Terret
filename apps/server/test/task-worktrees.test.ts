import * as sessionTeam from "../src/session-team.ts";
import * as sessionOpsTranscript from "../src/session-transcript.ts";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { treeHash } from "@terret/git";
import { git } from "../../../packages/git/src/git.ts";
import type { TeamToolName } from "@terret/acf-agent";
import type { ParamsOf } from "@terret/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { assistant, result } from "../../../packages/harness-claude/test/fake-query.ts";
import { LocalTerminalProcesses, type CommandResult } from "../src/terminal-processes.ts";
import { fixture, mira, text, theo } from "./team-host-fixture.ts";

function write(folder: string, file: string, content: string) {
  const path = join(folder, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
async function setup(agents: ParamsOf<"team.create">["agents"] = [theo], workspace?: "shared" | "worktree", subdir?: string) {
  const f = await fixture(), cwd = f.project.path;
  await git(cwd, ["init", "-qb", "main"]);
  for (const [file, body] of [["root.txt", "root"], ["src/main.ts", "base"], ["tests/run.ts", "test"], ["docs/note", "unrelated"]] as const) write(cwd, file, body);
  if (subdir) write(cwd, subdir + "/src/main.ts", "nested base");
  await git(cwd, ["add", "."]);
  await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base"]);
  const head = (await git(cwd, ["rev-parse", "HEAD"])).trim();
  const project = subdir ? await f.client.request("project.add", { path: join(cwd, subdir) }) : f.project;
  const team = await f.client.request("team.create", { projectId: project.id, goal: "Ship", agents, defaultWorkspace: workspace });
  const teamId = team.id, owner = team.members[0]!.sessionId;
  const action = (action: ParamsOf<"team.workAction">["action"]) => f.client.request("team.workAction", { teamId, action });
  const claimReview = async (id: string, submissionId: string) => {
    expect(await action({ type: "claimReview", id, submissionId })).toEqual({ ok: true });
    const board = await f.client.request("team.get", { teamId });
    const review = board.tasks.find(t => t.id === id)!.reviews.find(r => r.reviewer === null && r.submissionId === submissionId && r.state === "claimed");
    return review!.id;
  };
  const board = () => f.client.request("team.get", { teamId });
  const task = async (id: string) => (await board()).tasks.find(t => t.id === id)!;
  const needs = () => f.client.request("needsYou.list", { teamId });
  const tools = (agent = owner) => f.server.teams.toolsFor(agent)!;
  async function call(name: TeamToolName, args: object, agent = owner) {
    let r = await tools(agent).call(name, args);
    if (r.isError && r.content.startsWith("unread_items:")) r = await tools(agent).call(name, args);
    if (r.isError) throw new Error(r.content);
    // A main-copy warning follows the JSON on its own line.
    return JSON.parse(r.content.split("\n")[0]!);
  }
  async function create(title: string, expectedPaths = ["src"], dependencies: string[] = []) {
    const d = await call("raise", { kind: "new_task", body: { title, expectedPaths, dependencies, acceptanceCriteria: ["Works"] } });
    return d.tasks[0] as string;
  }
  const claim = (id: string) => call("claim", { kind: "task", id });
  const assign = (id: string, agent = owner) => action({ type: "assign", kind: "task", id, expectedOwner: null, agent });
  const choose = (taskId: string, workspace: "shared" | "worktree" | null) => f.client.request("team.setWorkspace", { teamId, taskId, workspace });
  const merge = async (taskId: string, revision: string) => {
    const params = { teamId, taskId, revision };
    const { target } = await f.client.request("team.previewMerge", params);
    return f.client.request("team.mergeAcceptedRevision", { ...params, target });
  };
  const remove = (taskId: string) => f.client.request("team.removeWorktree", { teamId, taskId });
  const estimate = (taskId: string) => f.client.request("team.estimateWorktree", { teamId, taskId });
  const submit = (id: string, files = ["src/main.ts"]) => call("submit", { kind: "task", id, files, text: "Ready" });
  const pass = (id: string) => action({ type: "submitReview", id, criteria: [{ criterion: "Works", passed: true, evidence: "Checked" }] });
  async function accept(id: string, files?: string[]) {
    const s = await submit(id, files);
    const review = await claimReview(id, s.id);
    await pass(review);
    return (await vi.waitFor(async () => {
      const revision = (await task(id)).acceptedRevision;
      expect(revision).toBeTruthy();
      return revision!;
    }, { timeout: 8000 }));
  }
  return { ...f, cwd, head, team, teamId, owner, tools, call, create, task, action, claimReview, board, needs, claim, assign,
    choose, merge, remove, estimate, submit, pass, accept, repos: f.server.sessions.repos };
}

it("merges the pinned family with both sibling fixes and only the drift the user accepted", async () => {
  const f = await setup([theo], "worktree");
  const id = await f.create("Parser");
  await f.claim(id);
  const folder = (await f.task(id)).worktree!.folder;
  write(folder, "src/main.ts", "reviewed parent");
  const parent = await f.submit(id);
  const review = await f.claimReview(id, parent.id);
  await f.action({ type: "submitReview", id: review, criteria: [{
    criterion: "Works", passed: false, evidence: "Two independent cases fail.", findings: ["Fix one", "Fix two"],
  }] });
  const [one, two] = (await f.task(id)).findings.map(finding => finding.child);
  write(folder, "src/one.ts", "first reviewed fix");
  const first = await f.submit(one!, ["src/one.ts"]);
  const firstReview = await f.claimReview(one!, first.id);
  await f.pass(firstReview);
  write(folder, "src/two.ts", "second reviewed fix");
  const second = await f.submit(two!, ["src/two.ts"]);
  const secondReview = await f.claimReview(two!, second.id);
  write(folder, "src/main.ts", "drift to accept");
  const revisions = f.server.sessions.revisions;
  const capture = revisions.acceptance.bind(revisions);
  let resume!: () => void;
  const pending = new Promise<void>(resolve => { resume = resolve; });
  vi.spyOn(revisions, "acceptance").mockImplementationOnce(async (...args) => { await pending; return capture(...args); });
  try {
    await f.pass(secondReview);
    await expect(f.client.request("team.previewMerge", { teamId: f.teamId, taskId: id, revision: second.revisionId })).rejects.toThrow(/accepted revision/);
  } finally { resume(); }
  const change = await vi.waitFor(async () => {
    const card = (await f.needs()).find(item => item.work?.kind === "changed_since_review")?.work;
    expect(card?.kind).toBe("changed_since_review");
    return card!;
  }, { timeout: 10000 });
  if (change.kind !== "changed_since_review") throw new Error("Missing family acceptance card");
  expect((await f.task(id)).acceptedRevision).toBeNull();
  expect((await f.task(id)).reviewCriteria).toEqual([{ criterion: "Works", passed: true }]);
  expect(first.files).toEqual(["src/one.ts"]);
  expect(second.files).toEqual(["src/two.ts"]);
  await f.action({ type: "acceptAnyway", id, submissionId: change.submissionId, tree: change.tree });
  const revision = (await f.task(id)).acceptedRevision!;
  expect(await treeHash(f.cwd, revision)).toBe(change.tree);
  write(folder, "src/main.ts", "later, unreviewed edit");
  await f.merge(id, revision);
  expect(readFileSync(join(f.cwd, "src/main.ts"), "utf8")).toBe("drift to accept");
  expect(readFileSync(join(f.cwd, "src/one.ts"), "utf8")).toBe("first reviewed fix");
  expect(readFileSync(join(f.cwd, "src/two.ts"), "utf8")).toBe("second reviewed fix");
});

it("uses the nested project in the checkout for tool refs and submissions and preserves dismissed work", async () => {
  const f = await setup([theo], "worktree", "packages/app");
  const id = await f.create("Nested project", ["src/main.ts"]);
  const { folder } = await f.claim(id);
  expect(folder).toBe((await f.estimate(id)).folder);
  expect(readFileSync(join(folder, "src/main.ts"), "utf8")).toBe("nested base");
  write(folder, "src/main.ts", "checkout content");
  write(folder, "src/only-here.ts", "checkout only");
  symlinkSync(f.dataDir, join(folder, "src", "data"), "junction");
  f.server.teams.advance(2000);
  await vi.waitFor(() => expect(f.presence(f.owner)).toBe("working"), { timeout: 8000 });
  const thread = { teamId: f.teamId, thread: "general" };
  const refs = ["path:src/main.ts", "path:src/only-here.ts"];
  const post = await f.call("send_message", { thread: "general", text: "Look at these", refs });
  await expect(f.call("send_message", { thread: "general", text: "Outside the checkout", refs: ["path:src/data/terret-server.json"] })).rejects.toThrow(/unknown_ref/);
  rmSync(join(folder, "src", "data"));
  const main = join(f.cwd, "packages", "app");
  const turn = f.server.sessions.turnQueue.activeTurnId(f.owner)!;
  f.server.sessions.repos.checkpoints.recordTeamEdits(f.owner, turn, "restored-edit", [join(main, "src/main.ts")], Date.now(), main);
  const submission = await f.submit(id, ["src/main.ts"]);
  expect(submission.files).toEqual(["packages/app/src/main.ts"]);
  expect(await f.needs()).toContainEqual(expect.objectContaining({ kind: "main_copy", paths: ["packages/app/src/main.ts"] }));
  f.finishCodex();
  await vi.waitFor(() => expect(f.presence(f.owner)).toBe("idle"));
  await f.action({ type: "dismiss", id, reason: "No longer needed" });
  const preview = (path: string) => f.client.request("team.readFileRef", { ...thread, number: post.number, path });
  expect(await preview("src/main.ts")).toMatchObject({ text: "checkout content" });
  expect(await preview("src/only-here.ts")).toMatchObject({ text: "checkout only" });
  const removed = await f.remove(id);
  expect(removed).toMatchObject({ state: "removed", finalCheckpoint: expect.any(String) });
  expect(await git(f.cwd, ["show", removed.finalCheckpoint + ":packages/app/src/only-here.ts"])).toBe("checkout only");
  await expect(preview("src/main.ts")).rejects.toThrow(/no available reference/);
});

it("returns the committed review before a failed cleanup and retries its checkout", async () => {
  const f = await setup([theo], "worktree");
  const id = await f.create("Parser");
  const { folder } = await f.claim(id);
  write(folder, "src/main.ts", "ready");
  const submitted = await f.submit(id);
  const reviewId = await f.claimReview(id, submitted.id);
  const checkout = await f.client.request("team.checkoutReview", { teamId: f.teamId, reviewId: reviewId });
  const release = vi.spyOn(sessionTeam, "releaseTaskFolder").mockRejectedValueOnce(new Error("Checkpoint destination unavailable"));
  await expect(f.pass(reviewId)).resolves.toMatchObject({ ok: true });
  await vi.waitFor(() => expect(release).toHaveBeenCalledWith(f.server.sessions, checkout.folder, true), { timeout: 8000 });
  expect(existsSync(checkout.folder)).toBe(true);
  expect((await f.task(id)).reviews[0]?.state).toBe("submitted");
  f.server.teams.advance(1000);
  await vi.waitFor(() => expect(existsSync(checkout.folder)).toBe(false), { timeout: 8000 });
});

it("releases a reassigned review checkout before making it available to the new reviewer", async () => {
  const f = await setup([theo, mira, { ...mira, displayName: "Lee" }], "worktree");
  const [, former, next] = f.team.members;
  const id = await f.create("Parser");
  const { folder } = await f.claim(id);
  write(folder, "src/main.ts", "ready");
  await f.submit(id);
  const review = await f.call("claim", { kind: "review", id }, former!.sessionId);
  const params = { teamId: f.teamId, reviewId: review.id };
  const old = await f.client.request("team.checkoutReview", params);
  const cleanup = vi.spyOn(f.server.teams.folders, "endReviews");
  f.server.teams.advance(1_000);
  f.server.teams.advance(1_000);
  await f.task(id);
  expect(cleanup).not.toHaveBeenCalled();
  write(old.folder, "checks.txt", "old reviewer checks");
  const release = vi.spyOn(sessionTeam, "releaseTaskFolder").mockRejectedValue(new Error("EBUSY"));
  await f.action({ type: "assign", kind: "review", id: review.id, expectedOwner: former!.sessionId, agent: next!.sessionId });
  expect((await f.task(id)).reviews[0]).toMatchObject({ reviewer: next!.sessionId });
  expect((await f.task(id)).reviews[0]?.checkoutFolder).toBeUndefined();
  await expect(f.client.request("team.checkoutReview", params)).rejects.toThrow(/previous reviewer/);
  expect(readFileSync(join(old.folder, "checks.txt"), "utf8")).toBe("old reviewer checks");
  release.mockRestore();
  const checkout = await f.client.request("team.checkoutReview", params);
  expect(existsSync(join(checkout.folder, "checks.txt"))).toBe(false);
  expect(f.server.teams.activeFolder(next!.sessionId)).toBe(checkout.folder);
});

it("removes a dismissed worktree reservation that Git never materialized", async () => {
  const f = await setup([theo], "worktree"), id = await f.create("Failed creation");
  const { folder } = await f.estimate(id);
  const root = join(f.dataDir, "worktrees");
  f.server.sessions.repos.worktrees.beginTask(f.teamId, id, relative(root, folder), "terret/failed-create", 1, f.head, Date.now());
  await f.action({ type: "dismiss", id, reason: "No longer needed" });
  expect(existsSync(folder)).toBe(false);
  expect(await f.remove(id)).toEqual({ state: "removed", finalCheckpoint: null });
  expect((await f.task(id)).worktree?.state).toBe("removed");
});

it("keeps shared work unchanged, estimates the actual cone and creates a sparse worktree on first claim", async () => {
  const f = await setup();
  const shared = await f.create("Shared");
  await f.claim(shared);
  expect(await f.task(shared)).toMatchObject({ workspace: "shared" });
  expect((await f.task(shared)).worktree).toBeUndefined();
  await f.call("release", { kind: "task", id: shared });
  const id = await f.create("Isolated", ["src/main.ts"]);
  const folder = join(f.dataDir, "worktrees", basename(f.cwd), "task-" + id.slice(0, 8));
  expect(await f.estimate(id)).toMatchObject({ folder, base: f.head, trackedBytes: 8, diskNote: "plus dependencies",
    longestPath: join(folder, "src/main.ts"), allowed: true });
  expect(existsSync(folder)).toBe(false);
  await f.choose(id, "worktree");
  const claim = await f.tools().call("claim", { kind: "task", id });
  expect(JSON.parse(claim.content)).toMatchObject({ folder, access: "from your next turn" });
  const task = await f.task(id);
  expect(task.worktree).toMatchObject({ folder, base: f.head, state: "ready", branch: "terret/task-" + id.slice(0, 8) + "-1" });
  expect(readFileSync(join(folder, "src/main.ts"), "utf8")).toBe("base");
  expect(existsSync(join(folder, "docs"))).toBe(false);
  expect(await treeHash(folder, task.baseline!)).toBe(await treeHash(f.cwd, f.head));
  expect(await git(f.cwd, ["status", "--porcelain"])).toBe("");
  await expect(f.choose(id, "shared")).rejects.toThrow(/before work/);
  await f.call("release", { kind: "task", id });
  await f.client.request("team.setWorkspace", { teamId: f.teamId, workspace: "worktree" });
  const full = await f.create("Full", []);
  await f.assign(full);
  expect(existsSync(join((await f.task(full)).worktree!.folder, "docs/note"))).toBe(true);
});

it("runs a member's composer command in its claimed task worktree and stops it when the worktree is removed", async () => {
  const f = await setup([theo], "worktree");
  const id = await f.create("Parser");
  await f.claim(id);
  const folder = (await f.task(id)).worktree!.folder, ref = { sessionId: f.owner };
  let finish!: (result: CommandResult) => void;
  const done = new Promise<CommandResult>(resolve => { finish = resolve; });
  const stop = vi.fn(() => finish({ output: "", exitCode: null, stopped: true }));
  const run = vi.spyOn(LocalTerminalProcesses.prototype, "run").mockReturnValueOnce({ done, stop });
  onTestFinished(() => run.mockRestore());
  const command = "Start-Sleep 60";
  await f.client.request("terminal.command.run", { ...ref, command });
  expect(run).toHaveBeenCalledWith(folder, command);
  const { running } = await f.client.request("terminal.command.state", ref);
  expect(running).toBeTruthy();
  write(folder, "src/main.ts", "ready");
  await f.merge(id, await f.accept(id));
  expect(await f.remove(id)).toMatchObject({ state: "removed" });
  expect(stop).toHaveBeenCalledOnce();
  expect(existsSync(folder)).toBe(false);
  expect(await f.client.request("terminal.command.state", ref)).toMatchObject({
    running: null, pending: [{ id: running, text: expect.stringContaining("\nStopped") }],
  });
  expect(sessionOpsTranscript.terminalFolder(f.server.sessions, f.owner)).toBe(f.cwd);
});

it("uses accepted prerequisite revisions and reports which prerequisites must be merged before a task starts", async () => {
  const f = await setup([theo], "worktree");
  async function implementation(title: string, file: string, dependencies: string[] = []) {
    const id = await f.create(title, [], dependencies);
    await f.assign(id);
    const folder = (await f.task(id)).worktree!.folder;
    write(folder, file, title);
    const revision = await f.accept(id, [file]);
    return { id, revision, folder };
  }
  const a = await implementation("A", "src/a.ts"), c = await implementation("C", "tests/c.ts");
  const b = await f.create("B", ["src"], [a.id]);
  await f.choose(b, "shared");
  await expect(f.claim(b)).rejects.toThrow("Merge A first");
  await f.choose(b, "worktree");
  await f.assign(b);
  expect((await f.needs()).some(n => n.kind === "merge_first" && n.taskId === b)).toBe(false);
  expect((await f.task(b)).worktree?.base).toBe(a.revision);
  expect(await git((await f.task(b)).worktree!.folder, ["show", "HEAD:src/a.ts"])).toBe("A");
  await f.call("release", { kind: "task", id: b });
  const d = await f.create("D", [], [a.id, c.id]);
  const estimate = await f.estimate(d);
  expect(estimate).toMatchObject({ allowed: false, reason: "Merge A and C first.", base: null });
  await expect(f.claim(d)).rejects.toThrow("Merge A and C first");
  expect(await f.needs()).toContainEqual(expect.objectContaining({ kind: "merge_first", taskId: d, prerequisites: estimate.prerequisites }));
  expect((await f.task(d)).implementors).toEqual([]);
  expect(existsSync(estimate.folder)).toBe(false);
  await f.merge(a.id, a.revision);
  expect(await f.needs()).toContainEqual(expect.objectContaining({ kind: "merge_first", taskId: d, summary: "Merge C first." }));
  await expect(f.claim(d)).rejects.toThrow("Merge C first");
  await f.merge(c.id, c.revision);
  expect((await f.needs()).filter(n => n.kind === "merge_first")).toEqual([]);
  await f.claim(d);
  const folder = (await f.task(d)).worktree!.folder;
  expect(readFileSync(join(folder, "src/a.ts"), "utf8")).toBe("A");
  expect(readFileSync(join(folder, "tests/c.ts"), "utf8")).toBe("C");
});

it("withdraws the merge-first card when its prerequisite is reopened", async () => {
  const f = await setup([theo], "worktree");
  const id = await f.create("Prerequisite");
  const { folder } = await f.claim(id);
  write(folder, "src/main.ts", "ready");
  await f.accept(id);
  const dependent = await f.create("Dependent", [], [id]);
  await f.choose(dependent, "shared");
  await expect(f.claim(dependent)).rejects.toThrow("Merge Prerequisite first");
  const card = (await f.needs()).find(n => n.kind === "merge_first")!;
  const notify = vi.fn();
  f.client.on("needsYou.updated", notify);
  await f.action({ type: "reopen", id });
  await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(expect.objectContaining({ id: card.id, resolvedAt: expect.any(Number) })));
  expect(await f.needs()).not.toContainEqual(expect.objectContaining({ id: card.id }));
});

it("refuses an over-budget path before changing any claims, branches or folders", async () => {
  const f = await setup([theo], "worktree");
  const deep = "src/" + Array.from({ length: 12 }, () => "sixteen-letters-x").join("/") + "/leaf";
  write(f.cwd, deep, "deep");
  await git(f.cwd, ["add", "."]);
  await git(f.cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "deep file"]);
  const id = await f.create("Long");
  const p = await f.estimate(id);
  expect(p).toMatchObject({ trackedBytes: 12, diskNote: "plus dependencies", allowed: false, longestPath: join(p.folder, deep) });
  expect(p.pathLength).toBe(p.longestPath!.length);
  await expect(f.assign(id)).rejects.toThrow(/limit 260/);
  expect((await f.task(id)).implementors).toEqual([]);
  expect(existsSync(p.folder)).toBe(false);
  expect(await git(f.cwd, ["branch", "--list", "terret/task-*"])).toBe("");
});

it("pins isolated snapshots, checks a detached review, lists unmerged work at finish and preserves unrelated staged files during merge", async () => {
  const f = await setup([theo], "worktree");
  const id = await f.create("Parser");
  await f.assign(id);
  const folder = (await f.task(id)).worktree!.folder;
  await f.client.request("session.send", { sessionId: f.owner, input: text("Implement parser") });
  f.rpc.on("turn/interrupt", () => { f.finishCodex("interrupted"); return {}; });
  write(folder, "src/main.ts", "reviewed");
  const s = await f.submit(id);
  const diff = await f.client.request("team.revisionDiff", { teamId: f.teamId, id: s.id, file: "src/main.ts" });
  expect(diff.change?.diff).toContain("+reviewed");
  const review = await f.claimReview(id, s.id);
  const detached = await f.client.request("team.checkoutReview", { teamId: f.teamId, reviewId: review });
  expect(await git(detached.folder, ["branch", "--show-current"])).toBe("");
  expect(readFileSync(join(detached.folder, "src/main.ts"), "utf8")).toBe("reviewed");
  expect((await git(detached.folder, ["rev-parse", "HEAD"])).trim()).toBe(s.revisionId);
  await f.pass(review);
  await vi.waitFor(() => expect(existsSync(detached.folder)).toBe(false), { timeout: 8000 });
  expect((await f.task(id)).reviews[0]?.checksState?.tree).toBe(s.tree);
  const revision = await vi.waitFor(async () => {
    const accepted = (await f.task(id)).acceptedRevision;
    expect(accepted).toBeTruthy();
    return accepted!;
  }, { timeout: 8000 });
  const finish = await f.call("raise", { kind: "finish", body: { answer: "Shipped" } });
  expect(finish.unmergedTasks).toEqual([{ id, title: "Parser", revision }]);
  expect(finish).toMatchObject({ readyForApproval: true, deliverTaskId: expect.any(String) });
  expect(await f.needs()).toContainEqual(expect.objectContaining({ kind: "finish", unmergedTasks: finish.unmergedTasks }));
  await expect(f.remove(id)).rejects.toThrow(/merge/);
  write(f.cwd, "src/main.ts", "uncommitted");
  await expect(f.merge(id, revision)).rejects.toThrow(/Uncommitted.*src\/main.ts/);
  expect(readFileSync(join(f.cwd, "src/main.ts"), "utf8")).toBe("uncommitted");
  write(f.cwd, "src/main.ts", "base");
  write(f.cwd, "docs/note", "staged"); await git(f.cwd, ["add", "docs/note"]);
  write(f.cwd, "docs/note", "unstaged");
  await f.merge(id, revision);
  expect(await git(f.cwd, ["show", "HEAD:src/main.ts"])).toBe("reviewed");
  expect(await git(f.cwd, ["show", "HEAD:docs/note"])).toBe("unrelated");
  expect(await git(f.cwd, ["show", ":docs/note"])).toBe("staged");
  expect(readFileSync(join(f.cwd, "docs/note"), "utf8")).toBe("unstaged");
  expect((await f.task(id)).mergedRevision).toBe(revision);
  expect(await f.needs()).toContainEqual(expect.objectContaining({ kind: "finish", unmergedTasks: [] }));
  write(folder, "extra.txt", "saved after review");
  const terminals = vi.spyOn(f.server.terminals, "closeUnder");
  const closed = vi.spyOn(sessionTeam, "releaseTaskFolder").mockRejectedValueOnce(new Error("EBUSY"));
  expect(await f.remove(id)).toMatchObject({ state: "removing", message: expect.stringMatching(/folder in use/i) });
  expect((await f.task(id)).worktree?.state).toBe("removing");
  write(folder, "extra.txt", "saved on retry");
  const removed = await f.remove(id);
  expect(await git(f.cwd, ["show", removed.finalCheckpoint + ":extra.txt"])).toBe("saved on retry");
  expect(closed).toHaveBeenCalledWith(f.server.sessions, folder, undefined);
  expect(terminals).toHaveBeenCalledWith(folder);
  expect(existsSync(folder)).toBe(false);
  expect(f.rpc.calls("turn/interrupt")).toHaveLength(1);
  await f.client.request("session.send", { sessionId: f.owner, input: text("Return to project") });
  expect(f.rpc.calls("turn/start").at(-1).runtimeWorkspaceRoots).toEqual([f.cwd]);
  f.finishCodex();
  await f.action({ type: "reopen", id });
  await f.assign(id);
  expect((await f.task(id)).worktree).toMatchObject({ folder, branch: "terret/task-" + id.slice(0, 8) + "-2", generation: 2 });
}, 75_000);

it("keeps parallel edits to the same filename independent and grants a reviewer a detached checkout for checks", async () => {
  const f = await setup([mira, theo], "worktree");
  const reviewer = f.team.members.find(m => m.harness === "codex")!.sessionId;
  const left = await f.create("Left"), right = await f.create("Right");
  await f.assign(left); await f.assign(right, reviewer);
  const leftFolder = (await f.task(left)).worktree!.folder, rightFolder = (await f.task(right)).worktree!.folder;
  await f.client.request("session.send", { sessionId: reviewer, input: text("Implement Right") });
  write(leftFolder, "src/main.ts", "left"); write(rightFolder, "src/main.ts", "right");
  f.rpc.notify("item/completed", { threadId: "thr_1", turnId: "codex-1", item: { type: "fileChange", id: "right-edit", status: "completed",
    changes: [{ path: join(rightFolder, "src/main.ts"), kind: { type: "update" }, diff: "" }] } });
  f.finishCodex();
  await vi.waitFor(() => expect(f.repos.checkpoints.getCheckpoint(reviewer, "codex-1")?.after).toBeTruthy(), { timeout: 7000 });
  const submitted = await f.submit(left);
  expect(submitted.overlaps).toEqual([]);
  expect(submitted.suggestions).toEqual([]);
  const review = await f.call("claim", { kind: "review", id: left }, reviewer);
  await expect(f.call("read", { kind: "checkout", id: review.id }, f.owner)).rejects.toThrow(/claimed review/);
  await f.client.request("session.send", { sessionId: reviewer, input: text("Prepare review checks") });
  const checkout = await f.call("read", { kind: "checkout", id: review.id }, reviewer);
  expect(f.server.teams.activeFolder(reviewer)).toBe(checkout.folder);
  f.finishCodex();
  await vi.waitFor(() => expect(f.rpc.calls("turn/start").at(-1).runtimeWorkspaceRoots).toEqual([f.cwd, checkout.folder]), { timeout: 7000 });
  expect(readFileSync(join(checkout.folder, "src/main.ts"), "utf8")).toBe("left");
  const checked = await f.call("submit", { kind: "review", id: review.id, criteria: [{ criterion: "Works", passed: true, evidence: "Ran in detached checkout" }] }, reviewer);
  expect(checked.checksState).toEqual({ tree: submitted.tree, otherChangedFiles: [] });
  f.finishCodex();
  await vi.waitFor(() => expect(existsSync(checkout.folder)).toBe(false), { timeout: 8000 });
  await f.client.request("session.send", { sessionId: reviewer, input: text("Continue Right") });
  expect(f.rpc.calls("turn/start").at(-1).runtimeWorkspaceRoots).toEqual([f.cwd, rightFolder]);
});

it("lists conflicting paths without leaving conflicts in the user's checkout or index", async () => {
  const f = await setup([theo], "worktree"), id = await f.create("Conflict");
  await f.claim(id);
  write((await f.task(id)).worktree!.folder, "src/main.ts", "accepted");
  const revision = await f.accept(id);
  write(f.cwd, "src/main.ts", "user commit");
  await git(f.cwd, ["add", "src/main.ts"]);
  await git(f.cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "user"]);
  await expect(f.merge(id, revision)).rejects.toThrow(/conflicts.*src\/main.ts/i);
  expect(await git(f.cwd, ["status", "--porcelain"])).toBe("");
  expect((await f.task(id)).mergedRevision).toBeNull();
});

it("previews the real squash and rechecks the confirmed project checkout before merging", async () => {
  const f = await setup([theo], "worktree");
  const a = await f.create("Lexer");
  await f.assign(a);
  write((await f.task(a)).worktree!.folder, "src/main.ts", "lexer");
  const base = await f.accept(a);
  const b = await f.create("Parser", ["src"], [a]);
  await f.assign(b);
  const folder = (await f.task(b)).worktree!;
  expect(folder.baseTaskId).toBe(a);
  write(folder.folder, "src/parser.ts", "parser");
  const revision = await f.accept(b, ["src/parser.ts"]);
  const request = { teamId: f.teamId, taskId: b, revision };
  const preview = () => f.client.request("team.previewMerge", request);
  const both = await preview();
  expect(both).toEqual({ target: { head: f.head, branch: "main" }, fileCount: 2 });
  await expect(f.client.request("team.mergeAcceptedRevision", { ...request, target: { ...both.target, branch: "elsewhere" } }))
    .rejects.toThrow(/checkout changed/);
  write(f.cwd, "src/main.ts", "local edit");
  await expect(preview()).rejects.toMatchObject({ data: { files: ["src/main.ts"] } });
  write(f.cwd, "src/main.ts", "base");
  await f.merge(a, base);
  await expect(f.client.request("team.mergeAcceptedRevision", { ...request, target: both.target })).rejects.toThrow(/checkout changed/);
  const remaining = await preview();
  expect(remaining.fileCount).toBe(1);
  await f.client.request("team.mergeAcceptedRevision", { ...request, target: remaining.target });
  expect((await preview()).fileCount).toBe(0);
});

it("binds a mid-turn Codex claim to its own checkpoints, warns about main-copy edits and resets persistent roots after release", async () => {
  const f = await setup([theo], "worktree"), id = await f.create("Codex task");
  await f.client.request("session.send", { sessionId: f.owner, input: text("Pick your task") });
  expect(f.rpc.calls("turn/start").at(-1)).not.toHaveProperty("runtimeWorkspaceRoots");
  await f.claim(id);
  const folder = (await f.task(id)).worktree!.folder;
  write(folder, "src/main.ts", "turn one");
  f.finishCodex();
  await vi.waitFor(() => expect(f.repos.checkpoints.getCheckpoint(f.owner, "codex-1")?.after).toBeTruthy(), { timeout: 7000 });
  const first = f.repos.checkpoints.getCheckpoint(f.owner, "codex-1")!;
  expect(first.cwd).toBe(folder);
  expect(await git(f.cwd, ["show", first.after + ":src/main.ts"])).toBe("turn one");
  f.server.teams.advance(2100);
  await vi.waitFor(() => expect(f.rpc.calls("turn/start")).toHaveLength(2), { timeout: 7000 });
  const params = f.rpc.calls("turn/start")[1];
  expect(params.runtimeWorkspaceRoots).toEqual([f.cwd, folder]);
  expect(JSON.stringify(params.input)).toContain("Work in " + JSON.stringify(folder).slice(1, -1));
  write(folder, "src/extra.ts", "receipt"); write(f.cwd, "src/main.ts", "wrong folder");
  f.rpc.notify("item/completed", { threadId: "thr_1", turnId: "codex-2", item: { type: "fileChange", id: "edit", status: "completed",
    changes: [{ path: join(folder, "src/extra.ts"), kind: { type: "add" }, diff: "" }] } });
  await vi.waitFor(() => expect(f.repos.checkpoints.editsInFolder(folder, 0)).toHaveLength(1));
  const response = await f.tools().call("submit", { kind: "task", id, files: ["src/main.ts"] });
  expect(response.content).toContain("The main copy changed");
  const s = JSON.parse(response.content.split("\n")[0]!);
  expect(s.files).toEqual(["src/extra.ts", "src/main.ts"]);
  expect(s.suggestions).not.toContain("docs/note");
  expect(await git(f.cwd, ["show", s.revisionId + ":src/main.ts"])).toBe("turn one");
  expect(await f.needs()).toContainEqual(expect.objectContaining({ kind: "main_copy", paths: ["src/main.ts"], taskId: id }));
  await f.call("release", { kind: "task", id });
  f.finishCodex();
  const shared = await f.create("Shared");
  await f.choose(shared, "shared");
  await f.assign(shared);
  await f.client.request("session.send", { sessionId: f.owner, input: text("Continue") });
  expect(f.rpc.calls("turn/start").at(-1).runtimeWorkspaceRoots).toEqual([f.cwd]);
});

it("grants the task folder on Claude launch and drops it on resume into a shared assignment", async () => {
  const f = await setup([mira], "worktree"), id = await f.create("Claude task");
  await f.assign(id);
  const folder = (await f.task(id)).worktree!.folder;
  f.server.teams.advance(2100);
  await vi.waitFor(() => expect(f.sdk.queries.at(-1)?.inputs.length).toBe(1), { timeout: 5000 });
  const q = f.sdk.last();
  expect(q.options.additionalDirectories).toEqual([folder]);
  expect(q.options.cwd).toBe(f.cwd);
  expect(JSON.stringify(q.inputs)).toContain("Work in " + JSON.stringify(folder).slice(1, -1));
  q.emit(assistant("ok", [], { user_message_uuid: q.inputs[0]!.uuid }), result());
  await vi.waitFor(() => expect(f.presence(f.owner)).toBe("idle"));
  await f.call("release", { kind: "task", id });
  const shared = await f.create("Shared");
  await f.choose(shared, "shared"); await f.assign(shared);
  await f.client.request("session.send", { sessionId: f.owner, input: text("Continue") });
  expect(f.sdk.last()).not.toBe(q);
  expect(f.sdk.last().options.additionalDirectories).toBeUndefined();
});
