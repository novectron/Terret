import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { captureCheckpoint } from "@terret/git";
import { git } from "../../../packages/git/src/git.ts";
import { NeedsYouItem, type ParamsOf } from "@terret/protocol";
import { expect, it, vi } from "vitest";
import { assistant, result, toolResult } from "../../../packages/harness-claude/test/fake-query.ts";
import * as planningDiff from "../src/fabric/planning-files.ts";
import { folder } from "./fabric-fixture.ts";
import { call, fixture, mira, text, theo } from "./team-host-fixture.ts";

const wait = (check: () => void) => vi.waitFor(check, { timeout: 10_000 });
const write = (cwd: string, path: string, content: string) => {
  const file = join(cwd, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content + "\n");
};
const commit = (cwd: string) => git(cwd, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "project"]);

async function setup(agents: ParamsOf<"team.create">["agents"] = [theo]) {
  const f = await fixture(), cwd = f.project.path;
  await git(cwd, ["init", "-q"]);
  write(cwd, "src/tracked.ts", "original");
  write(cwd, ".gitignore", "*.log");
  await git(cwd, ["add", "."]);
  await commit(cwd);
  const team = await f.create(agents), teamId = team.id, agent = team.members[0]!.sessionId;
  const repos = f.server.sessions.repos;
  const planning = (on: boolean) => f.client.request("team.setPlanning", { teamId, scope: "team", on });
  const needs = () => f.client.request("needsYou.list", { teamId });
  async function start(sessionId = agent) {
    const { turnId } = await f.client.request("session.send", { sessionId, input: text("Look at the project") });
    await wait(() => expect(repos.checkpoints.getCheckpoint(sessionId, turnId!)?.before).toBeTruthy());
    return turnId!;
  }
  async function finish(turnId: string) {
    f.finishCodex();
    await wait(() => expect(repos.checkpoints.getCheckpoint(agent, turnId)?.after).toBeTruthy());
  }
  return { ...f, cwd, teamId, agent, team, repos, planning, needs, start, finish };
}

it("updates one flag with the eligible files of each turn, opens the diff and remembers dismissal for the period", async () => {
  const f = await setup(), { agent, cwd, teamId } = f;
  const changes: NeedsYouItem[] = [];
  f.client.on("needsYou.updated", item => changes.push(NeedsYouItem.parse(item)));
  const period = await f.planning(true);
  const first = await f.start();
  write(cwd, "src/tracked.ts", "first edit");
  f.rpc.notify("item/completed", { threadId: "thr_1", turnId: first, item: { type: "fileChange", id: "edit", status: "completed",
    changes: [{ path: "src/tracked.ts", kind: { type: "update" }, diff: "" }] } });
  await f.finish(first);
  const [card] = await f.needs();
  expect(card).toMatchObject({ kind: "planning_changes", sessionId: agent, teamId, decisionId: null,
    planning: { periodId: period.id, files: ["src/tracked.ts"], concurrent: false,
      turns: [{ turnId: first, files: ["src/tracked.ts"], concurrent: false }] } });
  const diff = await f.client.request("diff.turn", { sessionId: agent, turnId: card!.planning!.turns[0]!.turnId });
  expect(diff.files[0]!.diff).toContain("+first edit");
  await f.planning(true);
  write(cwd, "src/preexisting.txt", "already untracked");
  const second = await f.start();
  write(cwd, "src/tracked.ts", "second edit");
  write(cwd, "src/new [1].ts", "new source");
  write(cwd, "src/preexisting.txt", "still untracked");
  write(cwd, "src/prototype/note.txt", "new directory inside src");
  write(cwd, "src/ignored.log", "ignored sibling");
  // The eligible additions sort after the stored 300-file Changes preview.
  for (let i = 0; i < 301; i++) write(cwd, "scratch/" + i, "scratch");
  await f.finish(second);
  expect(f.repos.checkpoints.getCheckpoint(agent, second)?.overlapUnknown).toBe(true);
  const files = ["src/new [1].ts", "src/tracked.ts"];
  const [updated] = await f.needs();
  expect(updated).toMatchObject({ id: card!.id, createdAt: card!.createdAt, planning: {
    files, turns: [{ turnId: first }, { turnId: second, files, concurrent: false }],
  } });
  expect(await f.client.request("needsYou.list")).toEqual([updated]);
  const focused = await f.client.request("diff.turn", { sessionId: agent, turnId: second, planningOnly: true });
  expect(focused.truncated).toBe(false);
  expect(focused.files.map(file => file.path)).toEqual(files.map(path => join(cwd, path)));
  expect(changes.map(c => c.id)).toEqual([card!.id, card!.id]);
  for (let i = 0; i < 2; i++) expect(await f.client.request("needsYou.resolve", { id: card!.id, action: "dismiss" })).toEqual({ ok: true });
  expect(changes.at(-1)).toMatchObject({ id: card!.id, resolvedAt: expect.any(Number) });
  await f.server.teams.closeTeam(teamId);
  const third = await f.start();
  write(cwd, "src/tracked.ts", "after dismissal");
  await f.finish(third);
  expect(await f.needs()).toEqual([]);
  await f.planning(false);
  const next = await f.planning(true);
  const fourth = await f.start();
  write(cwd, "src/tracked.ts", "new period");
  await f.finish(fourth);
  expect(await f.needs()).toMatchObject([{ planning: { periodId: next.id, turns: [{ turnId: fourth }] } }]);
  expect((await f.needs())[0]!.id).not.toBe(card!.id);
});

it("resolves the flags and stops flagging edits once the plan is approved", async () => {
  const f = await setup();
  await f.planning(true);
  const planned = await f.start();
  write(f.cwd, "src/tracked.ts", "planned change");
  await f.finish(planned);
  const [flag] = await f.needs();
  expect(flag).toMatchObject({ kind: "planning_changes" });
  const tools = await f.codexTools();
  const plan = await call(tools, "raise", { kind: "plan", body: { tasks: [{ title: "Build", acceptanceCriteria: ["Tests pass"] }] } });
  await f.client.request("team.rule", { teamId: f.teamId, decisionId: plan.id, approve: true });
  await wait(async () => expect(await f.needs()).not.toContainEqual(expect.objectContaining({ id: flag!.id })));
  const work = await f.start();
  write(f.cwd, "src/tracked.ts", "approved work");
  await f.finish(work);
  expect(await f.needs()).not.toContainEqual(expect.objectContaining({ kind: "planning_changes" }));
});

it("resolves the old tray flag when a replacement Goal starts another Planning period", async () => {
  const f = await setup();
  await f.planning(true);
  const turn = await f.start();
  write(f.cwd, "src/tracked.ts", "planned change");
  await f.finish(turn);
  const [flag] = await f.needs();
  expect(flag).toMatchObject({ kind: "planning_changes" });
  const updated = vi.fn();
  f.client.on("needsYou.updated", updated);
  const tools = await f.codexTools();
  const goal = await call(tools, "raise", { kind: "goal", body: { text: "Replacement goal" } });
  await f.client.request("team.rule", { teamId: f.teamId, decisionId: goal.id, approve: true });
  await vi.waitFor(() => expect(updated).toHaveBeenCalledWith(expect.objectContaining({ id: flag!.id, resolvedAt: expect.any(Number) })));
  expect(f.repos.planning.memberPeriod(f.agent)).toBe(goal.id);
  expect(await f.needs()).not.toContainEqual(expect.objectContaining({ id: flag!.id }));
});

it("marks overlapping turns in the shared folder on each member's flag", async () => {
  const f = await setup([theo, mira]), peer = f.team.members[1]!.sessionId;
  await f.planning(true);
  const first = await f.start(), second = await f.start(peer);
  const q = f.sdk.last();
  q.emit(assistant("write", [{ type: "tool_use", name: "Write", id: "w", input: { file_path: "src/peer.ts" } }],
    { user_message_uuid: second }), toolResult("w", "saved"));
  await wait(() => expect(f.repos.checkpoints.editsInFolder(f.cwd, 0).map(e => e.turnId)).toContain(second));
  write(f.cwd, "src/peer.ts", "peer");
  write(f.cwd, "src/tracked.ts", "shell");
  await f.finish(first);
  const [card] = await f.needs();
  expect(card).toMatchObject({ sessionId: f.agent, summary: expect.stringContaining("may include changes by others"),
    planning: { concurrent: true, turns: [{ turnId: first, files: ["src/peer.ts", "src/tracked.ts"], concurrent: true }] } });
  q.emit(result());
  await wait(() => expect(f.repos.checkpoints.getCheckpoint(peer, second)?.after).toBeTruthy());
  expect(await f.needs()).toMatchObject([{ id: card!.id }, { sessionId: peer, planning: { concurrent: true,
    turns: [{ turnId: second, concurrent: true }] } }]);
});

it("only flags turns ending in team-wide Planning with integrations enabled", async () => {
  const f = await setup();
  const edit = async (content: string) => {
    const turn = await f.start();
    write(f.cwd, "src/tracked.ts", content);
    await f.finish(turn);
  };
  await f.client.request("team.setPlanning", { teamId: f.teamId, scope: "thread", thread: "general", on: true });
  await edit("thread planning");
  expect(await f.needs()).toEqual([]);
  await f.planning(true);
  await edit("team planning");
  expect(await f.needs()).toHaveLength(1);
  const notices: NeedsYouItem[] = [];
  f.client.on("needsYou.updated", item => notices.push(item));
  const crossing = await f.start();
  write(f.cwd, "src/tracked.ts", "leaving planning");
  await f.planning(false);
  await f.finish(crossing);
  expect(notices).toMatchObject([{ kind: "planning_changes", resolvedAt: expect.any(Number) }]);
  await edit("normal");
  expect(await f.needs()).toEqual([]);
  await f.planning(true);
  await f.client.request("settings.set", { integrations: { enabled: false } });
  await edit("integrations disabled");
  expect(await f.needs()).toEqual([]);
});

it("keeps a pending checkpoint out of a later Planning period", async () => {
  const f = await setup();
  await f.planning(true);
  const turnId = await f.start();
  write(f.cwd, "src/tracked.ts", "first period");
  const classify = planningDiff.planningFiles;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const pending = vi.spyOn(planningDiff, "planningFiles").mockImplementation(async (...args) => {
    await gate;
    return classify(...args);
  });
  try {
    f.finishCodex();
    await wait(() => expect(pending).toHaveBeenCalledOnce());
    await f.planning(false);
    await f.planning(true);
  } finally {
    release();
    pending.mockRestore();
  }
  await wait(() => expect(f.repos.checkpoints.getCheckpoint(f.agent, turnId)?.after).toBeTruthy());
  expect(await f.needs()).toEqual([]);
});

it("reports the open plan for a Planning period and ends Planning when it is approved", async () => {
  const f = await fixture(), team = await f.create([theo]), teamId = team.id;
  const get = () => f.client.request("team.get", { teamId });
  const mode = (on: boolean) => f.client.request("team.setPlanning", { teamId, scope: "team", on });
  expect(team.planStatus).toBeNull();
  await mode(true);
  expect((await get()).planStatus).toBe("missing");
  await f.client.request("session.send", { sessionId: team.members[0]!.sessionId, input: text("Propose the work") });
  const tools = await f.codexTools();
  const propose = (title: string) => call(tools, "raise", { kind: "plan", body: { tasks: [{ title, acceptanceCriteria: ["Document the result"] }] } });
  const first = await propose("Research");
  expect(await get()).toMatchObject({ planStatus: "open", planDecisionId: first.id });
  await f.client.request("team.rule", { teamId, decisionId: first.id, approve: false });
  expect(await get()).toMatchObject({ planStatus: "missing" });
  const second = await propose("Design");
  await f.client.request("team.rule", { teamId, decisionId: second.id, approve: true });
  expect(await get()).toMatchObject({ teamMode: "normal", planStatus: null });
  await mode(true);
  expect(await get()).toMatchObject({ teamMode: "planning", planStatus: "missing" });
  expect(await get()).not.toHaveProperty("planDecisionId");
});

it("excludes Terret thread storage and paths outside a nested project, and retains staged deletions", async () => {
  const root = folder(), cwd = join(root, "project"), dataDir = join(cwd, ".terret");
  await git(root, ["init", "-q"]);
  for (const path of ["tracked.txt", "project/src/gone", "project/.terret/teams/design/note.txt", "project/.terret/attachments/image"]) write(root, path, "base");
  await git(root, ["add", "."]);
  await commit(root);
  const before = await captureCheckpoint(cwd);
  await git(cwd, ["rm", "src/gone"]);
  write(cwd, "src/added", "sibling of deleted source");
  write(cwd, ".terret/teams/design/note.txt", "thread notes");
  write(cwd, ".terret/attachments/image", "new bytes");
  write(root, "tracked.txt", "sibling project");
  const after = await captureCheckpoint(cwd);
  expect(await planningDiff.planningFiles(cwd, before, after, dataDir)).toEqual(["src/added", "src/gone"]);
});
