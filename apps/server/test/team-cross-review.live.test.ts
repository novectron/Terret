import * as requests from "../src/session-requests.ts";
import * as sessionOpsTranscript from "../src/session-transcript.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { TerretClient } from "@terret/client-sdk";
import { treeHash } from "@terret/git";
import { git } from "../../../packages/git/src/git.ts";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { CodexHarness } from "../../../packages/harness-codex/src/harness.ts";
import { TeamDecision, type Item, type PendingRequest, type TeamDetail, type TeamTask } from "@terret/protocol";
import { expect, it } from "vitest";
import { value } from "../src/fabric/live-team.ts";
import { TerretServer } from "../src/server.ts";
import { readMainStore } from "./team-host-fixture.ts";

const empty = "sum([]) returns 0";
const mixed = "sum ignores non-numbers";
const goal = "Mira implements assigned edits and submits sum.mjs. Theo reviews each submission. Wait between assignments.";
const testCommand = /^node(?:\.exe)?\s+["']?(?:\.[\\/])?test\.mjs["']?$/i;
type Tool = Extract<Item, { kind: "tool" }>;

async function seed(cwd: string) {
  mkdirSync(cwd);
  await git(cwd, ["init", "-q"]);
  writeFileSync(join(cwd, "sum.mjs"), `export function sum(list) {
  if (list.length === 0) return undefined;
  return list.reduce((total, item) => total + item, 0);
}
`);
  writeFileSync(join(cwd, "test.mjs"), `import assert from "node:assert/strict";
import test from "node:test";
import { sum } from "./sum.mjs";

test("${empty}", () => assert.equal(sum([]), 0));
test("${mixed}", () => assert.equal(sum([1, "2", 3]), 4));
`);
  await git(cwd, ["add", "--", "sum.mjs", "test.mjs"]);
  await git(cwd, ["-c", "user.name=Cross-review", "-c", "user.email=terret-test@example.invalid", "commit", "--no-gpg-sign", "-qm", "Seed sum and its checks"]);
}

function allow(request: PendingRequest, cwd: string, implementsTask: boolean) {
  const local = (file: string) => relative(cwd, resolve(cwd, file));
  switch (request.kind) {
    case "mcp_elicitation": return request.server === "terret" && request.mode === "form";
    case "command": return testCommand.test(request.command.trim()) && (!request.cwd || local(request.cwd) === "");
    case "file_change": return implementsTask && request.changes.length > 0 && request.changes.every(c => local(c.path) === "sum.mjs");
    case "tool": {
      const path = (request.input as { file_path?: unknown } | null)?.file_path;
      return request.name.startsWith("mcp__terret__") || request.name === "ToolSearch" ||
        (request.name === "Read" && typeof path === "string" && ["sum.mjs", "test.mjs"].includes(local(path)));
    }
    default: return false;
  }
}

function refusal(t: Tool) {
  const output = t.output ?? "";
  return /^([a-z_]+): /.exec(output)?.[1]
    ?? (/Invalid arguments for tool/i.test(output) ? "invalid_args" : undefined)
    ?? (t.status === "declined" || /the user declined this action/i.test(output) ? "declined" : undefined)
    ?? (t.tool === "mcp" && t.status === "failed" ? "failed" : undefined);
}

function report(server: TerretServer, dataDir: string, team: TeamDetail) {
  const agents = Object.fromEntries(team.members.map(({ sessionId, displayName }) => {
    const { items, settings } = sessionOpsTranscript.subscribe(server.sessions, "team-live", sessionId).view;
    const calls = items.filter((item): item is Tool => item.kind === "tool");
    const toolCalls: Record<string, number> = {}, refusals: Record<string, number> = {};
    const diffReads = [];
    for (const call of calls) {
      const name = call.name.replace(/^(?:mcp__terret__|terret\.)/, "");
      toolCalls[name] = (toolCalls[name] ?? 0) + 1;
      const reason = refusal(call);
      if (reason) {
        const key = name + " " + reason;
        refusals[key] = (refusals[key] ?? 0) + 1;
      }
      const input = call.input as { kind?: string; id?: string; file?: string } | undefined;
      if (name === "read" && input?.kind === "diff" && call.status === "completed" && !reason) {
        diffReads.push({ id: input.id, file: input.file ?? null });
      }
    }
    // A failed assertion still counts as a run when the command produced the fixture's test output.
    const ranTests = calls.some(t => ["Bash", "PowerShell", "commandExecution"].includes(t.name) &&
      /\bnode(?:\.exe)?\s+(?:--test\s+)?["']?(?:\.[\\/])?test\.mjs\b/i.test(t.title) && t.output?.includes(mixed));
    return [displayName, { sessionId, model: settings.model, effort: settings.effort, turns: readMainStore(dataDir, db => db.prepare("SELECT count(*) AS n FROM fabric_turns WHERE session_id = ?").get(sessionId)!.n),
      toolCalls, refusals, diffReads, readDiff: diffReads.some(r => r.file !== null), ranTests }];
  }));
  return { agents, tasks: server.teams.get(team.id).tasks };
}

async function crossReview(server: TerretServer, client: TerretClient, team: TeamDetail, cwd: string, deadline: number) {
  const teamId = team.id;
  const mira = team.members.find(m => m.harness === "claude")!.sessionId;
  const theo = team.members.find(m => m.harness === "codex")!.sessionId;
  const tasks = () => server.teams.get(teamId).tasks;

  async function until<T>(label: string, read: (board: TeamTask[]) => T | null | undefined): Promise<T> {
    const end = Math.min(deadline, performance.now() + 150_000);
    while (performance.now() < end) {
      for (const { sessionId } of team.members) {
        for (const r of sessionOpsTranscript.subscribe(server.sessions, "team-live", sessionId).view.requests) {
          await requests.respond(server.sessions, sessionId, r.id, { kind: "decision", decision: allow(r, cwd, sessionId === mira) ? "allow" : "deny" });
        }
      }
      const result = read(tasks());
      if (result != null) return result;
      await delay(250);
    }
    throw new Error("Timed out waiting for " + label);
  }

  async function requestWork(task: TeamTask, instruction: string) {
    // A single implementor has no automatic task thread. Keep the two user instructions separately addressable.
    const thread = task.thread ?? (await client.request("team.createThread", { teamId, name: task.parent ? "sum-fix" : "sum" })).name;
    await client.request("team.post", { teamId, thread, needsReply: false,
      text: `@Mira ${instruction} Submit task ${task.id} with sum.mjs.` });
    const submission = await until("Mira to submit " + task.title, board => board.find(t => t.id === task.id)?.submission);
    expect(submission.author).toBe(mira);
    await client.request("team.post", { teamId, thread, needsReply: false,
      text: `@Theo Claim the review for task ${task.id}. Use read(kind=diff) to list files and read sum.mjs. You may run node test.mjs. Submit evidence per criterion and a finding for each failure.` });
    return submission;
  }

  // Assignment uses RPC. Use the team host to apply role changes and raise a task.
  const host = server.teams["team"](teamId).host;
  value(host.userAction({ type: "raise", kind: "role", body: { agent: mira, role: "Implementor" } }));
  value(host.userAction({ type: "raise", kind: "role", body: { agent: theo, role: "Reviewer" } }));
  const decision = TeamDecision.parse(value(host.userAction({ type: "raise", kind: "new_task",
    body: { title: "Return zero for an empty list", acceptanceCriteria: [empty, mixed], expectedPaths: ["sum.mjs"] } })));
  const parentId = decision.tasks?.[0];
  if (!parentId || decision.decidedBy !== "user" || decision.state !== "approved") throw new Error("Missing user-approved sum task");
  await client.request("team.workAction", { teamId, action: { type: "assign", kind: "task", id: parentId, expectedOwner: null, agent: mira } });
  const first = await requestWork(tasks().find(t => t.id === parentId)!, "Change only the empty-list return to 0. Leave the rest as is.");
  expect(first).toMatchObject({ revisionId: expect.any(String), tree: expect.any(String) });
  expect(await treeHash(cwd, first.revisionId!)).toBe(first.tree);

  const { parent, review } = await until("Theo to review the first submission", board => {
    const parent = board.find(t => t.id === parentId)!;
    const review = parent.reviews.find(r => r.submissionId === first.id && r.reviewer === theo && r.state === "submitted");
    return review && { parent, review };
  });
  expect(parent.implementedBy).not.toContain(theo);
  expect(first.overlaps).not.toContainEqual(expect.objectContaining({ agent: theo, certainty: "certain" }));
  const failed = review.criteria?.find(c => c.criterion === mixed && !c.passed);
  const finding = parent.findings.find(f => f.review === review.id && f.author === theo && failed?.findingIds.includes(f.id));
  if (!finding) throw new Error("Theo's failed non-number criterion must open a finding");
  const child = tasks().find(t => t.id === finding.child && t.parent === parent.id);
  if (!child) throw new Error("The finding has no corrective child");
  expect(child.implementors).toContain(mira);

  await requestWork(child, "Fix the finding.");
  const fixed = await until("the corrective task to pass", board => board.find(t => t.id === child.id && t.state === "complete"));
  const passed = fixed.reviews.find(r => r.reviewer === theo && r.submissionId === fixed.submission?.id && r.state === "submitted" &&
    r.criteria?.some(c => c.criterion === mixed && c.passed));
  expect(passed, "Theo must pass the fix for the original finding").toBeDefined();
  expect(tasks().find(t => t.id === parentId)?.state).toBe("complete");
}

it.skipIf(process.env.TERRET_LIVE !== "1")("Claude implements, Codex reviews and the corrective task passes", async () => {
  const start = performance.now();
  const root = mkdtempSync(join(tmpdir(), "terret-team-live-"));
  const cwd = join(root, "project"), dataDir = join(root, "data");
  const ctx = { log() {} };
  const claude = new ClaudeHarness(ctx);
  const server = new TerretServer({ dataDir, harnesses: [claude, new CodexHarness(ctx)] });
  let client: TerretClient | undefined, team: TeamDetail | undefined;
  try {
    await seed(cwd);
    await server.start();
    client = new TerretClient({ url: `ws://127.0.0.1:${server.port}`, token: server.token,
      client: { kind: "test", name: "Cross-review live" } });
    await client.connect();
    await client.request("settings.set", { integrations: { enabled: true } });
    const project = await client.request("project.add", { path: cwd });
    const { models } = await claude.catalog(cwd);
    const haiku = models.find(m => m.id === "haiku") ?? models.find(m => /haiku/i.test(m.id) || /haiku/i.test(m.label));
    if (!haiku) throw new Error("No Haiku in the Claude catalog");
    const effort = ["low", "medium", "high", "xhigh", "max"].find(e => haiku.efforts.some(option => option.id === e)) ?? "low";
    team = await client.request("team.create", { projectId: project.id, goal, agents: [
      { harness: "claude", displayName: "Mira", model: haiku.id, effort },
      { harness: "codex", displayName: "Theo", effort: "low", mode: "read-only" },
    ] });
    try { await crossReview(server, client, team, cwd, start + 540_000); }
    finally { await client.request("team.stop", { teamId: team.id }); }
  } finally {
    try {
      console.info(JSON.stringify({ scenario: "cross-review", ...team && report(server, dataDir, team),
        wallSeconds: Math.round((performance.now() - start) / 1000) }));
    } finally {
      client?.close();
      try { await server.stop(); } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
    }
  }
}, 600_000);
