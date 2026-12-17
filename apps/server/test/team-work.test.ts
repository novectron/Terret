import { hold } from "../src/session-team.ts";
import * as sessionOpsTranscript from "../src/session-transcript.ts";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { treeHash } from "@terret/git";
import { git } from "../../../packages/git/src/git.ts";
import { TeamDecision, type ParamsOf } from "@terret/protocol";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { expect, it, vi } from "vitest";
import { assistant, result, toolResult } from "../../../packages/harness-claude/test/fake-query.ts";
import { value } from "../src/fabric/live-team.ts";
import { call, fixture, mira, text, theo } from "./team-host-fixture.ts";

const pass = [{ criterion: "Reads a date", passed: true, evidence: "UTC fixture passed." }];
async function setup(gitProject = true, agents = [mira, theo]) {
  const f = await fixture();
  const cwd = f.project.path;
  if (gitProject) await git(cwd, ["init", "-q"]);
  const team = await f.create(agents), teamId = team.id;
  const action = (action: ParamsOf<"team.workAction">["action"]) => f.client.request("team.workAction", { teamId, action });
  const claimReview = async (id: string, submissionId: string) => {
    expect(await action({ type: "claimReview", id, submissionId })).toEqual({ ok: true });
    const board = await f.client.request("team.get", { teamId });
    const review = board.tasks.find(t => t.id === id)!.reviews.find(r => r.reviewer === null && r.submissionId === submissionId && r.state === "claimed");
    return review!.id;
  };
  const needs = () => f.client.request("needsYou.list", { teamId });
  const write = (name: string, content: string) => writeFileSync(join(cwd, name), content + "\n");
  async function task(tools: Client, title = "Date parser") {
    const decision = await call(tools, "raise", { kind: "new_task", body: { title, acceptanceCriteria: ["Reads a date"] } });
    return decision.tasks[0] as string;
  }
  f.server.teams.advance(2000);
  await vi.waitFor(() => expect(f.rpc.calls("turn/start")).toHaveLength(1), { timeout: 5000 });
  const codex = await f.codexTools(), owner = team.members.find(m => m.harness === "codex")!.sessionId;
  return { ...f, cwd, team, teamId, owner, write, task, action, claimReview, needs, codex, repos: f.server.sessions.repos };
}

it("captures attribution before dispatch, publishes the last chunk and union atomically, pages literal paths, and reports acceptance drift", async () => {
  const f = await setup();
  const { codex, cwd, teamId, owner } = f;
  const id = await f.task(codex);
  await call(codex, "claim", { kind: "task", id });
  const chunks = (await call(codex, "raise", { kind: "chunks", body: { task: id, chunks: [{ title: "Parser" }, { title: "Examples" }] } })).chunks as [string, string];
  const target = (i: number) => ({ kind: "chunk", id: chunks[i]! });
  await call(codex, "claim", target(0));
  f.write("date[1].ts", "first"); f.write("shared.ts", "both"); f.write("shell.ts", "shell"); f.write("own.ts", "owned");
  f.rpc.notify("item/completed", { threadId: "thr_1", turnId: "codex-1", item: { type: "fileChange", id: "edit", status: "completed",
    changes: [{ path: "own.ts", kind: { type: "add" }, diff: "" }] } });
  const peer = f.team.members.find(m => m.harness === "claude")!.sessionId;
  const q = f.sdk.last(), turn = q.inputs[0]!.uuid!;
  q.emit(assistant("contribution", [{ type: "tool_use", id: "write", name: "Write", input: { file_path: "shared.ts" } }],
    { user_message_uuid: turn }), toolResult("write", "saved"), result());
  await vi.waitFor(() => expect(f.repos.checkpoints.getCheckpoint(peer, turn)?.after).toBeTruthy(), { timeout: 5000 });
  f.write("scratch.md", "suggestion");
  const submitted = await codex.callTool({ name: "submit", arguments: { ...target(0), files: ["date[1].ts", "shared.ts", "shell.ts"], text: "Parser" } });
  const content = (submitted.content as {text: string}[])[0]!.text;
  expect(submitted.isError, content).toBeFalsy();
  const first = JSON.parse(content);
  expect(first).toMatchObject({ revisionId: expect.stringMatching(/^[a-f0-9]{40,64}$/), tree: expect.any(String),
    files: ["date[1].ts", "own.ts", "shared.ts", "shell.ts"], undeclared: ["own.ts"], suggestions: ["scratch.md"],
    overlaps: expect.arrayContaining([{ path: "shared.ts", agent: peer, certainty: "certain" }, { path: "shell.ts", agent: peer, certainty: "possible" }]) });
  expect(await git(cwd, ["rev-parse", "refs/terret/team/" + teamId + "/rev/" + first.id])).toBe(first.revisionId + "\n");
  await call(codex, "claim", target(1));
  f.write("date[1].ts", "last"); f.write("example.txt", "example");
  const last = await call(codex, "submit", { ...target(1), files: ["example.txt"], text: "Examples" });
  const final = await f.client.request("team.submission", { teamId, id: last.taskSubmissionId });
  expect(final).toMatchObject({ task: id, chunk: null, author: owner, undeclared: ["own.ts"], suggestions: expect.arrayContaining(["scratch.md"]) });
  expect(final.files).toEqual(["date[1].ts", "example.txt", "own.ts", "shared.ts", "shell.ts"]);
  expect(await git(cwd, ["show", final.revisionId + ":date[1].ts"])).toBe("last\n");
  const ref = { kind: "diff", id: final.revisionId };
  const list = await call(codex, "read", ref);
  expect(list.files.map((f: {path: string}) => f.path)).toEqual(final.files);
  expect(JSON.stringify(list)).not.toContain('"diff"');
  expect(await call(codex, "read", { ...ref, file: "date[1].ts" })).toMatchObject({ files: [{ path: "date[1].ts" }], change: { diff: expect.stringContaining("+last") } });
  await expect(call(codex, "read", { ...ref, file: "scratch.md" })).rejects.toThrow(/listed|Choose/);
  await expect(call(codex, "read", { kind: "diff", id: "HEAD" })).rejects.toThrow(/submission/);
  expect(await f.needs()).toMatchObject([{ work: { kind: "review_needed", taskId: id, submissionId: final.id } }]);
  const reviewId = await f.claimReview(id, final.id);
  f.write("date[1].ts", "after review");
  await f.action({ type: "submitReview", id: reviewId, criteria: pass });
  await vi.waitFor(async () => expect(await f.needs()).toMatchObject([{ work: { kind: "changed_since_review", taskId: id, reviewedTree: final.tree } }]), { timeout: 5000 });
  const drift = (await f.needs())[0]!.work!;
  if (drift.kind !== "changed_since_review") throw new Error("missing drift");
  expect((await f.client.request("team.get", { teamId })).tasks[0]).toMatchObject({ awaitingAcceptance: true });
  const params = { teamId, id: final.id, acceptance: { taskId: id, tree: drift.tree } };
  f.write("date[1].ts", "edited after candidate was pinned");
  expect(await f.client.request("team.revisionDiff", params)).toMatchObject({ files: [{ path: "date[1].ts" }] });
  expect(await f.client.request("team.revisionDiff", { ...params, file: "date[1].ts" })).toMatchObject({
    change: { diff: expect.stringMatching(/-last[\s\S]*\+after review/) },
  });
  await expect(f.action({ type: "acceptAnyway", id, submissionId: final.id, tree: "old" })).rejects.toThrow(/Refresh/);
  await f.action({ type: "acceptAnyway", id, submissionId: final.id, tree: drift.tree });
  expect(await f.needs()).toEqual([]);
  await expect(f.client.request("team.revisionDiff", params)).rejects.toThrow(/Refresh/);
  await f.action({ type: "reopen", id });
  expect((await f.client.request("team.get", { teamId })).tasks[0]?.state).toBe("open");
});

it.each([
  { delivery: "echoed assignment", assigned: true, folded: false },
  { delivery: "folded assignment", assigned: true, folded: true },
  { delivery: "folded task offer", assigned: false, folded: true },
  { delivery: "claim before the echo", assigned: false, folded: false },
])("captures a claim and submission in a dormant Claude member's first fabric turn ($delivery)", async ({ assigned, folded }) => {
  const f = await fixture();
  const cwd = f.project.path, file = join(cwd, "sum.mjs");
  const sum = (empty: string) => writeFileSync(file, `export function sum(list) {
  if (list.length === 0) return ${empty};
  return list.reduce((total, item) => total + item, 0);
}
`);
  await git(cwd, ["init", "-q"]);
  sum("null");
  const team = await f.create(), teamId = team.id;
  const agent = team.members.find(m => m.harness === "claude")!.sessionId;
  const host = f.server.teams["team"](teamId).host;
  const decision = TeamDecision.parse(value(host.userAction({ type: "raise", kind: "new_task",
    body: { title: "Return zero for an empty list", acceptanceCriteria: ["sum([]) returns 0"], expectedPaths: ["sum.mjs"] } })));
  const id = decision.tasks![0]!;
  if (assigned) await f.client.request("team.workAction", { teamId, action: { type: "assign", kind: "task", id, expectedOwner: null, agent } });
  await f.client.request("team.post", { teamId, thread: "general", needsReply: false, text: "@Mira fix the empty-list return and submit." });
  expect(f.sdk.queries).toHaveLength(0);
  sum("undefined");
  f.server.teams.advance(2000);
  await vi.waitFor(() => expect(f.sdk.last()?.inputs).toHaveLength(1), { timeout: 5000 });
  const q = f.sdk.last(), dispatch = q.inputs[0]!, turnId = dispatch.uuid!;
  expect(dispatch.client_composed).toBe(true);
  if (assigned) expect(JSON.stringify(dispatch.message.content)).toContain(id + " was assigned to you");
  const repos = f.server.sessions.repos;
  // The real CLI has time to start up before its first assistant frame confirms the dispatch.
  await vi.waitFor(() => expect(repos.checkpoints.getCheckpoint(agent, turnId)?.beforePretaken).toBe(false), { timeout: 5000 });
  const tools = await f.claudeTools();
  const claim = () => call(tools, "claim", { kind: "task", id });
  if (!assigned && !folded) await claim();
  if (folded) q.emit(assistant("autonomous", []));
  q.emit(assistant("guide", [{ type: "tool_use", name: "mcp__terret__terret_guide", id: "guide", input: { topic: "team" } }],
    { user_message_uuids: [turnId] }));
  expect((await tools.callTool({ name: "terret_guide", arguments: { topic: "team" } })).isError).toBeFalsy();
  if (assigned || folded) await claim();
  sum("0");
  q.emit(toolResult("guide", "read"), assistant("edit", [{ type: "tool_use", name: "Edit", id: "edit",
    input: { file_path: file, old_string: "undefined", new_string: "0" } }]), toolResult("edit", "saved"));
  const submitted = await call(tools, "submit", { kind: "task", id, files: ["sum.mjs"], text: "Fixed the empty-list return." });
  expect(submitted).toMatchObject({ turnId, revisionId: expect.any(String), tree: expect.any(String) });
  const checkpoint = repos.checkpoints.getCheckpoint(agent, turnId)!;
  expect(checkpoint).toMatchObject({ beforePretaken: !folded, after: null });
  const base = (await f.client.request("team.get", { teamId })).tasks[0]!.baseline;
  if (!folded) expect(base).toBe(checkpoint.before);
  expect((await git(cwd, ["rev-parse", submitted.revisionId + "^"])).trim()).toBe(base);
  expect(await treeHash(cwd, submitted.revisionId)).toBe(submitted.tree);
  const { change } = await f.client.request("team.revisionDiff", { teamId, id: submitted.id, file: "sum.mjs" });
  expect(change?.diff).toContain(`-  if (list.length === 0) return ${folded ? "null" : "undefined"};`);
  expect(change?.diff).toContain("+  if (list.length === 0) return 0;");
  q.emit(result());
});

it("pins an assignment to the notice turn and attaches the independent reviewer's before tree", async () => {
  const f = await setup();
  const { teamId, team, codex, owner, cwd } = f;
  const peer = team.members.find(m => m.harness === "claude")!.sessionId;
  await vi.waitFor(() => expect(f.sdk.last().inputs).toHaveLength(1));
  const kickoff = f.sdk.last();
  hold(f.server.sessions, peer);
  kickoff.emit(assistant("kickoff", [], { user_message_uuid: kickoff.inputs[0]!.uuid }), result());
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.server.sessions, "test", peer).view.activeTurnId).toBeNull());
  const id = await f.task(codex);
  f.finishCodex();
  await vi.waitFor(() => expect(f.presence(owner)).toBe("idle"));
  f.write("clock.ts", "before assignment");
  await f.action({ type: "assign", kind: "task", id, expectedOwner: null, agent: owner });
  f.server.teams.advance(2000);
  await vi.waitFor(() => expect(f.rpc.calls("turn/start")).toHaveLength(2), { timeout: 5000 });
  const baseRef = "refs/terret/team/" + teamId + "/base/" + id;
  await vi.waitFor(async () => expect(await git(cwd, ["show", baseRef + ":clock.ts"])).toBe("before assignment\n"), { timeout: 5000 });
  f.write("clock.ts", "work across turns"); f.finishCodex();
  await vi.waitFor(() => expect(f.presence(owner)).toBe("idle"));
  await f.client.request("session.send", { sessionId: owner, input: text("Submit the change") });
  const work = await call(codex, "submit", { kind: "task", id, text: "Ready", files: ["clock.ts"] });
  const page = await f.client.request("team.revisionDiff", { teamId, id: work.id, file: "clock.ts" });
  expect(page.change?.diff).toContain("-before assignment"); expect(page.change?.diff).toContain("+work across turns");
  f.write("outside.txt", "present during checks");
  const { turnId: turn } = await f.client.request("session.send", { sessionId: peer, input: text("Review the date parser") });
  expect(turn).toEqual(expect.any(String));
  await vi.waitFor(() => expect(f.sdk.last().inputs.at(-1)?.uuid).toBe(turn));
  const q = f.sdk.last();
  q.emit(assistant("bound", [], { user_message_uuid: turn }));
  const reviewer = await f.claudeTools(), review = await call(reviewer, "claim", { kind: "review", id });
  const recorded = await call(reviewer, "submit", { kind: "review", id: review.id, criteria: pass });
  const before = f.repos.checkpoints.getCheckpoint(peer, turn!)!.before;
  expect(recorded.checksState).toEqual({ tree: await treeHash(cwd, before), otherChangedFiles: ["outside.txt"] });
  expect((await f.client.request("team.get", { teamId })).tasks[0]?.state).toBe("complete");
});

it("uses the assignee's previous after when a private turn submits before the assignment notice arrives", async () => {
  const f = await setup(true, [theo]);
  const id = await f.task(f.codex);
  f.write("clock.ts", "last completed turn");
  f.finishCodex();
  await vi.waitFor(() => expect(f.repos.checkpoints.getCheckpoint(f.owner, "codex-1")?.after).toBeTruthy(), { timeout: 5000 });
  const previous = f.repos.checkpoints.getCheckpoint(f.owner, "codex-1")!.after;
  f.write("clock.ts", "private turn starts");
  await f.client.request("session.send", { sessionId: f.owner, input: text("Finish the date parser") });
  await f.action({ type: "assign", kind: "task", id, expectedOwner: null, agent: f.owner });
  f.write("clock.ts", "fixed");
  const submitted = await call(f.codex, "submit", { kind: "task", id, files: ["clock.ts"] });
  expect((await git(f.cwd, ["rev-parse", submitted.revisionId + "^"])).trim()).toBe(previous);
  expect((await f.client.request("team.get", { teamId: f.teamId })).tasks[0]?.baseline).toBe(previous);
});

it("publishes one text-only task when two chunks finish together and preserves it on retry", async () => {
  const f = await setup(false, [theo]);
  const id = await f.task(f.codex);
  await call(f.codex, "claim", { kind: "task", id });
  const split = await call(f.codex, "raise", { kind: "chunks", body: { task: id, chunks: [{ title: "Examples" }, { title: "Reference" }] } });
  const chunks = (split.chunks as string[]).map((id, i) => ({ kind: "chunk", id, files: [i ? "ref.md" : "dates.md"], text: i ? "Defined UTC." : "Added a date." }));
  for (const c of chunks) await call(f.codex, "claim", { kind: c.kind, id: c.id });
  const results = await Promise.all(chunks.map(c => call(f.codex, "submit", c)));
  const finished = results.filter(r => r.taskSubmissionId);
  expect(finished).toHaveLength(1);
  const taskSubmissionId = finished[0].taskSubmissionId;
  expect(await f.client.request("team.submission", { teamId: f.teamId, id: taskSubmissionId })).toMatchObject({
    tree: null, revisionId: null, files: ["dates.md", "ref.md"], text: "Examples: Added a date.\nReference: Defined UTC.",
  });
  const retry = chunks.find(c => c.id === finished[0].chunk)!;
  expect(await call(f.codex, "submit", retry)).toMatchObject({ id: finished[0].id, taskSubmissionId });
  expect(await f.needs()).toHaveLength(1);
});

it("reviews a corrective child against the parent revision and checks the family against the passed fix", async () => {
  const f = await setup(true, [theo]);
  const { codex, teamId } = f, id = await f.task(codex);
  await call(codex, "claim", { kind: "task", id });
  f.write("parse.ts", "local time"); f.write("format.ts", "parent formatter");
  const parent = await call(codex, "submit", { kind: "task", id, files: ["parse.ts", "format.ts"] });
  const review = await f.claimReview(id, parent.id);
  await f.action({ type: "submitReview", id: review, criteria: [
    { criterion: "Reads a date", passed: false, evidence: "UTC fixture failed.", findings: ["Read UTC dates"] },
  ] });
  const child = (await f.client.request("team.get", { teamId })).tasks.find(t => t.parent === id)!;
  expect(child.baseline).toBe(parent.revisionId);
  f.write("parse.ts", "UTC time"); f.write("utc.test.ts", "UTC fixture"); f.write("format.ts", "parent work in progress");
  const paths = ["parse.ts", "utc.test.ts", "format.ts"];
  f.rpc.notify("item/completed", { threadId: "thr_1", turnId: "codex-1", item: { type: "fileChange", id: "fix", status: "completed",
    changes: paths.map(path => ({ path, kind: { type: "update" }, diff: "" })) } });
  await vi.waitFor(() => expect(f.repos.checkpoints.editsInFolder(f.cwd, 0)).toHaveLength(3));
  const fix = await call(codex, "submit", { kind: "task", id: child.id, files: ["parse.ts"] });
  expect(fix).toMatchObject({ files: ["parse.ts", "utc.test.ts"], undeclared: ["utc.test.ts"], suggestions: [] });
  expect((await git(f.cwd, ["rev-parse", fix.revisionId + "^"])).trim()).toBe(parent.revisionId);
  expect((await f.client.request("team.revisionDiff", { teamId, id: fix.id, file: "parse.ts" })).change?.diff).toContain("-local time");
  f.write("format.ts", "parent formatter");
  const capture = vi.spyOn(f.server.sessions.revisions, "acceptance");
  const second = await f.claimReview(child.id, fix.id);
  await f.action({ type: "submitReview", id: second, criteria: pass });
  await f.server.teams.closeTeam(teamId);
  expect(capture).toHaveBeenCalledWith(f.cwd, teamId, expect.any(String), [parent.revisionId, fix.revisionId], expect.arrayContaining(paths));
  expect((await f.client.request("team.get", { teamId })).tasks.map(t => t.state)).toEqual(["complete", "complete"]);
  expect(await f.needs()).toEqual([]);
});

it("routes declined and stuck claims through user assignments and a text-only finding through its dispute ruling", async () => {
  const f = await setup(false);
  const { teamId, team, owner, codex } = f;
  const peer = team.members.find(m => m.harness === "claude")!.sessionId;
  await f.client.request("team.setRole", { teamId, sessionId: peer, role: "Reviewer" });
  f.finishCodex();
  await vi.waitFor(() => expect(f.presence(owner)).toBe("idle"));
  const id = await f.task(codex);
  f.server.teams.advance(2000);
  await vi.waitFor(() => expect(f.rpc.calls("turn/start")).toHaveLength(2));
  f.finishCodex();
  await vi.waitFor(async () => expect(await f.needs()).toMatchObject([{ work: { kind: "all_declined", taskId: id } }]));
  const assign = (expectedOwner: string | null, agent: string | null) => f.action({ type: "assign", kind: "task", id, expectedOwner, agent });
  await assign(null, owner);
  expect(await f.needs()).toEqual([]);
  await f.client.request("team.setRole", { teamId, sessionId: peer, role: "Contributor" });
  async function stuck(agent: string) {
    f.server.teams.presence(agent, "blocked", false); f.server.teams.advance(600_001);
    expect(await f.needs()).toContainEqual(expect.objectContaining({ work: expect.objectContaining({ kind: "stuck_claim", agent, id, target: "task" }) }));
  }
  await stuck(owner); await assign(owner, peer);
  await stuck(peer); await assign(peer, null);
  expect((await f.needs()).some(c => c.kind === "stuck_claim")).toBe(false);
  f.server.teams.presence(owner, "idle", false); await call(codex, "claim", { kind: "task", id });
  const s = await call(codex, "submit", { kind: "task", id, text: "Written description", files: ["notes.txt"] });
  expect(s).toMatchObject({ revisionId: null, tree: null, text: "Written description" });
  await expect(call(codex, "read", { kind: "diff", id: s.id })).rejects.toThrow(/text-only/);
  f.server.teams.presence(peer, "offline", false);
  const reviewId = await f.claimReview(id, s.id);
  await f.action({ type: "submitReview", id: reviewId, criteria: [{ ...pass[0]!, passed: false, findings: ["UTC case"], evidence: "Missing UTC example." }] });
  const task = (await f.client.request("team.get", { teamId })).tasks.find(t => t.id === id)!;
  const finding = task.findings[0]!;
  const dispute = await call(codex, "raise", { kind: "dispute", body: { finding: finding.id } });
  const card = (await f.needs()).find(c => c.decisionId === dispute.id)!;
  expect(card.kind).toBe("dispute");
  await f.client.request("team.rule", { teamId: card.teamId, decisionId: card.decisionId!, approve: false });
  const after = (await f.client.request("team.get", { teamId })).tasks;
  expect(after.find(t => t.id === id)).toMatchObject({ state: "complete", findings: [{ state: "dismissed" }] });
  expect(after.find(t => t.id === finding.child)?.state).toBe("dismissed");
});

it("reports a member's background subagent to the team until it finishes", async () => {
  const f = await setup();
  const peer = f.team.members.find(m => m.harness === "claude")!.sessionId;
  const reported = vi.spyOn(f.server.teams.memberTeam(peer)!.host, "setPresence");
  await vi.waitFor(() => expect(f.sdk.last().inputs).toHaveLength(1));
  const q = f.sdk.last();
  q.emit(assistant("kickoff", [{ type: "tool_use", id: "agent", name: "Agent", input: { description: "Survey", prompt: "Survey", run_in_background: true } }],
    { user_message_uuid: q.inputs[0]!.uuid }),
    toolResult("agent", "Async agent launched successfully.", { tool_use_result: { status: "async_launched", agentId: "task" } }),
    { type: "system", subtype: "task_started", task_id: "task", tool_use_id: "agent", description: "Survey" }, result());
  await vi.waitFor(() => expect(reported).toHaveBeenLastCalledWith(peer, "idle", true));
  q.emit({ type: "system", subtype: "task_notification", task_id: "task", status: "completed", summary: "Done" });
  await vi.waitFor(() => expect(reported).toHaveBeenLastCalledWith(peer, "idle", false));
});
