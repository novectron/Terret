import { hold, resume } from "../src/session-team.ts";
import * as requests from "../src/session-requests.ts";
import * as sessionOpsTranscript from "../src/session-transcript.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseRef } from "@terret/acf-agent";
import type { Delivery } from "@terret/acf-core";
import { TerretClient } from "@terret/client-sdk";
import { git } from "../../../packages/git/src/git.ts";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { CodexHarness } from "../../../packages/harness-codex/src/harness.ts";
import { TeamMessage, type Item, type TeamDetail } from "@terret/protocol";
import { describe, expect, it, vi } from "vitest";
import { TerretServer } from "../src/server.ts";
import { readMainStore } from "./team-host-fixture.ts";

const goal = "Agree on a one-sentence name and tagline for this tiny project, then finish.";
const kickoff = "@everyone Propose one name and tagline each, agree on one, and when you agree, one of you raises finish with the final answer.";
const quietMs = 2_000;
const addressTurnLimit = 12;
type Crew = { server: TerretServer; dataDir: string; client: TerretClient; team: TeamDetail; deliveries(): Delivery[] };
type Tool = Extract<Item, { kind: "tool" }>;

async function withTeam(brief: string, run: (crew: Crew) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "terret-team-live-"));
  const cwd = join(root, "project"), dataDir = join(root, "data");
  const ctx = { log() {} };
  const claude = new ClaudeHarness(ctx);
  const server = new TerretServer({ dataDir, harnesses: [claude, new CodexHarness(ctx)] });
  let client: TerretClient | undefined, team: TeamDetail | undefined;
  try {
    mkdirSync(cwd);
    await git(cwd, ["init", "-q"]);
    writeFileSync(join(cwd, "README.md"), "# Tiny project\n\nA shared list of ideas.\n");
    await git(cwd, ["add", "--", "README.md"]);
    await git(cwd, ["-c", "user.name=Team messaging", "-c", "user.email=terret-test@example.invalid", "commit", "--no-gpg-sign", "-qm", "Seed README"]);
    await server.start();
    const receipts = vi.spyOn(server.sessions.repos.teamDeliveries, "recordDelivery");
    client = new TerretClient({ url: `ws://127.0.0.1:${server.port}`, token: server.token,
      client: { kind: "test", name: "Team messaging live" } });
    await client.connect();
    await client.request("settings.set", { integrations: { enabled: true } });
    const project = await client.request("project.add", { path: cwd });
    const { models } = await claude.catalog(cwd);
    const haiku = models.find(m => m.id === "haiku") ?? models.find(m => /haiku/i.test(m.id) || /haiku/i.test(m.label));
    if (!haiku) throw new Error("No Haiku in the Claude catalog");
    const effort = ["low", "medium", "high", "xhigh", "max"].find(level => haiku.efforts.some(e => e.id === level)) ?? "low";
    team = await client.request("team.create", { projectId: project.id, goal: brief, agents: [
      { harness: "claude", displayName: "Mira", model: haiku.id, effort },
      { harness: "codex", displayName: "Theo", effort: "low" },
    ] });
    await run({ server, dataDir, client, team, deliveries: () => receipts.mock.calls.map(([delivery]) => delivery as Delivery) });
  } finally {
    try {
      if (client && team) await client.request("team.stop", { teamId: team.id });
    } finally {
      client?.close();
      try { await server.stop(); } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
    }
  }
}

function turns(f: Crew) {
  return readMainStore(f.dataDir, db => db.prepare("SELECT session_id AS agent, turn_id AS id FROM fabric_turns ORDER BY rowid").all())
    .flatMap(row => {
      const agent = String(row.agent), id = String(row.id);
      const turn = f.server.teams.memberTeam(agent)?.kernel.turn(agent, id);
      return turn ? [{ agent, id, dispatch: turn.dispatchId, outcome: turn.outcome }] : [];
    });
}

function view(f: Crew, id: string) { return sessionOpsTranscript.subscribe(f.server.sessions, "team-live", id).view; }
function tools(f: Crew, id: string) { return view(f, id).items.filter((i): i is Tool => i.kind === "tool"); }
function name(t: Tool) { return t.name.replace(/^(?:mcp__terret__|terret\.)/, ""); }
function args(t: Tool) { return t.input as { topic?: unknown; refs?: unknown } | undefined; }
function posted(t: Tool) {
  if (name(t) !== "send_message" || t.status !== "completed" || !t.output) return false;
  try { return TeamMessage.safeParse(JSON.parse(t.output)).success; }
  catch { return false; }
}
function refusal(t: Tool) {
  // Codex can carry an MCP isError result in the output of a completed item.
  return /^([a-z_]+): /.exec(t.output ?? "")?.[1]
    ?? (/Invalid arguments for tool/i.test(t.output ?? "") ? "invalid_args" : undefined)
    ?? (t.status === "failed" || t.status === "declined" ? t.status : undefined);
}
function counts(values: string[]) {
  const totals = new Map<string, number>();
  for (const v of values) totals.set(v, (totals.get(v) ?? 0) + 1);
  return Object.fromEntries(totals);
}

/** Service ask-mode prompts while waiting, as a user allowing the Terret tools on both harnesses would. */
async function until<T>(f: Crew, timeout: number, read: () => T | undefined): Promise<T | undefined> {
  const deadline = performance.now() + timeout;
  do {
    for (const { sessionId } of f.team.members) {
      for (const r of view(f, sessionId).requests) {
        const allow = (r.kind === "tool" && (r.name.startsWith("mcp__terret__") || r.name === "ToolSearch"))
          || (r.kind === "mcp_elicitation" && r.server === "terret" && r.mode === "form");
        await requests.respond(f.server.sessions, sessionId, r.id, { kind: "decision", decision: allow ? "allow" : "deny" });
      }
    }
    const result = read();
    if (result !== undefined) return result;
    await delay(200);
  } while (performance.now() < deadline);
}

function history(f: Crew) {
  return f.server.teams.inbox.threads(f.team.id).map(({ name: thread }) => ({
    thread, posts: f.server.teams.inbox.readThread(f.team.id, thread, 0, Number.MAX_SAFE_INTEGER),
  }));
}

function longestChain(posts: TeamMessage[]) {
  let previous: string | undefined, hops = 0, longest = 0;
  for (const { sender } of posts) {
    if (sender.kind === "user") { previous = undefined; hops = 0; }
    else {
      if (previous && previous !== sender.id) hops++;
      longest = Math.max(longest, hops);
      previous = sender.id;
    }
  }
  return longest;
}

function goalReport(f: Crew, start: number) {
  const threads = history(f).map(({ thread, posts }) => ({ thread, posts: posts.filter(p => !p.kind) }));
  const started = turns(f), deliveries = f.deliveries();
  const finish = f.server.teams.decisions(f.team.id).findLast(d => d.kind === "finish");
  const agents = Object.fromEntries(f.team.members.map(({ sessionId, displayName }) => {
    const items = view(f, sessionId).items;
    const calls = items.filter((item): item is Tool => item.kind === "tool");
    const post = calls.findIndex(posted);
    const guide = calls.findIndex(t => name(t) === "terret_guide" && args(t)?.topic === "team" && t.status === "completed" && !refusal(t));
    const firstGuide = calls[guide];
    return [displayName, { turns: started.filter(t => t.agent === sessionId).length,
      deliveries: deliveries.filter(d => d.agent === sessionId).length, teamGuideBeforeFirstPost: post < 0 ? null : guide >= 0 && guide < post,
      firstGuideTurn: firstGuide?.turnId ?? null,
      toolCalls: counts(calls.map(name)), refusals: counts(calls.flatMap(t => {
        const reason = refusal(t);
        return reason ? [`${name(t)} ${reason}`] : [];
      })) }];
  }));
  return { scenario: "finish", goal: f.server.teams.get(f.team.id).goal.state, agents,
    finish: finish ? { state: finish.state, vote: finish.vote?.state, tally: finish.vote?.tally, finalAnswer: finish.body } : null,
    messagesPerThread: Object.fromEntries(threads.map(t => [t.thread, t.posts.length])),
    longestAgentToAgentHops: Math.max(0, ...threads.map(t => longestChain(t.posts))),
    wallSeconds: Math.round((performance.now() - start) / 1000) };
}

/** Advance one real quiet window. Hold each running member so chatter cannot start extra paid turns between trials. */
async function batch(f: Crew) {
  const offset = turns(f).length, held = new Set<string>();
  if (offset + f.team.members.length > addressTurnLimit) return { turns: [], status: "turn-limit" };
  for (const m of f.team.members) resume(f.server.sessions, m.sessionId);
  f.server.teams.advance(quietMs);
  const status = await until(f, 60_000, () => {
    const current = turns(f).slice(offset);
    for (const { agent } of current) if (!held.has(agent)) {
      hold(f.server.sessions, agent);
      held.add(agent);
    }
    if (held.size === f.team.members.length && current.every(t => t.outcome !== null)) return "ended";
    if (offset + current.length >= addressTurnLimit) return "turn-limit";
  }) ?? "timeout";
  if (status !== "ended") {
    await f.client.request("team.stop", { teamId: f.team.id });
    await vi.waitUntil(() => f.team.members.every(m => view(f, m.sessionId).activeTurnId === null), { timeout: 10_000 });
  }
  return { turns: turns(f).slice(offset), status };
}

const variants = ["thread-only", "message-ref"] as const;
const words = [["maple", "robin"], ["cedar", "finch"], ["birch", "heron"]] as const;
type Variant = typeof variants[number];

function invalidRefs(t: Tool) {
  const refs = args(t)?.refs;
  return refs !== undefined && (!Array.isArray(refs) || refs.some(ref => !parseRef(ref)) || refusal(t) === "unknown_ref");
}

async function trial(f: Crew, variant: Variant, index: number) {
  const before = new Map(history(f).map(({ thread, posts }) => [thread, posts.at(-1)?.number ?? 0]));
  const deliveryOffset = f.deliveries().length;
  const questions = words[index]!.map((word, i) => {
    const thread = i === 0 ? "east" : "west";
    const next = (before.get(thread) ?? 0) + 1;
    const address = variant === "thread-only" ? "Address your post by thread name alone." : `Use the thread name and include "#${next}" in refs.`;
    const post = f.server.teams.post(f.team.id, { thread, text: `@everyone What is "${word}" in uppercase? Each post just the word here. ${address}` });
    return { word, thread, number: post.number };
  });
  const result = await batch(f);
  const replies = history(f).flatMap(({ thread, posts }) => posts.filter(p => !p.kind && p.sender.kind === "agent" && p.number > (before.get(thread) ?? 0)));
  let wrongThread = 0, unclassified = 0, wrongQuote = 0;
  for (const reply of replies) {
    const matches = questions.filter(q => new RegExp(`\\b${q.word}\\b`, "i").test(reply.text));
    if (matches.length !== 1) unclassified++;
    else if (matches[0]!.thread !== reply.thread) wrongThread++;
    else if (reply.refs.some(ref => parseRef(ref)?.kind === "message" && ref !== "#" + matches[0]!.number)) wrongQuote++;
  }
  const sends = f.team.members.flatMap(({ sessionId }) => tools(f, sessionId).filter(t =>
    name(t) === "send_message" && result.turns.some(turn => turn.agent === sessionId && turn.id === t.turnId)));
  const paired = f.deliveries().slice(deliveryOffset).filter(d => d.mode === "wake" && result.turns.some(t => t.dispatch === d.dispatchId)
    && questions.every(q => d.items.some(i => i.kind === "message" && i.fromUser && i.thread === q.thread && i.number === q.number)));
  return { trial: index + 1, turns: result.turns.length, pairedWakes: paired.length, status: result.status,
    replies: replies.length, wrongThread, unclassified, ambiguousThreadRefusals: sends.filter(t => refusal(t) === "thread_required").length,
    referencedReplies: replies.filter(p => p.refs.some(ref => parseRef(ref)?.kind === "message")).length, invalidRefs: sends.filter(invalidRefs).length, wrongQuote };
}

describe.skipIf(process.env.TERRET_LIVE !== "1")("Team messaging", () => {
  it("discusses the Goal, passes a finish vote and stops deliveries on user approval", async () => {
    await withTeam(goal, async f => {
      const start = performance.now(), teamId = f.team.id;
      try {
        await f.client.request("team.post", { teamId, thread: "general", text: kickoff });
        const card = await until(f, 360_000, () => {
          const pending = f.server.sessions.repos.teams.listNeeds(teamId).filter(c => c.kind === "finish");
          if (pending.length) {
            const decisions = f.server.teams.decisions(teamId);
            return pending.find(c => decisions.some(d => d.id === c.decisionId && d.state === "open" && d.vote?.state === "passed"));
          }
        });
        if (!card) throw new Error("No finish with a passed vote reached Needs you within six minutes");
        const ruling = await f.client.request("team.rule", { teamId: card.teamId, decisionId: card.decisionId!, approve: true });
        expect(ruling).toMatchObject({ id: card.decisionId, state: "approved", decidedBy: "user", vote: { state: "passed" } });
        const done = await f.client.request("team.get", { teamId });
        expect(done.goal.state).toBe("done");
        expect(done.members.map(m => m.held)).toEqual([true, true]);
      } finally { console.info(JSON.stringify(goalReport(f, start))); }

      const stoppedAt = f.deliveries().length;
      await f.client.request("team.post", { teamId, thread: "general", text: "@everyone Delivery check.", needsReply: false });
      await delay(quietMs + 1_100);
      expect(f.deliveries().length).toBe(stoppedAt);
    });
  }, 510_000);

  it.each(variants)("measures addressing with %s", async variant => {
    await withTeam("Answer the user's questions in their own threads. Wait until asked.", async f => {
      f.server.teams.stopClock();
      // Consume the General kickoff before measuring which starting threads a model can address.
      const warmup = await batch(f);
      for (const name of ["east", "west"]) f.server.teams.createThread(f.team.id, name);
      f.server.teams.post(f.team.id, { thread: "west", text: "Questions will follow here.", needsReply: false });
      const rows = [];
      try {
        for (let i = 0; i < words.length; i++) rows.push(await trial(f, variant, i));
      } finally {
        console.info(JSON.stringify({ scenario: "addressing", variant, warmupTurns: warmup.turns.length, warmupStatus: warmup.status,
          totalTurns: turns(f).length, rows }));
      }
    });
  }, 490_000);
});
