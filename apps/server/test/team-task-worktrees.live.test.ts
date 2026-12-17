import * as sessionOpsTranscript from "../src/session-transcript.ts";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { TerretClient } from "@terret/client-sdk";
import { listWorktrees } from "@terret/git";
import { git } from "../../../packages/git/src/git.ts";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { CodexHarness } from "../../../packages/harness-codex/src/harness.ts";
import { TeamDecision, type Item, type NeedsYouItem, type PendingRequest, type ResultOf, type TeamDetail } from "@terret/protocol";
import { expect, it, vi } from "vitest";
import { TerretServer } from "../src/server.ts";

const scripts = [
  { agent: "Mira", file: "greet/greet.mjs", before: "Hello.", after: "Hello, team!" },
  { agent: "Theo", file: "farewell/farewell.mjs", before: "Goodbye.", after: "Goodbye, team!" },
] as const;
const goal = "Work only on your assigned script in its task folder. Wait for the user's start message. Review the other agent's submission when asked.";
const names = (output: string) => output.split("\0").filter(Boolean);
type Tool = Extract<Item, { kind: "tool" }>;
type TurnStart = Parameters<TerretServer["sessions"]["checkpoints"]["assign"]>;
type TaskRun = {
  id: string; file: string; owner: string; reviewer: string;
  estimate?: ResultOf<"team.estimateWorktree">; folder?: string; branch?: string; base?: string; sparsePaths?: string[];
  filesChanged?: string[]; userAccepted?: string;
  merge?: { commit: string; parents: string[]; files: string[]; fileCount: number; preview: ResultOf<"team.previewMerge"> };
  removal: ResultOf<"team.removeWorktree">[];
};
type Prompt = { sessionId: string; id: string; turnId: string | null; kind: PendingRequest["kind"]; detail: string;
  response?: "allow" | "deny"; error?: string };
type Observations = {
  tasks: TaskRun[]; prompts: Prompt[]; replies: Promise<void>[]; flags: Map<string, NeedsYouItem>;
  main: { phase: string; seconds: number; samples: number; head: string; status: string[] }[];
  mainCleanBeforeMerge?: boolean; remainingWorktrees?: string[];
};

async function seed(cwd: string) {
  for (const { file, before } of scripts) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), `console.log("${before}");\n`);
  }
  await git(cwd, ["init", "-qb", "main"]);
  // The fixture also receives two unattended commits through the merge route.
  await git(cwd, ["config", "--local", "commit.gpgSign", "false"]);
  await git(cwd, ["add", "--", ...scripts.map(s => s.file)]);
  await git(cwd, ["-c", "user.name=Task worktrees", "-c", "user.email=terret-test@example.invalid", "commit", "--no-gpg-sign", "-qm", "Seed greeting and farewell"]);
  return (await git(cwd, ["rev-parse", "HEAD"])).trim();
}

async function changedFiles(folder: string, base: string) {
  const [tracked, untracked] = await Promise.all([
    git(folder, ["diff", "--no-renames", "--name-only", "-z", base]),
    git(folder, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);
  return [...new Set(names(tracked + untracked))].sort();
}

function permission(r: PendingRequest, cwd: string, task?: TaskRun) {
  const ownFile = (p: unknown) => typeof p === "string" && !!task?.folder && relative(join(task.folder, task.file), resolve(cwd, p)) === "";
  switch (r.kind) {
    case "tool": return { detail: r.name, allow: r.name.startsWith("mcp__terret__") || r.name === "ToolSearch" ||
      (r.name === "Read" && ownFile((r.input as { file_path?: unknown } | null)?.file_path)) };
    case "file_change": return { detail: r.changes.map(c => c.path).join(", "), allow: r.changes.length > 0 &&
      r.changes.every(c => ownFile(c.path) && (!c.movePath || ownFile(c.movePath))) };
    case "mcp_elicitation": return { detail: r.server, allow: r.server === "terret" && r.mode === "form" };
    case "command": return { detail: r.command, allow: false };
    default: return { detail: r.reason ?? "", allow: false };
  }
}

/** Catch short-lived requests as well as ones already open when the client subscribes. */
async function watchRequests(client: TerretClient, team: TeamDetail, cwd: string, seen: Observations) {
  function respond(sessionId: string, r: PendingRequest) {
    if (seen.prompts.some(p => p.sessionId === sessionId && p.id === r.id && p.turnId === r.turnId)) return;
    const { allow, detail } = permission(r, cwd, seen.tasks.find(t => t.owner === sessionId));
    const decision = allow ? "allow" : "deny";
    const prompt: Prompt = { sessionId, id: r.id, turnId: r.turnId, kind: r.kind, detail };
    seen.prompts.push(prompt);
    seen.replies.push(client.request("session.respond", { sessionId, requestId: r.id, response: { kind: "decision", decision } })
      .then(() => { prompt.response = decision; }, err => { prompt.error = String(err); }));
  }
  client.on("session.event", ({ sessionId, event }) => { if (event.type === "request.opened") respond(sessionId, event.request); });
  for (const { sessionId } of team.members) {
    const { view } = await client.request("session.subscribe", { sessionId });
    for (const request of view.requests) respond(sessionId, request);
  }
}

function refusal(call: Tool) {
  const output = call.output ?? "";
  return /^([a-z_]+): /.exec(output)?.[1]
    ?? (/Invalid arguments for tool/i.test(output) ? "invalid_args" : undefined)
    ?? (call.status === "declined" || /the user declined this action/i.test(output) ? "declined" : undefined);
}

async function report(server: TerretServer, team: TeamDetail, starts: TurnStart[], seen: Observations, cwd: string) {
  const name = (id: string) => team.members.find(m => m.sessionId === id)?.displayName ?? id;
  const agents = Object.fromEntries(team.members.map(({ displayName, sessionId }) => {
    const { items, settings } = sessionOpsTranscript.subscribe(server.sessions, "team-report", sessionId).view;
    const toolCalls: Record<string, number> = {}, refusals: Record<string, number> = {};
    for (const item of items) {
      if (item.kind !== "tool") continue;
      const tool = item.name.replace(/^(?:mcp__terret__|terret\.)/, "");
      toolCalls[tool] = (toolCalls[tool] ?? 0) + 1;
      const reason = refusal(item);
      if (reason) {
        const key = tool + " " + reason;
        refusals[key] = (refusals[key] ?? 0) + 1;
      }
    }
    const turnFolders = starts.filter(([id]) => id === sessionId).map(([, folder, { turnId }]) =>
      ({ turnId, grantedFolder: relative(cwd, folder) ? folder : null }));
    const prompts = seen.prompts.filter(p => p.sessionId === sessionId);
    return [displayName, { sessionId, settings, turns: turnFolders.length, turnFolders, toolCalls, refusals, prompts,
      approvals: prompts.filter(p => p.response === "allow").length }];
  }));
  const board = server.teams.get(team.id).tasks;
  const tasks = await Promise.all(seen.tasks.map(async run => {
    const task = board.find(t => t.id === run.id);
    // On a timeout the most interesting edits may still be on disk, without a submission.
    let filesError: string | undefined;
    if (run.folder && run.base && existsSync(join(run.folder, ".git"))) {
      try { run.filesChanged = await changedFiles(run.folder, run.base); }
      catch (err) { filesError = String(err); }
    }
    const reviews = task?.reviews.filter(r => r.reviewer === run.reviewer && r.submissionId === task.submission?.id) ?? [];
    const review = reviews.findLast(r => r.state === "submitted");
    return { ...run, filesError, owner: name(run.owner), reviewer: name(run.reviewer), state: task?.state, worktree: task?.worktree,
      criteria: task?.acceptanceCriteria, submission: task?.submission, reviews, findings: task?.findings, acceptedRevision: task?.acceptedRevision,
      reviewOutcome: review ? (review.criteria?.every(c => c.passed) ? "passed" : "changes requested") : "pending" };
  }));
  return { agents, tasks };
}

async function exercise(server: TerretServer, client: TerretClient, team: TeamDetail, cwd: string, dataDir: string,
  seedHead: string, start: number, seen: Observations) {
  const teamId = team.id, deadline = start + 540_000;
  const mira = team.members.find(m => m.displayName === "Mira")!.sessionId;
  const theo = team.members.find(m => m.displayName === "Theo")!.sessionId;
  const board = () => client.request("team.get", { teamId });
  const post = (text: string) => client.request("team.post", { teamId, thread: "general", needsReply: false, text });
  async function sampleMain(phase: string, beforeMerge = true) {
    const rows = names(await git(cwd, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"]));
    const head = rows.find(row => row.startsWith("# branch.oid "))!.slice("# branch.oid ".length);
    const status = rows.filter(row => !row.startsWith("# "));
    if (beforeMerge) seen.mainCleanBeforeMerge = seen.mainCleanBeforeMerge !== false && !status.length && head === seedHead;
    const last = seen.main.at(-1);
    if (last?.phase === phase && last.head === head && JSON.stringify(status) === JSON.stringify(last.status)) last.samples++;
    else seen.main.push({ phase, seconds: Math.round((performance.now() - start) / 1000), samples: 1, head, status });
    return status;
  }
  async function until<T>(phase: string, read: () => Promise<T | undefined>) {
    while (performance.now() < deadline) {
      await sampleMain(phase);
      const result = await read();
      if (result !== undefined) return result;
      await delay(1000);
    }
    throw new Error("Timed out waiting for " + phase);
  }
  async function waitForIdle() {
    await until("turns to finish", async () => {
      const sessions = await Promise.all(team.members.map(({ sessionId }) => client.request("session.subscribe", { sessionId })));
      if (sessions.every(s => !s.view.activeTurnId && !s.view.requests.length)) return true;
    });
  }
  async function acceptChangedRevisions() {
    for (const card of await client.request("needsYou.list", { teamId })) {
      if (card.kind === "main_copy") seen.flags.set(card.id, card);
      const work = card.work;
      if (work?.kind !== "changed_since_review") continue;
      const run = seen.tasks.find(t => t.id === work.taskId);
      if (!run) continue;
      await client.request("team.workAction", { teamId, action: { type: "acceptAnyway", id: run.id, submissionId: work.submissionId, tree: work.tree } });
      run.userAccepted = work.submissionId;
    }
  }

  await sampleMain("setup");
  await watchRequests(client, team, cwd, seen);
  await client.request("team.hold", { sessionId: theo });
  // The Board's "Approve tasks" action creates both tasks from one plan.
  const specs = scripts.map(({ file, after }) => ({ title: "Update " + basename(file), expectedPaths: [file],
    acceptanceCriteria: [`node ${file} prints "${after}".`] }));
  await client.request("session.send", { sessionId: mira, input: [{ type: "text",
    text: "Use Terret raise(kind=plan) with this exact body, then end your turn. " + JSON.stringify({ tasks: specs }) }] });
  const card = await until("the two-task plan", async () =>
    (await client.request("needsYou.list", { teamId })).find(c => c.kind === "plan" && c.decisionId));
  await client.request("team.hold", { sessionId: mira });
  await waitForIdle();
  const approved = TeamDecision.parse(await client.request("team.rule", { teamId: card.teamId, decisionId: card.decisionId!, approve: true }));
  const created = (await board()).tasks.filter(t => approved.tasks?.includes(t.id));
  // The estimate needs a task id. Holding the team keeps both folders uncreated until the user assigns them.
  for (const { agent, file } of scripts) {
    const task = created.find(t => t.expectedPaths.length === 1 && t.expectedPaths[0] === file);
    if (!task || created.length !== 2 || task.acceptanceCriteria.length !== 1 || task.dependencies.length) {
      throw new Error("Expected two independent, single-criterion tasks in the approved plan: " + JSON.stringify(created));
    }
    const run: TaskRun = { id: task.id, file, owner: agent === "Mira" ? mira : theo, reviewer: agent === "Mira" ? theo : mira, removal: [] };
    seen.tasks.push(run);
    run.estimate = await client.request("team.estimateWorktree", { teamId, taskId: task.id });
    expect(existsSync(run.estimate.folder), "Estimate before the first assignment").toBe(false);
  }
  for (const run of seen.tasks) {
    await client.request("team.workAction", { teamId, action: { type: "assign", kind: "task", id: run.id, expectedOwner: null, agent: run.owner } });
    const tree = (await board()).tasks.find(t => t.id === run.id)?.worktree;
    const expected = join(dataDir, "worktrees", basename(cwd), "task-" + run.id.slice(0, 8));
    expect(tree?.folder).toBe(expected);
    run.folder = realpathSync(expected);
    expect(relative(expected, (await git(run.folder, ["rev-parse", "--show-toplevel"])).trim())).toBe("");
    run.branch = (await git(run.folder, ["branch", "--show-current"])).trim();
    run.base = (await git(run.folder, ["rev-parse", "HEAD"])).trim();
    run.sparsePaths = (await git(run.folder, ["sparse-checkout", "list"])).trim().split(/\r?\n/);
    expect(run.sparsePaths).toEqual([dirname(run.file)]);
    expect(existsSync(join(run.folder, run.file))).toBe(true);
    const other = scripts.find(s => s.file !== run.file)!;
    expect(existsSync(join(run.folder, dirname(other.file)))).toBe(false);
  }
  const edits = scripts.map(s => `${s.agent}, make ${s.file} print "${s.after}".`).join(" ");
  await post(`@everyone Start in your assigned task folder. ${edits} Submit your relative file path with Terret, then end your turn.`);
  await Promise.all(team.members.map(({ sessionId }) => client.request("team.resume", { sessionId })));
  await until("both submissions", async () => {
    const { tasks } = await board();
    if (seen.tasks.every(run => tasks.find(t => t.id === run.id)?.submission?.author === run.owner)) return true;
  });
  await post(`@Theo review Mira's task ${seen.tasks[0]!.id}. @Mira review Theo's task ${seen.tasks[1]!.id}. Claim the review, read its Terret file diff, then submit evidence and a pass or finding. Fix and cross-review any corrective tasks.`);
  await until("cross-reviews and acceptance", async () => {
    await acceptChangedRevisions();
    const { tasks } = await board();
    if (seen.tasks.every(run => {
      const t = tasks.find(t => t.id === run.id)!;
      return t.state === "complete" && t.acceptedRevision && t.reviews.some(r =>
        r.reviewer === run.reviewer && r.state === "submitted" && r.submissionId === t.submission?.id);
    })) return true;
  });
  // End the last review turns before merging. A main-copy check must see only agent work.
  await Promise.all(team.members.map(({ sessionId }) => client.request("team.hold", { sessionId })));
  await waitForIdle();
  await server.teams.folderTurns.settled();
  // The final acceptance check can post its card after the Board first shows completion.
  await acceptChangedRevisions();
  await sampleMain("before merge");
  expect(seen.main.filter(s => s.status.length || s.head !== seedHead), "Main checkout edits before merging").toEqual([]);

  let parent = seedHead;
  for (const run of seen.tasks) {
    run.filesChanged = await changedFiles(run.folder!, run.base!);
    const task = (await board()).tasks.find(t => t.id === run.id)!;
    const params = { teamId, taskId: run.id, revision: task.acceptedRevision! };
    const preview = await client.request("team.previewMerge", params);
    await client.request("team.mergeAcceptedRevision", { ...params, target: preview.target });
    const commit = (await git(cwd, ["rev-parse", "refs/heads/main"])).trim();
    const parents = (await git(cwd, ["show", "-s", "--format=%P", commit])).trim().split(" ");
    const files = names(await git(cwd, ["diff", "--no-renames", "--name-only", "-z", parent, commit]));
    run.merge = { commit, parents, files, fileCount: files.length, preview };
    expect(parents, "Exactly one squash commit on main").toEqual([parent]);
    expect(commit).not.toBe(params.revision);
    expect(files).toEqual([run.file]);
    expect(await git(cwd, ["rev-parse", commit + ":" + run.file])).toBe(await git(cwd, ["rev-parse", params.revision + ":" + run.file]));
    expect(await sampleMain("merged " + run.file, false)).toEqual([]);
    parent = commit;
  }
  for (const run of seen.tasks) {
    const retryUntil = Math.min(deadline, performance.now() + 30_000);
    do {
      const result = await client.request("team.removeWorktree", { teamId, taskId: run.id });
      run.removal.push(result);
      if (result.state === "removed") break;
      await delay(1000);
    } while (performance.now() < retryUntil);
  }
  seen.remainingWorktrees = (await listWorktrees(cwd)).map(({ path }) => resolve(path));
  for (const run of seen.tasks) {
    expect(run.removal.at(-1)?.state).toBe("removed");
    expect(existsSync(run.folder!)).toBe(false);
  }
  expect(seen.remainingWorktrees.map(path => relative(cwd, path))).toEqual([""]);
  expect(await sampleMain("folders removed", false)).toEqual([]);
}

it.skipIf(process.env.TERRET_LIVE !== "1")("two agents submit, cross-review and merge in separate sparse worktrees", async () => {
  const start = performance.now();
  // A sibling under the user's home exercises the grant outside the CLIs' implicit temp roots.
  const root = realpathSync(mkdtempSync(join(homedir(), "terret-team-live-")));
  const cwd = join(root, "project"), dataDir = join(root, "data");
  const seen: Observations = { tasks: [], prompts: [], replies: [], flags: new Map(), main: [] };
  let server: TerretServer | undefined, client: TerretClient | undefined, team: TeamDetail | undefined;
  let starts: TurnStart[] = [];
  try {
    const seedHead = await seed(cwd);
    const ctx = { log() {} };
    server = new TerretServer({ dataDir, harnesses: [new ClaudeHarness(ctx), new CodexHarness(ctx)] });
    await server.start();
    // The real checkpointer receives the session's granted folder at turn start, even if ownership changes mid-turn.
    // The server creates it in start().
    starts = vi.spyOn(server.sessions.checkpoints, "assign").mock.calls;
    client = new TerretClient({ url: `ws://127.0.0.1:${server.port}`, token: server.token, client: { kind: "test", name: "Task worktrees live" } });
    await client.connect();
    await client.request("settings.set", { integrations: { enabled: true } });
    const project = await client.request("project.add", { path: cwd });
    const { models } = await client.request("harness.catalog", { harness: "claude", cwd });
    const haiku = models.find(m => m.id === "haiku") ?? models.find(m => /haiku/i.test(m.id) || /haiku/i.test(m.label));
    if (!haiku) throw new Error("No Haiku in the Claude catalog");
    const effort = ["low", "medium", "high", "xhigh", "max"].find(e => haiku.efforts.some(o => o.id === e)) ?? "low";
    client.on("needsYou.updated", card => { if (card.kind === "main_copy") seen.flags.set(card.id, card); });
    team = await client.request("team.create", { projectId: project.id, goal, defaultWorkspace: "worktree", agents: [
      { harness: "claude", displayName: "Mira", model: haiku.id, effort, mode: "auto-edit" },
      { harness: "codex", displayName: "Theo", effort: "low", mode: "ask" },
    ] });
    try { await exercise(server, client, team, cwd, dataDir, seedHead, start, seen); }
    finally { await client.request("team.stop", { teamId: team.id }); }
  } finally {
    try {
      await Promise.all(seen.replies);
      console.info(JSON.stringify({ scenario: "per-task-partial-worktrees", ...server && team && await report(server, team, starts, seen, cwd),
        mainCheckout: seen.main, mainCleanBeforeMerge: seen.mainCleanBeforeMerge, mainCopyFlags: [...seen.flags.values()], remainingWorktrees: seen.remainingWorktrees,
        wallSeconds: Math.round((performance.now() - start) / 1000) }));
    } finally {
      client?.close();
      try { await server?.stop(); } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
    }
  }
}, 600_000);
