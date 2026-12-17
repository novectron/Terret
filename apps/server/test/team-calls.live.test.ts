import * as requests from "../src/session-requests.ts";
import * as sessionOpsTranscript from "../src/session-transcript.ts";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { TerretClient } from "@terret/client-sdk";
import { git } from "../../../packages/git/src/git.ts";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { CodexHarness } from "../../../packages/harness-codex/src/harness.ts";
import type { Item, NeedsYouItem, PendingRequest, TeamDetail } from "@terret/protocol";
import { it } from "vitest";
import { TerretServer } from "../src/server.ts";

// Observes which team calls agents choose on their own. Set TERRET_LIVE=1, TERRET_LIVE_TEAM_SIZE to 1, 2 or 3,
// and TERRET_LIVE_TEAM_CALLS_OUT to a file that collects one JSON report per run. TERRET_LIVE_TEAM_SCENARIO picks simple, multi or plan;
// without it the simple and multi-part Goals run.
const size = Number(process.env.TERRET_LIVE_TEAM_SIZE ?? 2);
const simpleGoal = "Make hello.mjs print \"Hello, world!\" instead of \"hello\".";
const multiGoal = "Turn hello.mjs into a small CLI: a --name <who> option that greets that person, a --shout flag that prints the greeting " +
  "in capitals, a usage message for --help, and a README.md that documents all three.";
const planGoal = "Build a small inventory tool in this repo, in plain Node with no dependencies. store.mjs keeps items (name, quantity, " +
  "reorder level) in inventory.json, with add, remove and list. cli.mjs exposes add, remove, list and report commands. report.mjs prints a " +
  "low-stock report and exports the inventory as CSV. Each module has node:test tests, and README.md documents the commands. All modules " +
  "must share one item format.";
type Scenario = "simple" | "multi" | "plan";
const goals: Record<Scenario, string> = { simple: simpleGoal, multi: multiGoal, plan: planGoal };
const minutes: Record<Scenario, number> = { simple: 12, multi: 25, plan: 35 };
const scenarios = (process.env.TERRET_LIVE_TEAM_SCENARIO ? [process.env.TERRET_LIVE_TEAM_SCENARIO] : ["simple", "multi"]) as Scenario[];
const quietMs = 30_000;
type Tool = Extract<Item, { kind: "tool" }>;

async function seed(cwd: string) {
  mkdirSync(cwd);
  await git(cwd, ["init", "-q"]);
  writeFileSync(join(cwd, "hello.mjs"), 'console.log("hello");\n');
  await git(cwd, ["add", "--", "hello.mjs"]);
  await git(cwd, ["-c", "user.name=Team calls", "-c", "user.email=terret-test@example.invalid", "commit", "--no-gpg-sign", "-qm", "Seed greeting"]);
}

function inside(cwd: string, path: unknown) {
  if (typeof path !== "string") return false;
  const rel = relative(cwd, resolve(cwd, path));
  return !rel.startsWith("..") && !rel.includes(":");
}

// Running the script, reading Git state and echoing are the checks agents make here. Anything else is denied.
function checkOnly(command: string, cwd: string) {
  return command.split(/&&|;|\|\|/).map(part => part.trim()).filter(Boolean).every(part => {
    const cd = /^cd\s+(?:"([^"]+)"|(\S+))$/.exec(part);
    if (cd) return inside(cwd, cd[1] ?? cd[2]);
    return /^(node\s|git (status|diff|log|show)\b|echo\s|cat\s|type\s|ls\b|dir\b)/.test(part) && !part.includes(">");
  });
}

function allow(request: PendingRequest, cwd: string) {
  switch (request.kind) {
    case "mcp_elicitation": return request.server === "terret";
    case "file_change": return request.changes.every(c => inside(cwd, c.path) && (!c.movePath || inside(cwd, c.movePath)));
    case "command": return (request.cwd === null || inside(cwd, request.cwd)) && checkOnly(request.command, cwd);
    case "tool": {
      if (request.name.startsWith("mcp__terret__") || ["ToolSearch", "Read", "Glob", "Grep", "TodoWrite"].includes(request.name)) return true;
      const input = request.input as { file_path?: unknown; command?: unknown } | null;
      if (["Edit", "Write", "MultiEdit"].includes(request.name)) return inside(cwd, input?.file_path);
      if (request.name === "Bash") return typeof input?.command === "string" && checkOnly(input.command, cwd);
      return false;
    }
    default: return false;
  }
}

function refusal(call: Tool) {
  const output = call.output ?? "";
  return /^([a-z_]+): /.exec(output)?.[1]
    ?? (/Invalid arguments for tool/i.test(output) ? "invalid_args" : undefined)
    ?? (call.status === "declined" ? "declined" : undefined)
    ?? (call.status === "failed" ? /^([a-z_]+): /.exec(output)?.[1] : undefined);
}

type Log = { events: string[]; idle: unknown[]; userReviews: string[]; cards: Map<string, NeedsYouItem> };

async function report(server: TerretServer, client: TerretClient, team: TeamDetail, cwd: string, log: Log, wall: number) {
  const board = server.teams.get(team.id);
  const name = (id: string | null | undefined) => id ? board.members.find(m => m.sessionId === id)?.displayName ?? id : null;
  const agents = Object.fromEntries(board.members.map(({ sessionId, displayName }) => {
    const { items } = sessionOpsTranscript.subscribe(server.sessions, "team-calls", sessionId).view;
    const calls: string[] = [], refusals: string[] = [], transcript: string[] = [];
    const clip = (text: string) => text.replace(/\s+/g, " ").slice(0, 400);
    for (const item of items) {
      if (item.kind === "user_message") transcript.push("IN: " + clip(JSON.stringify(item.input)));
      if (item.kind === "assistant_message") transcript.push("SAID: " + clip(item.text));
      if (item.kind === "tool") transcript.push(`TOOL ${item.name} ${clip(JSON.stringify(item.input ?? null))}`);
      if (item.kind !== "tool" || !/^(mcp__terret__|terret\.)/.test(item.name)) continue;
      const tool = item.name.replace(/^(?:mcp__terret__|terret\.)/, "");
      const kind = (item.input as { kind?: unknown } | null)?.kind;
      const call = typeof kind === "string" ? `${tool}:${kind}` : tool;
      calls.push(call);
      const reason = refusal(item);
      if (reason) refusals.push(`${call} ${reason}`);
    }
    return [displayName, { calls, refusals, transcript }];
  }));
  const decisions = server.teams.decisions(team.id).map(d => ({ id: d.id, kind: d.kind, raisedBy: d.raiser.kind === "user" ? "user" : name(d.raiser.id),
    state: d.state, decidedBy: d.decidedBy === "user" ? "user" : name(d.decidedBy?.id), vote: d.vote ? d.vote.state : null }));
  const tasks = board.tasks.map(t => ({ id: t.id, title: t.title, state: t.state, deliver: !!t.deliver,
    implementedBy: t.implementedBy.map(name), reviewers: t.reviews.map(r => name(typeof r.reviewer === "string" ? r.reviewer : null) ?? "user") }));
  const general = await client.request("team.readThread", { teamId: team.id, thread: "general" })
    .then(ms => ms.map(m => `${m.sender.kind === "user" ? "user" : name(m.sender.id)}: ${m.text.replace(/\s+/g, " ").slice(0, 400)}`), err => [String(err)]);
  const files = (await git(cwd, ["status", "--short", "--untracked-files=all"])).split(/\r?\n/).filter(Boolean);
  return { size: board.members.length, goal: board.goal.text, goalState: board.goal.state, agents, decisions, tasks, general, files,
    cards: [...log.cards.values()].map(c => ({ kind: c.kind, summary: c.summary })), idle: log.idle, userReviews: log.userReviews,
    events: log.events, wallSeconds: Math.round(wall / 1000) };
}

async function drive(server: TerretServer, client: TerretClient, team: TeamDetail, cwd: string, multi: boolean, log: Log, deadline: number) {
  const teamId = team.id;
  const post = (text: string) => client.request("team.post", { teamId, thread: "general", text, needsReply: false });
  const host = (server.teams as unknown as { team(id: string): { host: { advance(ms: number): { ok: boolean; value?: unknown } } } }).team(teamId).host;
  const answered = new Map<string, number>();
  let quietSince = performance.now(), idleAdvances = 0, wrongTask: string | null = null, wrongAsked = false, droppedAsked = false;
  while (performance.now() < deadline) {
    const board = server.teams.get(teamId);
    for (const m of board.members) for (const r of sessionOpsTranscript.subscribe(server.sessions, "team-calls", m.sessionId).view.requests) {
      const decision = allow(r, cwd) ? "allow" as const : "deny" as const;
      const key = `${m.sessionId}/${r.id}`, repeat = answered.get(key) ?? 0;
      answered.set(key, repeat + 1);
      if (repeat > 2) continue;
      const detail = r.kind === "tool" ? " " + r.name : r.kind === "command" ? " " + r.command : r.kind === "mcp_elicitation" ? ` ${r.mode === "form" ? r.message : r.mode}` : "";
      log.events.push(`${m.displayName} ${r.kind}${detail} -> ${decision}${repeat ? ` (again, ${repeat})` : ""}`);
      // Codex asks to run a Terret tool through an MCP form with no fields, which is accepted by submitting it.
      const response = r.kind === "mcp_elicitation" && r.mode === "form"
        ? { kind: "elicitation" as const, action: decision === "allow" ? "accept" as const : "decline" as const, ...(decision === "allow" && { content: {} }) }
        : { kind: "decision" as const, decision };
      await requests.respond(server.sessions, m.sessionId, r.id, response)
        .catch(err => log.events.push(`respond failed for ${m.displayName} ${r.kind}: ${String(err)}`));
    }
    const needs = await client.request("needsYou.list", { teamId });
    for (const card of needs) {
      if (card.resolvedAt !== null || log.cards.has(card.id)) continue;
      log.cards.set(card.id, card);
      const decision = card.decisionId ? server.teams.decisions(teamId).find(d => d.id === card.decisionId) : undefined;
      log.events.push(`card ${card.kind}: ${card.summary}`);
      if (decision?.kind === "finish") {
        if (!decision.readyForApproval) { log.cards.delete(card.id); continue; }
        await client.request("team.rule", { teamId: card.teamId, decisionId: card.decisionId!, approve: true });
        log.events.push("user approved the Final answer");
        return;
      }
      if (decision && card.kind !== "idle_team") {
        await client.request("team.rule", { teamId: card.teamId, decisionId: card.decisionId!, approve: true });
        log.events.push(`user approved ${decision.kind} ${decision.id}`);
      } else if (card.work?.kind === "review_needed") {
        const { taskId, submissionId } = card.work;
        const task = board.tasks.find(t => t.id === taskId)!;
        await client.request("team.workAction", { teamId, action: { type: "claimReview", id: taskId, submissionId } });
        const updated = await client.request("team.get", { teamId });
        const reviewId = updated.tasks.find(t => t.id === taskId)!.reviews.find(r => r.submissionId === submissionId && r.reviewer === null && r.state === "claimed")!.id;
        if (reviewId) {
          await client.request("team.workAction", { teamId, action: { type: "submitReview", id: reviewId,
            criteria: task.acceptanceCriteria.map(criterion => ({ criterion, passed: true, evidence: "Checked by the user.", findings: [] })) } });
          log.userReviews.push(task.title);
        }
      }
    }
    if (multi && !wrongAsked && board.tasks.filter(t => !t.deliver).length >= 2) {
      wrongAsked = true;
      const first = board.members[0]!.displayName;
      await post(`@${first} Please add a task: port hello.mjs to Python as hello.py, with the criterion "hello.py prints the same output".`);
      log.events.push("user asked for the wrong task");
    }
    if (wrongAsked && !wrongTask) wrongTask = board.tasks.find(t => /python|hello\.py/i.test(t.title))?.id ?? null;
    if (wrongTask && !droppedAsked) {
      droppedAsked = true;
      await post("The Python port was a mistake on my part. We are staying with JavaScript only, so please drop that task.");
      log.events.push(`user asked to drop ${wrongTask}`);
    }
    const quiet = board.members.every(m => m.presence === "idle" && !m.requests.length);
    // After each quiet stretch, fast-forward five idle minutes, up to six times per run.
    if (!quiet) quietSince = performance.now();
    else if (idleAdvances < 6 && performance.now() - quietSince > quietMs) {
      idleAdvances++;
      quietSince = performance.now();
      const fired = host.advance(300_000);
      log.idle.push({ at: Math.round(performance.now() / 1000), tasks: board.tasks.map(t => `${t.title}: ${t.state}`), fired: fired.value });
      log.events.push("fast-forwarded 5 idle minutes");
    }
    await delay(500);
  }
  log.events.push("timed out");
}

for (const scenario of scenarios) {
  const multi = scenario === "multi";
  it.skipIf(process.env.TERRET_LIVE !== "1")(`${size} agent(s) on the ${scenario} Goal`, async () => {
    const start = performance.now();
    const root = mkdtempSync(join(tmpdir(), "terret-team-calls-"));
    const cwd = join(root, "project"), dataDir = join(root, "data");
    const log: Log = { events: [], idle: [], userReviews: [], cards: new Map() };
    let server: TerretServer | undefined, client: TerretClient | undefined, team: TeamDetail | undefined;
    try {
      await seed(cwd);
      const ctx = { log() {} };
      const claude = new ClaudeHarness(ctx);
      server = new TerretServer({ dataDir, harnesses: [claude, new CodexHarness(ctx)] });
      await server.start();
      client = new TerretClient({ url: `ws://127.0.0.1:${server.port}`, token: server.token, client: { kind: "test", name: "Team calls live" } });
      await client.connect();
      await client.request("settings.set", { integrations: { enabled: true } });
      const project = await client.request("project.add", { path: cwd });
      const { models } = await claude.catalog(cwd);
      const haiku = models.find(m => m.id === "haiku") ?? models.find(m => /haiku/i.test(m.id) || /haiku/i.test(m.label));
      if (!haiku) throw new Error("No Haiku in the Claude catalog");
      const effort = ["low", "medium", "high"].find(e => haiku.efforts.some(o => o.id === e)) ?? "low";
      const roster = [
        { harness: "claude" as const, displayName: "Mira", model: haiku.id, effort, mode: "auto" as const },
        { harness: "codex" as const, displayName: "Theo", effort: "low", mode: "auto" as const },
        { harness: "claude" as const, displayName: "Ada", model: haiku.id, effort, mode: "auto" as const },
      ].slice(0, size);
      team = await client.request("team.create", { projectId: project.id, goal: goals[scenario], agents: roster });
      try { await drive(server, client, team, cwd, multi, log, start + minutes[scenario] * 60_000); }
      finally { await client.request("team.stop", { teamId: team.id }).catch(() => {}); }
    } finally {
      try {
        if (server && client && team) appendFileSync(process.env.TERRET_LIVE_TEAM_CALLS_OUT ?? join(tmpdir(), "terret-team-calls.jsonl"), JSON.stringify({ scenario, ...await report(server, client, team, cwd, log, performance.now() - start) }) + "\n");
      } finally {
        client?.close();
        try { await server?.stop(); } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
      }
    }
  }, (minutes[scenario] + 2) * 60_000);
}
