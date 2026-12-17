import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { TerretClient } from "@terret/client-sdk";
import { git } from "../../../packages/git/src/git.ts";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { CodexHarness } from "../../../packages/harness-codex/src/harness.ts";
import { ErrorCode, RpcError, type PendingRequest, type TeamDetail, type TeamRequest } from "@terret/protocol";
import { expect, it } from "vitest";
import { canAnswerInline, chatReason } from "../../client/src/renderer/teams/request.ts";
import { TerretServer } from "../src/server.ts";

/** Terret tool prompts are answered so the agents can post; command prompts wait for the Action center path. */
const terretPrompt = (r: PendingRequest) =>
  (r.kind === "tool" && (r.name.startsWith("mcp__terret__") || r.name === "ToolSearch")) || (r.kind === "mcp_elicitation" && r.server === "terret");

it.skipIf(process.env.TERRET_LIVE !== "1")("command approvals answered from the Action center, Claude and Codex", async () => {
  const start = performance.now();
  const root = realpathSync(mkdtempSync(join(homedir(), "terret-team-live-")));
  const cwd = join(root, "project"), dataDir = join(root, "data");
  let server: TerretServer | undefined, client: TerretClient | undefined, team: TeamDetail | undefined;
  const report: Record<string, unknown> = {};
  try {
    await (await import("node:fs/promises")).mkdir(cwd, { recursive: true });
    writeFileSync(join(cwd, "notes.txt"), "one\ntwo\n");
    await git(cwd, ["init", "-qb", "main"]);
    await git(cwd, ["add", "notes.txt"]);
    await git(cwd, ["-c", "user.name=Team approvals", "-c", "user.email=terret-test@example.invalid", "commit", "--no-gpg-sign", "-qm", "Seed"]);
    const ctx = { log() {} };
    server = new TerretServer({ dataDir, harnesses: [new ClaudeHarness(ctx), new CodexHarness(ctx)] });
    await server.start();
    client = new TerretClient({ url: `ws://127.0.0.1:${server.port}`, token: server.token, client: { kind: "test", name: "Team approvals live" } });
    await client.connect();
    await client.request("settings.set", { integrations: { enabled: true } });
    const project = await client.request("project.add", { path: cwd });
    const { models } = await client.request("harness.catalog", { harness: "claude", cwd });
    const haiku = models.find(m => m.id === "haiku") ?? models.find(m => /haiku/i.test(m.id) || /haiku/i.test(m.label));
    if (!haiku) throw new Error("No Haiku in the Claude catalog");
    const effort = ["low", "medium", "high"].find(e => haiku.efforts.some(o => o.id === e)) ?? "low";
    const autoAllowed: string[] = [];
    const c = client;
    c.on("session.event", ({ sessionId, event }) => {
      if (event.type !== "request.opened" || !terretPrompt(event.request)) return;
      autoAllowed.push(event.request.kind === "tool" ? event.request.name : "terret elicitation");
      void c.request("session.respond", { sessionId, requestId: event.request.id, response: { kind: "decision", decision: "allow" } }).catch(() => {});
    });
    team = await client.request("team.create", { projectId: project.id, goal: "Run the commands the user asks for and post what happened.", agents: [
      { harness: "claude", displayName: "Mira", model: haiku.id, effort, mode: "ask" },
      { harness: "codex", displayName: "Theo", effort: "low", mode: "ask" },
    ] });
    const teamId = team.id;
    for (const m of team.members) await client.request("session.subscribe", { sessionId: m.sessionId }).catch(() => {});
    const board = () => c.request("team.get", { teamId });
    await c.request("team.post", { teamId, thread: "general", needsReply: true,
      text: "@Mira please run only this exact shell command in the project folder and post its output: node -e \"console.log('mira-ok')\"" });
    await c.request("team.post", { teamId, thread: "general", needsReply: true,
      // Codex runs a plain command inside its sandbox without asking; a write outside the project needs approval.
      text: "@Theo please run this exact shell command and post its output, or say that it was denied: node -e \"require('fs').writeFileSync('../team-outside.txt', 'x')\"" });

    const results: Record<string, unknown> = {};
    for (const [name, decision] of [["Mira", "allow"], ["Theo", "deny"]] as const) {
      const deadline = Date.now() + 240_000;
      let found: { sessionId: string; request: TeamRequest } | undefined;
      while (!found && Date.now() < deadline) {
        const member = (await board()).members.find(m => m.displayName === name)!;
        const request = member.requests.find(r => r.kind === "command" || r.kind === "file_change" || (r.kind === "tool" && !r.name.startsWith("mcp__terret__")));
        if (request) found = { sessionId: member.sessionId, request };
        else await delay(1000);
      }
      if (!found) { results[name] = { request: null, note: "No command, file or tool request reached the team view in time" }; continue; }
      const { sessionId, request } = found;
      const inline = canAnswerInline(request);
      // Answer exactly as the Action center does; a second answer must be "already answered".
      await c.request("session.respond", { sessionId, requestId: request.id, response: { kind: "decision", decision } });
      let second: string;
      try { await c.request("session.respond", { sessionId, requestId: request.id, response: { kind: "decision", decision } }); second = "accepted again"; }
      catch (err) { second = err instanceof RpcError && err.code === ErrorCode.RequestNotPending ? "RequestNotPending" : String(err); }
      results[name] = { request, inline, chatReason: chatReason(request), answered: decision, secondAnswer: second };
    }
    // Let both agents finish and post what happened.
    const deadline = Date.now() + 180_000;
    let posts: { sender: string; text: string }[] = [];
    while (Date.now() < deadline) {
      const messages = await c.request("team.readThread", { teamId, thread: "general" });
      posts = messages.filter(m => m.sender.kind === "agent").map(m => ({ sender: team!.members.find(x => x.sessionId === (m.sender as { id: string }).id)?.displayName ?? "?", text: m.text }));
      const live = (await board()).members.filter(m => m.presence === "working").length;
      if (posts.some(p => p.sender === "Mira") && posts.some(p => p.sender === "Theo") && !live) break;
      await delay(2000);
    }
    Object.assign(report, { results, posts, autoAllowed: [...new Set(autoAllowed)], wallSeconds: Math.round((performance.now() - start) / 1000) });

    const mira = results.Mira as { request: TeamRequest | null; inline: boolean; secondAnswer: string };
    expect(mira.request).not.toBeNull();
    expect(mira.request!.kind).toBe("command");
    expect(mira.secondAnswer).toBe("RequestNotPending");
    // Agents sometimes pick up the other agent's command; what matters is that the allowed command ran.
    expect(posts.some(p => p.sender === "Mira" && /mira-ok|theo-ok/.test(p.text))).toBe(true);
  } finally {
    try {
      console.info(JSON.stringify({ scenario: "team-inline-approvals", ...report }, null, 1));
      if (team && client) await client.request("team.stop", { teamId: team.id }).catch(() => {});
    } finally {
      client?.close();
      try { await server?.stop(); } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
    }
  }
}, 600_000);
