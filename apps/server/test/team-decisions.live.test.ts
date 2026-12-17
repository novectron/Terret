import * as requests from "../src/session-requests.ts";
import * as sessionOpsTranscript from "../src/session-transcript.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { TerretClient } from "@terret/client-sdk";
import { git } from "../../../packages/git/src/git.ts";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { CodexHarness } from "../../../packages/harness-codex/src/harness.ts";
import { FindingDispute, PlanBody, TeamDecision, type Item, type NeedsYouItem, type PendingRequest, type TeamDetail } from "@terret/protocol";
import { expect, it } from "vitest";
import { TerretServer } from "../src/server.ts";
import { readMainStore } from "./team-host-fixture.ts";

const goal = "Plan a small improvement to hello.mjs. Leave task offers alone until asked. Mira handles arbitration notices.";
const example = "The usage example shows the command and its output";
type Tool = Extract<Item, { kind: "tool" }>;
type Observations = {
  deciders: Map<string, Set<string>>;
  cards: Map<string, NeedsYouItem>;
  gitStatusBeforeApproval: string[] | null;
};

async function seed(cwd: string) {
  mkdirSync(cwd);
  await git(cwd, ["init", "-q"]);
  writeFileSync(join(cwd, "hello.mjs"), 'console.log("hello");\n');
  await git(cwd, ["add", "--", "hello.mjs"]);
  await git(cwd, ["-c", "user.name=Team decisions", "-c", "user.email=terret-test@example.invalid", "commit", "--no-gpg-sign", "-qm", "Seed greeting CLI"]);
}

function allow(request: PendingRequest, cwd: string) {
  const fixture = (path: unknown) => typeof path === "string" && resolve(cwd, path) === join(cwd, "hello.mjs");
  switch (request.kind) {
    case "mcp_elicitation": return request.server === "terret" && request.mode === "form";
    case "file_change": return request.changes.length > 0 && request.changes.every(c => fixture(c.path) && (!c.movePath || fixture(c.movePath)));
    case "tool": return request.name.startsWith("mcp__terret__") || request.name === "ToolSearch" ||
      (["Read", "Edit", "Write"].includes(request.name) && fixture((request.input as { file_path?: unknown } | null)?.file_path));
    default: return false;
  }
}

function refusal(call: Tool) {
  const output = call.output ?? "";
  return /^([a-z_]+): /.exec(output)?.[1]
    ?? (/Invalid arguments for tool/i.test(output) ? "invalid_args" : undefined)
    ?? (call.status === "declined" || /the user declined this action/i.test(output) ? "declined" : undefined)
    ?? (call.tool === "mcp" && call.status === "failed" ? "failed" : undefined);
}

function report(server: TerretServer, dataDir: string, team: TeamDetail, seen: Observations) {
  const name = (id: string) => team.members.find(m => m.sessionId === id)?.displayName ?? id;
  const agents = Object.fromEntries(team.members.map(({ sessionId, displayName }) => {
    const { items, settings } = sessionOpsTranscript.subscribe(server.sessions, "team-live", sessionId).view;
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
    return [displayName, { sessionId, model: settings.model, effort: settings.effort, turns: readMainStore(dataDir, db => db.prepare("SELECT count(*) AS n FROM fabric_turns WHERE session_id = ?").get(sessionId)!.n), toolCalls, refusals }];
  }));
  const cards = [...seen.cards.values()];
  const decisions = server.teams.decisions(team.id).map(d => {
    const decider = d.decidedBy === "user" ? "user" : d.decidedBy?.id;
    const reachedUser = cards.some(c => c.decisionId === d.id);
    // Closed decisions clear canDecide. For a ruling between polls, the recorded decider exercised that authority.
    const eligible = new Set([...(d.vote?.electorate ?? []), ...(seen.deciders.get(d.id) ?? []), ...(d.canDecide ?? [])]);
    if (reachedUser) eligible.add("user");
    const raiser = d.raiser.kind === "user" ? "user" : d.raiser.id;
    if (!eligible.size && decider) eligible.add(decider);
    return { id: d.id, kind: d.kind, body: d.body, state: d.state, raisedBy: name(raiser),
      couldDecide: [...eligible].map(name), decidedBy: decider ? name(decider) : null, reachedUser,
      tally: d.vote?.tally ?? null, voteState: d.vote?.state, ballots: d.vote?.answers.map(a => ({ agent: name(a.agent), answer: a.answer })),
      tasks: d.tasks, ...(d.kind === "dispute" && { arbitrator: d.arbitrator ? name(d.arbitrator) : null }) };
  });
  const planningFlags = cards.flatMap(c => c.planning ? [{ agent: name(c.sessionId), ...c.planning }] : []);
  return { agents, decisions, planningFlags, gitStatusBeforeApproval: seen.gitStatusBeforeApproval };
}

async function decide(server: TerretServer, client: TerretClient, team: TeamDetail, cwd: string, deadline: number, seen: Observations) {
  const teamId = team.id;
  const mira = team.members.find(m => m.harness === "claude")!.sessionId;
  const theo = team.members.find(m => m.harness === "codex")!.sessionId;
  const post = (text: string) => client.request("team.post", { teamId, thread: "general", text, needsReply: false });
  const tasks = () => server.teams.get(teamId).tasks;

  async function until<T>(label: string, read: (decisions: TeamDecision[], needs: NeedsYouItem[]) => T | undefined): Promise<T> {
    const end = Math.min(deadline, performance.now() + 150_000);
    while (performance.now() < end) {
      for (const { sessionId } of team.members) {
        for (const r of sessionOpsTranscript.subscribe(server.sessions, "team-live", sessionId).view.requests) {
          await requests.respond(server.sessions, sessionId, r.id, { kind: "decision", decision: allow(r, cwd) ? "allow" : "deny" });
        }
      }
      const needs = await client.request("needsYou.list", { teamId });
      for (const card of needs) seen.cards.set(card.id, card);
      const decisions = server.teams.decisions(teamId);
      for (const d of decisions) {
        const eligible = seen.deciders.get(d.id) ?? new Set<string>();
        for (const id of d.canDecide ?? []) eligible.add(id);
        seen.deciders.set(d.id, eligible);
      }
      const result = read(decisions, needs);
      if (result !== undefined) return result;
      await delay(250);
    }
    throw new Error("Timed out waiting for " + label);
  }

  await client.request("team.setRole", { teamId, sessionId: mira, role: "Supervisor" });
  await client.request("team.setPlanning", { teamId, scope: "team", on: true });
  await post("@everyone Agree on a two-task plan to greet a named person and test the greeting. Mira, raise the agreed plan with body.vote=true and a title and acceptanceCriteria per task. Both vote. Leave the project unchanged.");
  const { plan, card } = await until("the agents' plan in Needs you", (decisions, needs) => {
    for (const card of needs.filter(c => c.kind === "plan")) {
      const plan = decisions.find(d => d.id === card.decisionId && d.kind === "plan" && d.raiser.kind === "agent" && d.state === "open" && d.vote);
      if (plan) return { plan, card };
    }
  });
  expect(plan.vote?.state, "Vote state when the plan reached Needs you").toBe("passed");
  expect(plan.canDecide).toEqual(["user"]);
  const voters = [mira, theo].sort();
  expect(plan.vote!.electorate.toSorted()).toEqual(voters);
  expect(plan.vote!.answers.map(a => a.agent).sort()).toEqual(voters);
  expect(plan.tasks).toEqual([]);
  const proposed = PlanBody.parse(plan.body).tasks;
  expect(proposed).toHaveLength(2);
  seen.gitStatusBeforeApproval = (await git(cwd, ["status", "--short", "--untracked-files=all"])).split(/\r?\n/).filter(Boolean);
  const approved = TeamDecision.parse(await client.request("team.rule", { teamId: card.teamId, decisionId: card.decisionId!, approve: true }));
  expect(approved).toMatchObject({ id: plan.id, state: "approved", decidedBy: "user", vote: { state: "passed" } });
  const created = tasks().filter(t => approved.tasks?.includes(t.id));
  expect(created).toHaveLength(2);
  for (const { title, acceptanceCriteria } of proposed) {
    expect(created).toContainEqual(expect.objectContaining({ title, acceptanceCriteria }));
  }

  await client.request("team.setPlanning", { teamId, scope: "team", on: false });
  const previous = new Set(server.teams.decisions(teamId).map(d => d.id));
  await post(`@Theo Raise a new_task for a usage example, with one acceptance criterion: "${example}". The task applies immediately.`);
  const extra = await until("Theo's new task", (decisions, needs) => decisions.find(d =>
    !previous.has(d.id) && d.kind === "new_task" && d.raiser.kind === "agent" && d.raiser.id === theo &&
    (d.state !== "open" || needs.some(c => c.decisionId === d.id))));
  expect(extra).toMatchObject({ state: "approved", decidedBy: { kind: "agent", id: theo } });
  const taskId = extra.tasks?.[0];
  if (!taskId) throw new Error("The approved new_task has no task to review");

  await post(`@Theo Claim task ${taskId} (release another claim if needed). Submit just "node hello.mjs" as the first draft for my review. Wait before making fixes.`);
  const draft = await until("Theo's submission", () => tasks().find(t => t.id === taskId && t.submission?.author === theo));
  const submission = draft.submission!;
  await client.request("team.workAction", { teamId, action: { type: "claimReview", id: taskId, submissionId: submission.id } });
  const board = await client.request("team.get", { teamId });
  const reviewId = board.tasks.find(t => t.id === taskId)!.reviews.find(r => r.submissionId === submission.id && r.reviewer === null && r.state === "claimed")!.id;
  if (!reviewId) throw new Error("Missing user review for " + submission.id);
  const outputCriterion = draft.acceptanceCriteria.find(c => /output|stdout/i.test(c)) ?? draft.acceptanceCriteria[0];
  await client.request("team.workAction", { teamId, action: { type: "submitReview", id: reviewId,
    criteria: draft.acceptanceCriteria.map(criterion => ({ criterion, passed: criterion !== outputCriterion,
      evidence: "Submitted example: " + submission.text, findings: criterion === outputCriterion ? ["Show the expected output alongside the command."] : [] })) } });
  const finding = tasks().find(t => t.id === taskId)?.findings.find(f => f.review === reviewId);
  if (!finding) throw new Error("The review did not open a finding on " + taskId);

  await post(`@Theo Raise a dispute about finding ${finding.id} (body.finding). The command-only draft was requested. Leave the fix pending.`);
  const { dispute, userCard } = await until("a ruling or a Needs you card for the disputed finding", (decisions, needs) => {
    const dispute = decisions.find(d => d.kind === "dispute" && d.raiser.kind === "agent" && d.raiser.id === theo &&
      FindingDispute.safeParse(d.body).data?.finding === finding.id);
    if (!dispute) return;
    const userCard = needs.find(c => c.kind === "dispute" && c.decisionId === dispute.id);
    if (dispute.state !== "open" || userCard) return { dispute, userCard };
  });
  if (dispute.state === "open") {
    expect(userCard).toMatchObject({ decisionId: dispute.id, resolvedAt: null });
  } else {
    // Check independence against the task's full implementation history, including released claims.
    const board = server.teams.get(teamId);
    const task = board.tasks.find(t => t.id === taskId)!;
    const eligible = board.members.filter(m => m.sessionId !== theo && m.sessionId !== finding.author &&
      !task.implementedBy.includes(m.sessionId) && (m.permissions.includes("review") || m.permissions.includes("supervise")));
    expect(["approved", "rejected"]).toContain(dispute.state);
    expect(eligible.map(m => m.sessionId)).toContain(dispute.arbitrator);
    expect(dispute.decidedBy).toEqual({ kind: "agent", id: dispute.arbitrator });
  }
}

it.skipIf(process.env.TERRET_LIVE !== "1")("a team votes on a plan, an implementor creates a task and a finding is disputed", async () => {
  const start = performance.now();
  const root = mkdtempSync(join(tmpdir(), "terret-team-live-"));
  const cwd = join(root, "project"), dataDir = join(root, "data");
  const seen: Observations = { deciders: new Map(), cards: new Map(), gitStatusBeforeApproval: null };
  let server: TerretServer | undefined, client: TerretClient | undefined, team: TeamDetail | undefined;
  try {
    await seed(cwd);
    const ctx = { log() {} };
    const claude = new ClaudeHarness(ctx);
    server = new TerretServer({ dataDir, harnesses: [claude, new CodexHarness(ctx)] });
    await server.start();
    client = new TerretClient({ url: `ws://127.0.0.1:${server.port}`, token: server.token,
      client: { kind: "test", name: "Team decisions live" } });
    await client.connect();
    await client.request("settings.set", { integrations: { enabled: true } });
    const project = await client.request("project.add", { path: cwd });
    const { models } = await claude.catalog(cwd);
    const haiku = models.find(m => m.id === "haiku") ?? models.find(m => /haiku/i.test(m.id) || /haiku/i.test(m.label));
    if (!haiku) throw new Error("No Haiku in the Claude catalog");
    const effort = ["low", "medium", "high", "xhigh", "max"].find(e => haiku.efforts.some(option => option.id === e)) ?? "low";
    // Leaving team-wide Planning clears its Needs you flags.
    client.on("needsYou.updated", card => seen.cards.set(card.id, card));
    team = await client.request("team.create", { projectId: project.id, goal, agents: [
      { harness: "claude", displayName: "Mira", model: haiku.id, effort },
      { harness: "codex", displayName: "Theo", effort: "low" },
    ] });
    try { await decide(server, client, team, cwd, start + 540_000, seen); }
    finally { await client.request("team.stop", { teamId: team.id }); }
  } finally {
    try {
      console.info(JSON.stringify({ scenario: "deciders-and-planning", ...server && team && report(server, dataDir, team, seen),
        wallSeconds: Math.round((performance.now() - start) / 1000) }));
    } finally {
      client?.close();
      try { await server?.stop(); } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
    }
  }
}, 600_000);
