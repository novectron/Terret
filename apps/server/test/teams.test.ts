import { setRateLimits } from "../src/session-rate-limit.ts";
import { hold, resume } from "../src/session-team.ts";
import * as sessionOpsTranscript from "../src/session-transcript.ts";
import { existsSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { memoryRules } from "../src/memory-guide.ts";
import { teamTools, sharedFolderLine, teamClosing, teamManual } from "@terret/acf-agent";
import type { NeedsYouItem } from "@terret/protocol";
import { describe, expect, it, vi } from "vitest";
import { assistant, result, type FakeQuery } from "../../../packages/harness-claude/test/fake-query.ts";
import { turn, userMessage } from "../../../packages/harness-codex/test/fake-codex.ts";
import { previewFile, resolveTeamFile } from "../src/fabric/file-refs.ts";
import { TerretServer } from "../src/server.ts";
import { call, fixture, mira, readMainStore, text, theo } from "./team-host-fixture.ts";

function blocks(q: FakeQuery, index: number) {
  return q.inputs[index]!.message.content as { type: string; text: string }[];
}
function finish(q: FakeQuery, uuid = q.inputs.at(-1)!.uuid) {
  q.emit(assistant("answer", [], { user_message_uuid: uuid }), result());
}
describe("Terret fabric host", () => {
  it("persists a new member's parked effort through team.create", async () => {
    const f = await fixture();
    const team = await f.create([{ ...mira, effort: null, suspendedControls: { effort: "high" } }]);
    expect(sessionOpsTranscript.subscribe(f.server.sessions, "test", team.members[0]!.sessionId).summary.settings)
      .toMatchObject({ model: mira.model, effort: null, suspendedControls: { effort: "high" } });
  });
  it("raises role changes as the user and serves the current approvers through the decision RPC", async () => {
    const f = await fixture();
    const team = await f.create(), teamId = team.id, lead = team.members[1]!.sessionId;
    const change = await f.client.request("team.setRole", { teamId, sessionId: lead, role: "Supervisor" });
    expect(change).toMatchObject({ kind: "role", state: "approved", decidedBy: "user", raiser: { kind: "user" }, canDecide: [] });
    expect((await f.client.request("team.get", { teamId })).members[1]).toMatchObject({ role: "Supervisor", permissions: ["supervise"] });
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(f.sdk.last()?.inputs).toHaveLength(1));
    const tools = await f.claudeTools();
    const { tasks } = await call(tools, "raise", { kind: "new_task", body: { title: "Draft", acceptanceCriteria: ["Readable"] } });
    const d = await call(tools, "raise", { kind: "change_task", body: { task: tasks[0], acceptanceCriteria: ["Readable and complete"] } });
    expect(await f.client.request("team.decisions", { teamId })).toContainEqual(expect.objectContaining({ id: d.id, canDecide: [lead] }));
    expect(await f.client.request("team.rule", { teamId, decisionId: d.id, approve: true })).toMatchObject({ decidedBy: "user" });
    const plan = await call(tools, "raise", { kind: "plan", body: { vote: true, tasks: [{ title: "Publish", acceptanceCriteria: ["Reviewed"] }] } });
    expect(await f.client.request("team.escalate", { teamId, decisionId: plan.id })).toMatchObject({ escalated: true, vote: { state: "canceled" } });
    expect(await f.client.request("team.rule", { teamId, decisionId: plan.id, approve: true })).toMatchObject({ tasks: [expect.any(String)] });
  });
  it("shows the finish body in both harness catalogs and explains a refused proposal", async () => {
    const f = await fixture();
    await f.create();
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(f.sdk.last()?.inputs).toHaveLength(1));
    await vi.waitFor(() => expect(f.rpc.calls("turn/start")).toHaveLength(1));
    for (const tools of [await f.claudeTools(), await f.codexTools()]) {
      const { tools: catalog } = await tools.listTools();
      expect(catalog.find(t => t.name === "raise")?.inputSchema.properties?.body).toMatchObject({
        description: expect.stringContaining("finish: { answer }"),
      });
      for (const body of [undefined, { text: "Done" }]) {
        const invalid = await tools.callTool({ name: "raise", arguments: { kind: "finish", body } });
        expect(invalid).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/finish(?: needs body)?: { answer/) }] });
      }
    }
  });

  it("publishes refs through MCP and RPC and opens only the referenced team file", async () => {
    const f = await fixture();
    const team = await f.create([theo]), thread = { teamId: team.id, thread: "general" };
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(f.presence(team.members[0]!.sessionId)).toBe("working"));
    const tools = await f.codexTools();

    const src = join(f.project.path, "src");
    mkdirSync(src);
    writeFileSync(join(src, "index.ts"), "export const answer = 42;\n");
    writeFileSync(join(src, "other.ts"), "Another file");
    symlinkSync(f.dataDir, join(src, "outside"), "junction");
    const [decision] = await f.client.request("team.decisions", { teamId: team.id });
    const refs = ["#general", "decision:" + decision!.id, "path:src/index.ts"];
    expect(await call(tools, "send_message", { thread: "general", text: "Source", refs })).toMatchObject({ number: 1, refs });
    expect(await f.client.request("team.post", { ...thread, text: "Thanks", refs: ["#1"] })).toMatchObject({ number: 2, refs: ["#1"] });
    for (const path of ["src/missing", "src", "src/outside/terret-server.json", "../outside", join(src, "index.ts")]) {
      await expect(f.client.request("team.post", { ...thread, text: "Bad file", refs: ["path:" + path] })).rejects.toThrow(/file|refs/i);
    }
    const source = { ...thread, number: 1, path: "src/index.ts" };
    expect(await f.client.request("team.readFileRef", source)).toEqual({ text: "export const answer = 42;\n", truncated: false });
    for (const ref of [{ ...source, number: 2 }, { ...source, path: "src/other.ts" }]) {
      await expect(f.client.request("team.readFileRef", ref)).rejects.toThrow(/no available reference/);
    }
    const checked = resolveTeamFile(source.path, { cwd: f.project.path }, f.dataDir)!;
    renameSync(join(src, "index.ts"), join(src, "old.ts"));
    writeFileSync(join(src, "index.ts"), Buffer.from([0, 42]));
    await expect(previewFile(checked)).rejects.toThrow(/changed/);
    expect(await f.client.request("team.readFileRef", source)).toEqual({ text: null, truncated: false });
    rmSync(join(src, "index.ts"));
    await expect(f.client.request("team.readFileRef", source)).rejects.toThrow(/no available reference/);
    expect(await f.client.request("team.readThread", thread)).toMatchObject([{ refs: refs.slice(0, 2) }, { refs: ["#1"] }]);
  });

  it("binds both tool servers, coalesces notes, and replays only the interrupted turn's creating call", async () => {
    const f = await fixture();
    const team = await f.create(), teamId = team.id;
    const [m, t] = team.members;
    expect(team.goal).toEqual({ text: "Find the answer", state: "active", decisionId: expect.any(String) });
    expect(m).toMatchObject({ ...mira, presence: "idle" });
    expect(existsSync(join(f.dataDir, "teams", teamId + ".sqlite"))).toBe(true);
    const thread = { teamId, thread: "general" };
    await f.client.request("team.post", { ...thread, text: "@Mira take a look" });
    f.server.teams.advance(2000);
    await vi.waitFor(() => {
      expect(f.sdk.last()?.inputs).toHaveLength(1);
      expect(f.rpc.calls("turn/start")).toHaveLength(1);
    });
    const q = f.sdk.last();
    expect(q.inputs[0]!.client_composed).toBe(true);
    expect(blocks(q, 0).map(b => b.text)).toEqual([
      expect.stringContaining("Current Goal: Find the answer"), expect.stringContaining("(the user) in #general (#1)"),
    ]);
    expect(f.rpc.calls("turn/start")[0].input[0].text).toContain("Your teammates are Mira");
    const claude = await f.claudeTools(), codex = await f.codexTools();
    const list = (await claude.listTools()).tools;
    const expected = ["terret_guide", "read_memory", "save_memory", "forget_memory", ...teamTools.map(tool => tool.name)].sort();
    expect(list.map(tool => tool.name).sort()).toEqual(expected);
    expect((await codex.listTools()).tools.map(tool => tool.name).sort()).toEqual(expected);
    expect(list.filter(tool => tool._meta?.["anthropic/alwaysLoad"]).map(tool => tool.name).sort()).toEqual(["my_status", "send_message", "terret_guide"]);
    for (const transport of [claude, codex]) {
      const { tools } = await transport.listTools();
      for (const name of ["read", "set_attention", "raise", "submit"]) {
        expect(tools.find(tool => tool.name === name)?.inputSchema)
          .toMatchObject(teamTools.find(tool => tool.name === name)!.inputSchema);
      }
      for (const [name, args, pattern] of [
        ["read", { kind: "thread" }, /required property 'thread'/],
        ["set_attention", { thread: "general" }, /required property 'follow'/],
        ["raise", { kind: "switch_mode", body: { scope: "thread", on: true } }, /required property 'thread'/],
        ["submit", { kind: "review", id: "review" }, /required property 'criteria'/],
      ] as const) await expect(call(transport, name, args)).rejects.toThrow(pattern);
    }
    const withId = async (transport: Awaited<ReturnType<typeof f.claudeTools>>, name: string, args: Record<string, unknown>, id: string) => {
      const req = { name, arguments: args, _meta: transport === claude ? { "claudecode/toolUseId": id } : { callId: id } };
      let r = await transport.callTool(req);
      if (r.isError && (r.content as { text: string }[])[0]!.text.startsWith("unread_items:")) r = await transport.callTool(req);
      const content = (r.content as { text: string }[])[0]!.text;
      if (r.isError) throw new Error(content);
      return JSON.parse(content);
    };
    const sent = await withId(claude, "send_message", { text: "My reply", thread: "general" }, "tool-1");
    expect(await withId(claude, "send_message", { thread: "general", text: "My reply" }, "tool-1")).toEqual(sent);
    expect(sent.sender).toEqual({ kind: "agent", id: m!.sessionId });
    expect((await call(codex, "send_message", { thread: "general", text: "Theo here" })).sender.id).toBe(t!.sessionId);
    expect((await codex.callTool({ name: "send_message", arguments: { sessionId: m!.sessionId, text: "spoof", thread: "general" } })).isError).toBe(true);
    expect((await f.client.request("team.get", { teamId })).threads[0]?.unreadCount).toBe(2);
    expect((await f.client.request("team.readThread", thread)).map(post => post.text)).toEqual(["@Mira take a look", "My reply", "Theo here"]);
    expect((await f.client.request("team.get", { teamId })).threads[0]?.unreadCount).toBe(0);

    await f.client.request("session.interrupt", { sessionId: m!.sessionId });
    finish(q, q.inputs[0]!.uuid);
    await vi.waitFor(() => expect(f.presence(m!.sessionId)).toBe("held"));
    await f.client.request("session.send", { sessionId: m!.sessionId, input: text("continue privately") });
    expect(await withId(claude, "send_message", { thread: "general", text: "My reply" }, "tool-1")).toEqual(sent);
    expect((await call(claude, "send_message", { thread: "general", text: "My reply" })).number).toBe(4);
    finish(q);
    await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.server.sessions, "test", m!.sessionId).view.activeTurnId).toBeNull());
    await f.client.request("session.send", { sessionId: m!.sessionId, input: text("next") });
    const codexSent = await withId(codex, "send_message", { thread: "general", text: "My reply" }, "codex-1");
    expect(codexSent.number).toBe(5);
    expect(await withId(codex, "send_message", { thread: "general", text: "My reply" }, "codex-1")).toEqual(codexSent);
  });

  it("pages the latest thread messages and continues backward from their first number", async () => {
    const f = await fixture();
    const { id: teamId } = await f.create([theo]);
    const thread = "general";
    for (let n = 1; n <= 6; n++) await f.client.request("team.post", { teamId, thread, text: "Post " + n });
    const page = { teamId, thread, limit: 3 };
    const latest = await f.client.request("team.readThread", { ...page, before: Number.MAX_SAFE_INTEGER });
    expect(latest.map(message => message.number)).toEqual([4, 5, 6]);
    const older = await f.client.request("team.readThread", { ...page, before: latest[0]!.number });
    expect(older.map(message => message.number)).toEqual([1, 2, 3]);
  });

  it("delivers one General kickoff to both peers and one Final answer for the user to approve", async () => {
    const f = await fixture();
    const team = await f.create(), teamId = team.id;
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(f.sdk.last()?.inputs).toHaveLength(1));
    await vi.waitFor(() => expect(f.rpc.calls("turn/start")).toHaveLength(1));
    const kickoff = blocks(f.sdk.last(), 0);
    const start = f.rpc.calls("turn/start")[0];
    expect(kickoff).toHaveLength(1);
    expect(kickoff[0]!.text).toContain("You are Mira. Your teammates are Theo.");
    expect(start.input[0].text).toContain("You are Theo. Your teammates are Mira.");
    for (const input of [kickoff, start.input]) {
      expect(input[0].text).toMatch(/Team kickoff in #general[\s\S]+Current Goal: Find the answer/);
    }
    const sections = [...teamManual, sharedFolderLine, memoryRules];
    expect(f.sdk.last().options.systemPrompt).toMatchObject({ preset: "claude_code", append: sections.join("\n\n") });
    expect(Object.keys(start.additionalContext)).toEqual(sections.map((_, i) => "terret_team_0" + (i + 1)));
    expect(Object.values(start.additionalContext)).toEqual(sections.map(value => ({ kind: "application", value })));
    for (const s of sections) expect(Buffer.byteLength(s)).toBeLessThan(4000);
    const [miraTools, theoTools] = [await f.claudeTools(), await f.codexTools()];
    expect((await call(miraTools, "send_message", { text: "I claim the inventory." })).thread).toBe("general");
    expect((await call(theoTools, "send_message", { text: "Agreed." })).thread).toBe("general");
    const answer = "Two files, one word counter.";
    const proposal = await call(miraTools, "raise", { kind: "finish", body: { answer } });
    expect(await f.client.request("needsYou.list", { teamId })).toEqual([]);
    const review = await call(theoTools, "claim", { kind: "review", id: proposal.deliverTaskId });
    await call(theoTools, "submit", { kind: "review", id: review.id, criteria: review.acceptanceCriteria.map((criterion: string) => ({ criterion, passed: true, evidence: "Checked the inventory." })) });
    const [card] = await f.client.request("needsYou.list", { teamId });
    expect(card).toMatchObject({ decisionId: proposal.id, kind: "finish" });
    expect((await f.client.request("team.get", { teamId })).goal.state).toBe("active");
    await f.client.request("team.rule", { teamId: card!.teamId, decisionId: card!.decisionId!, approve: true });
    expect((await f.client.request("team.decisions", { teamId })).filter(d => d.kind === "finish"))
      .toMatchObject([{ state: "approved", body: { answer }, readyForApproval: true }]);
    expect((await f.client.request("team.get", { teamId })).goal.state).toBe("done");
  });

  it("confirms the Claude closing before a displayed private steer reaches its later turn", async () => {
    const f = await fixture(), team = await f.create([mira]), sessionId = team.members[0]!.sessionId;
    const view = () => sessionOpsTranscript.subscribe(f.server.sessions, "test", sessionId).view;
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(f.sdk.last()?.inputs).toHaveLength(1));
    const q = f.sdk.last(), opening = q.inputs[0]!.uuid!;
    q.emit(assistant("opening", [], { user_message_uuid: opening }));
    await f.client.request("session.steer", { sessionId, input: text("Answer privately") });
    await vi.waitFor(() => expect(view().items).toContainEqual(expect.objectContaining({ turnId: opening, origin: "you", input: text("Answer privately") })));
    q.emit(assistant("team", text(teamClosing), { user_message_uuid: opening }), result());
    await vi.waitFor(() => expect(view().items).toContainEqual(expect.objectContaining({ turnId: opening, text: teamClosing, teamReply: true })));
    const steer = q.inputs[1]!.uuid!;
    q.emit(assistant("direct", text(teamClosing), { user_message_uuid: steer }), result());
    await vi.waitFor(() => {
      const direct = view().items.find(i => i.id.startsWith("direct"));
      expect(direct).toMatchObject({ kind: "assistant_message", text: teamClosing });
      expect(direct).not.toHaveProperty("teamReply");
      expect(view().items.find(i => i.id === steer)?.turnId).toBe(direct?.turnId);
    });
    const { id: teamId } = team;
    expect(await f.client.request("team.turns", { teamId })).toMatchObject({ turns: [{ sessionId, turnId: opening }], nextBefore: null });
    const read = { teamId, sessionId, turnId: opening };
    expect(await f.client.request("team.readTurn", read)).toEqual([expect.objectContaining({ text: teamClosing, teamReply: true })]);
    await expect(f.client.request("team.readTurn", { ...read, teamId: "different-team" })).rejects.toThrow("Unknown team turn");
    await f.client.request("team.removeMember", { teamId, sessionId });
    expect(await f.client.request("team.readTurn", read)).toEqual([expect.objectContaining({ text: teamClosing })]);
  });

  it("keeps the Codex private answer when it arrives before its input echo after a team turn", async () => {
    const f = await fixture(), team = await f.create([theo]), sessionId = team.members[0]!.sessionId;
    const view = () => sessionOpsTranscript.subscribe(f.server.sessions, "test", sessionId).view;
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(f.rpc.calls("turn/start")).toHaveLength(1));
    const first = f.rpc.calls("turn/start")[0], threadId = first.threadId;
    const teamAnswer = { type: "agentMessage", id: "team-answer", text: teamClosing, phase: "final_answer" };
    f.rpc.notify("turn/completed", { threadId, turn: turn("codex-1", "completed", { items: [userMessage(first), teamAnswer] }) });
    await vi.waitFor(() => expect(view().items).toContainEqual(expect.objectContaining({ id: teamAnswer.id, teamReply: true })));
    f.rpc.on("turn/start", () => {
      const started = turn("private");
      f.rpc.notify("turn/started", { threadId, turn: started });
      return { turn: started };
    });
    await f.client.request("session.send", { sessionId, input: text("Answer privately") });
    const answer = { ...teamAnswer, id: "private-answer" };
    f.rpc.notify("item/completed", { threadId, turnId: "private", item: answer });
    await vi.waitFor(() => expect(view().items).toContainEqual(expect.objectContaining({ id: answer.id, text: teamClosing })));
    const second = f.rpc.calls("turn/start")[1];
    f.rpc.echo("private", second);
    f.rpc.notify("turn/completed", { threadId, turn: turn("private", "completed", { items: [userMessage(second), answer] }) });
    await vi.waitFor(() => expect(view().turnCompletions?.private).toMatchObject({ kind: "private" }));
    expect(view().items.find(i => i.id === answer.id)).not.toHaveProperty("teamReply");
  });

  it("resends a native Claude append as a hidden preamble after resume and again after compaction", async () => {
    const f = await fixture(), team = await f.create([mira]), sessionId = team.members[0]!.sessionId;
    const view = () => sessionOpsTranscript.subscribe(f.server.sessions, "test", sessionId).view;
    const send = (message: string) => f.client.request("session.send", { sessionId, input: text(message) });
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(f.sdk.last()?.inputs).toHaveLength(1));
    const first = f.sdk.last();
    expect(blocks(first, 0)).toHaveLength(1);
    finish(first);
    await vi.waitFor(() => expect(view().activeTurnId).toBeNull());
    first.end();
    await vi.waitFor(() => expect(view().status).toBe("error"));
    await send("After resume");
    const q = f.sdk.last();
    expect(q).not.toBe(first);
    expect(blocks(q, 0)).toEqual([expect.objectContaining({ text: expect.stringContaining(teamManual[0]) }), ...text("After resume")]);
    finish(q);
    await vi.waitFor(() => expect(view().activeTurnId).toBeNull());
    q.emit({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 500 } });
    await vi.waitFor(() => expect(view().items.some(i => i.kind === "compaction")).toBe(true));
    await send("After compaction");
    expect(blocks(q, 1)).toEqual([expect.objectContaining({ text: expect.stringContaining(teamManual[0]) }), ...text("After compaction")]);
    finish(q);
    await vi.waitFor(() => expect(view().activeTurnId).toBeNull());
    expect(JSON.stringify(view().items)).not.toContain("terret_instructions");
    await send("Again");
    expect(blocks(q, 2)).toEqual(text("Again"));
  });

  it("skips an obsolete queued kickoff and sends the replacement after a private turn", async () => {
    const f = await fixture(), team = await f.create([mira]), sessionId = team.members[0]!.sessionId;
    await f.client.request("team.setRole", { teamId: team.id, sessionId, role: "Supervisor" });
    await f.client.request("session.send", { sessionId, input: text("Private work first") });
    const q = f.sdk.last();
    f.server.teams.advance(2000);
    const queued = () => f.server.sessions.repos.queue.queuedItems(sessionId).filter(row => row.origin === "fabric");
    await vi.waitFor(() => expect(JSON.stringify(queued())).toContain("Find the answer"));
    const tools = await f.claudeTools();
    await expect(call(tools, "raise", { kind: "goal", body: { text: "Replacement Goal" } })).resolves.toMatchObject({ state: "approved" });
    finish(q);
    await vi.waitFor(() => expect(q.inputs).toHaveLength(2));
    const delivered = blocks(q, 1).map(b => b.text).join("\n");
    expect(delivered).toContain("Current Goal: Replacement Goal");
    expect(delivered).not.toContain("Find the answer");
  });

  it.each(["fabric", "private"] as const)("preserves a rate-limited Codex %s turn's audience and starting threads", async kind => {
    const f = await fixture(), team = await f.create([theo]), sessionId = team.members[0]!.sessionId;
    const view = () => sessionOpsTranscript.subscribe(f.server.sessions, "test", sessionId).view;
    if (kind === "private") await f.client.request("session.send", { sessionId, input: text("Private work") });
    else f.server.teams.advance(2000);
    await vi.waitFor(() => expect(f.rpc.calls("turn/start")).toHaveLength(1));
    const first = f.rpc.calls("turn/start")[0], threadId = first.threadId;
    f.rpc.notify("turn/completed", { threadId, turn: turn("codex-1", "failed", {
      error: { message: "Usage limit", codexErrorInfo: "usageLimitExceeded" }, items: [userMessage(first)],
    }) });
    await vi.waitFor(() => expect(f.presence(sessionId)).toBe("blocked"));
    f.server.teams.rateLimit(sessionId, 0);
    await vi.waitFor(() => expect(f.rpc.calls("turn/start")).toHaveLength(2));
    const second = f.rpc.calls("turn/start")[1];
    expect(second.input[0].text).toBe("Continue where you left off.");
    const tools = await f.codexTools();
    const post = call(tools, "send_message", { text: "Continuing the work" });
    if (kind === "fabric") await expect(post).resolves.toMatchObject({ thread: "general" });
    else await expect(post).rejects.toThrow("thread_required");
    const answer = { type: "agentMessage", id: "continued", text: teamClosing, phase: "final_answer" };
    f.rpc.notify("turn/completed", { threadId, turn: turn("codex-2", "completed", { items: [userMessage(second), answer] }) });
    await vi.waitFor(() => expect(view().turnCompletions?.["codex-2"]).toMatchObject({ kind }));
    const reply = view().items.find(i => i.id === answer.id);
    expect(reply?.kind === "assistant_message" && reply.teamReply).toBe(kind === "fabric" ? true : undefined);
  });

  it("reminds a member about earlier team actions after clearing its native conversation", async () => {
    const f = await fixture();
    const team = await f.create([mira]), id = team.members[0]!.sessionId;
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(f.sdk.last()?.inputs).toHaveLength(1));
    const q = f.sdk.last();
    await call(await f.claudeTools(), "send_message", { text: "I claim the inventory." });
    finish(q);
    await vi.waitFor(() => expect(f.presence(id)).toBe("idle"));
    q.emit({ type: "conversation_reset", new_conversation_id: "cleared", trigger: "clear" });
    await vi.waitFor(() => expect(readMainStore(f.dataDir, db => db.prepare("SELECT turn_id FROM fabric_turns WHERE session_id = ?").all(id))).toHaveLength(0));
    await f.client.request("team.resume", { sessionId: id });
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(blocks(q, q.inputs.length - 1).some(b => b.text.includes("Your earlier claims"))).toBe(true));
    const posts = await f.client.request("team.readThread", { teamId: team.id, thread: "general" });
    expect(posts.map(post => post.text)).toEqual(["I claim the inventory."]);
  });

  it("uses only a confirmed start for no-reply and implicit addressing, including a late Codex echo", async () => {
    const f = await fixture();
    const team = await f.create([theo]), id = team.members[0]!.sessionId;
    const thread = { teamId: team.id, thread: "general" };
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(f.presence(id)).toBe("working"));
    f.finishCodex();
    await vi.waitFor(() => expect(f.presence(id)).toBe("idle"));
    const tools = await f.codexTools();
    f.rpc.on("turn/start", p => {
      const started = turn("codex-2");
      f.rpc.notify("turn/started", { threadId: p.threadId, turn: started });
      return { turn: started };
    });
    await f.client.request("team.post", { ...thread, text: "@Theo start?" });
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(f.rpc.calls("turn/start")).toHaveLength(2));
    const start = f.rpc.calls("turn/start")[1];
    f.rpc.echo("codex-2", start);
    await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.server.sessions, "test", id).view.activeTurnKind).toBe("fabric"));
    expect((await call(tools, "send_message", { text: "Reply to the starting thread", refs: ["#1"] })).thread).toBe("general");
    f.rpc.notify("turn/completed", { threadId: start.threadId, turn: turn("codex-2", "completed") });
    await vi.waitFor(() => expect(f.presence(id)).toBe("idle"));
    f.rpc.on("turn/start", p => {
      const started = turn("codex-3", "inProgress", { items: [userMessage(p)] });
      f.rpc.notify("turn/started", { threadId: p.threadId, turn: started });
      return { turn: started };
    });
    await f.client.request("team.post", { ...thread, text: "@Theo another start?" });
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(f.presence(id)).toBe("working"));
    await f.client.request("team.post", { ...thread, text: "@Theo steer?" });
    await vi.waitFor(() => expect(f.rpc.calls("turn/steer")).toHaveLength(1));
    f.rpc.notify("turn/completed", { threadId: start.threadId, turn: turn("codex-3", "completed") });
    await vi.waitFor(() => expect(f.presence(id)).toBe("idle"));
    expect((await call(tools, "my_status")).obligations).toEqual([
      { ref: "#general 1", state: "answered" }, { ref: "#general 3", state: "no_reply" }, { ref: "#general 4", state: "open" },
    ]);
  });

  it("routes a steer that becomes a start and retries it after a failed turn", async () => {
    const f = await fixture();
    const team = await f.create([theo]), sessionId = team.members[0]!.sessionId;
    const teamId = team.id;
    const { name: thread } = await f.client.request("team.createThread", { teamId, name: "design" });
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(f.presence(sessionId)).toBe("working"));
    const tools = await f.codexTools();
    f.rpc.on("turn/steer", () => {
      f.finishCodex();
      throw Object.assign(new Error("no active turn to steer"), { code: -32600 });
    });
    await f.client.request("team.post", { teamId, thread, text: "@Theo design question?" });
    await vi.waitFor(() => expect(f.rpc.calls("turn/start")).toHaveLength(2));
    const firstStart = f.rpc.calls("turn/start")[1];
    expect(firstStart.input[0].text).toContain("in #design (#1)");
    f.finishCodex("failed");
    await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.server.sessions, "test", sessionId).view.activeTurnId).toBeNull());
    f.server.teams.advance(5000);
    await vi.waitFor(() => expect(f.rpc.calls("turn/start")).toHaveLength(3));
    expect(f.rpc.calls("turn/start")[2].input[0].text).toContain("in #design (#1)");
    expect(await call(tools, "send_message", { text: "Design reply" })).toMatchObject({ thread, number: 2 });
  });

  it("isolates team clocks and pauses when every member is held or limited", async () => {
    const f = await fixture();
    const one = await f.create([mira, theo]);
    const two = await f.create([{ ...mira, displayName: "Other" }]);
    const first = f.server.teams["team"](one.id), second = f.server.teams["team"](two.id);
    const paused = vi.spyOn(first.host, "advance");
    const running = vi.spyOn(second.host, "advance");
    hold(f.server.sessions, one.members[0]!.sessionId);
    setRateLimits(f.server.sessions, [one.members[1]!.sessionId], Date.now() + 60_000);
    f.server.teams.advance(500);
    expect(paused).not.toHaveBeenCalled();
    expect(running).toHaveBeenCalledOnce();
    const effects = f.server.teams["effects"];
    const drain = effects.drain.bind(effects);
    vi.spyOn(effects, "drain").mockImplementation((team, changed) => {
      if (team.id === one.id) throw new Error("Injected outbox failure");
      drain(team, changed);
    });
    f.server.teams.advance(500);
    expect(running).toHaveBeenCalledTimes(2);
  });

  it("projects approvals into Needs you, rules in the kernel, and holds the team on finish", async () => {
    const f = await fixture();
    const team = await f.create([mira]), teamId = team.id;
    const changes: NeedsYouItem[] = [];
    f.client.on("needsYou.updated", item => changes.push(item));
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(f.sdk.last()?.inputs.length).toBe(1));
    const tools = await f.claudeTools();
    const goal = await call(tools, "raise", { kind: "goal", body: { text: "A clearer goal" } });
    const [card] = await f.client.request("needsYou.list", { teamId });
    expect(card).toMatchObject({ kind: "goal", decisionId: goal.id, summary: expect.stringContaining("A clearer goal") });
    expect(changes).toContainEqual(card);
    await f.client.request("team.rule", { teamId, decisionId: goal.id, approve: true });
    expect((await call(tools, "my_status")).goal.text).toBe("A clearer goal");
    expect(changes.at(-1)?.resolvedAt).toEqual(expect.any(Number));
    const q = f.sdk.last();
    const previousInputs = q.inputs.length;
    q.emit(assistant("old", [], { user_message_uuid: q.inputs[0]!.uuid }),
      result({ user_message_uuids: q.inputs.map(i => i.uuid) }));
    await vi.waitFor(() => expect(f.presence(team.members[0]!.sessionId)).toBe("idle"));
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(q.inputs.length).toBeGreaterThan(previousInputs));
    expect(blocks(q, previousInputs).map(b => b.text).join("\n")).toContain("Current Goal: A clearer goal");
    const done = await call(tools, "raise", { kind: "finish", body: { answer: "Shipped" } });
    expect(done).toMatchObject({ readyForApproval: true, deliverTaskId: expect.any(String) });
    const [finishCard] = await f.client.request("needsYou.list", {});
    await f.client.request("team.rule", { teamId: finishCard!.teamId, decisionId: finishCard!.decisionId!, approve: true });
    expect(await f.client.request("team.get", { teamId })).toMatchObject({ state: "done", members: [{ held: true }], goal: { state: "done" } });
    expect(await f.client.request("needsYou.list", {})).toEqual([]);
    expect((await f.client.request("team.decisions", { teamId })).at(-1)).toMatchObject({ id: done.id, state: "approved" });
    const reopen = await call(tools, "raise", { kind: "goal", body: { text: "Next goal" } });
    await f.client.request("team.rule", { teamId, decisionId: reopen.id, approve: true });
    expect(await f.client.request("team.get", { teamId })).toMatchObject({ state: "active", members: [{ held: false }] });
  });

  it("withdraws a declined Final answer and offers the revised answer for approval", async () => {
    const f = await fixture(), team = await f.create([mira]), teamId = team.id;
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(f.sdk.last()?.inputs).toHaveLength(1));
    const tools = await f.claudeTools();
    const proposal = await call(tools, "raise", { kind: "finish", body: { answer: "First answer" } });
    const needs = () => f.client.request("needsYou.list", { teamId });
    const [first] = await needs();
    await f.client.request("team.rule", { teamId: first!.teamId, decisionId: first!.decisionId!, approve: false, reason: "Include the source." });
    expect(await needs()).toEqual([]);
    expect(await f.client.request("team.readThread", { teamId, thread: "general" })).toContainEqual(expect.objectContaining({
      sender: { kind: "user" }, text: "Include the source.",
    }));
    await call(tools, "submit", { kind: "task", id: proposal.deliverTaskId, text: "Revised answer with source" });
    const [second] = await needs();
    expect(second).toMatchObject({ decisionId: proposal.id, kind: "finish", summary: expect.stringContaining("Revised answer with source") });
    expect(second!.id).not.toBe(first!.id);
    await f.client.request("team.rule", { teamId: second!.teamId, decisionId: second!.decisionId!, approve: true });
    expect((await f.client.request("team.get", { teamId })).goal.state).toBe("done");
  });

  it("re-offers work to an idle team and shows one Needs you card if it still waits", async () => {
    const f = await fixture(), team = await f.create([mira]), teamId = team.id;
    const agent = team.members[0]!.sessionId;
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(f.sdk.last()?.inputs).toHaveLength(1));
    const q = f.sdk.last(), tools = await f.claudeTools();
    finish(q);
    await vi.waitFor(() => expect(f.presence(agent)).toBe("idle"));
    const { tasks: [id] } = await call(tools, "raise", { kind: "new_task", body: { title: "Research options", acceptanceCriteria: ["Sources"] } });
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(q.inputs).toHaveLength(2));
    finish(q);
    await vi.waitFor(() => expect(f.presence(agent)).toBe("idle"));
    f.server.teams.advance(300_000);
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(q.inputs).toHaveLength(3));
    expect(blocks(q, 2).map(b => b.text)).toContainEqual(expect.stringMatching(/still open: Task offer/));
    finish(q);
    await vi.waitFor(() => expect(f.presence(agent)).toBe("idle"));
    f.server.teams.advance(300_000);
    f.server.teams.advance(300_000);
    const needs = () => f.client.request("needsYou.list", { teamId });
    expect((await needs()).filter(card => card.kind === "idle_team")).toMatchObject([{
      work: { kind: "idle_team", waitingOn: expect.stringContaining("Research options") },
    }]);
    await f.client.request("team.workAction", { teamId, action: { type: "dismiss", id, reason: "Already covered." } });
    expect((await f.client.request("team.get", { teamId })).tasks).toMatchObject([{ state: "dismissed" }]);
    expect((await needs()).filter(card => card.kind === "idle_team")).toEqual([]);
  });

  it("starts every ready member across teams and accounts while earlier turns are still working", async () => {
    const f = await fixture();
    const team = await f.create([mira, { ...mira, displayName: "Ada" }]);
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(team.members.filter(m => f.presence(m.sessionId) === "working")).toHaveLength(2));
    const otherAccount = await f.create([theo]);
    const other = await f.create([{ ...mira, displayName: "Lin" }]);
    f.server.teams.advance(2000);
    await vi.waitFor(() => {
      expect([...team.members, ...otherAccount.members, ...other.members].map(m => f.presence(m.sessionId))).toEqual(["working", "working", "working", "working"]);
      expect(f.rpc.calls("turn/start")).toHaveLength(1);
      expect(f.sdk.queries).toHaveLength(3);
    });
    const q = f.sdk.queries[0]!;
    const approval = q.options.canUseTool!("Bash", { command: "pwd" }, { signal: new AbortController().signal, toolUseID: "pending", requestId: "pending" });
    const blocked = await vi.waitUntil(() => team.members.find(m => f.presence(m.sessionId) === "blocked"));
    expect([...team.members, ...otherAccount.members, ...other.members].filter(m => m.sessionId !== blocked.sessionId).map(m => f.presence(m.sessionId)))
      .toEqual(["working", "working", "working"]);
    await f.client.request("session.respond", { sessionId: blocked.sessionId, requestId: "pending", response: { kind: "decision", decision: "allow" } });
    expect(await approval).toMatchObject({ behavior: "allow" });
  });

  it("shares account backoff across teams and pauses active-time advances until the account recovers", async () => {
    const f = await fixture();
    const a = await f.create([mira, { ...mira, displayName: "Ada" }]), b = await f.create([{ ...mira, displayName: "Lin" }]);
    // Start a private turn before either team's two-second quiet window expires.
    await f.client.request("session.send", { sessionId: a.members[0]!.sessionId, input: text("private") });
    const q = f.sdk.last();
    const tools = await f.claudeTools(q);
    const ballot = await call(tools, "raise", { kind: "plan", body: { tasks: [{ title: "Draft", acceptanceCriteria: ["Readable"] }], vote: true } });
    q.emit({ type: "rate_limit_event", rate_limit_info: { rateLimitType: "five_hour", utilization: 1, status: "rejected" } });
    await vi.waitFor(() => expect([...a.members, ...b.members].map(m => f.presence(m.sessionId))).toEqual(["blocked", "blocked", "blocked"]));
    f.server.teams.advance(30 * 60_000);
    expect((await call(tools, "read", { kind: "decision", id: ballot.id })).vote.state).toBe("open");
    q.emit({ type: "rate_limit_event", rate_limit_info: { rateLimitType: "five_hour", utilization: 0.2 } });
    await vi.waitFor(() => expect(f.presence(b.members[0]!.sessionId)).toBe("idle"));
    expect(f.sdk.queries).toHaveLength(1);
    f.server.teams.advance(1000);
    expect(f.presence(b.members[0]!.sessionId)).toBe("idle");
    f.server.teams.advance(1000);
    await vi.waitFor(() => expect(f.sdk.queries.length).toBeGreaterThan(1));
    f.server.teams.advance(30 * 60_000);
    expect((await call(tools, "read", { kind: "decision", id: ballot.id })).vote.state).toBe("failed");
  });

  it("preserves the account reset window after its last reporting member leaves", async () => {
    const f = await fixture(), team = await f.create([mira]), id = team.members[0]!.sessionId;
    await f.client.request("session.send", { sessionId: id, input: text("private") });
    const q = f.sdk.last();
    q.emit({ type: "rate_limit_event", rate_limit_info: { rateLimitType: "five_hour", utilization: 1,
      resetsAt: Math.ceil(Date.now() / 1000) + 300 } });
    await vi.waitFor(() => expect(f.presence(id)).toBe("blocked"));
    finish(q);
    await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.server.sessions, "test", id).view.activeTurnId).toBeNull());
    await f.client.request("team.removeMember", { teamId: team.id, sessionId: id });
    const replacement = await f.create([{ ...mira, displayName: "Ada" }]);
    expect(replacement.members[0]?.presence).toBe("blocked");
  });

  it("dismisses worktree alerts and Held members' reset notices independently", async () => {
    const f = await fixture();
    const { id: teamId, members } = await f.create([{ ...mira, autoResume: false }]);
    const sessionId = members[0]!.sessionId;
    f.server.teams.folders.alerts.put(teamId, "task-a", sessionId, "main_copy", "The main copy changed", { paths: ["src/a.ts"] });
    f.server.teams.rateLimit(sessionId, null);
    f.server.teams.rateLimit(sessionId, 0);

    const needs = () => f.client.request("needsYou.list", { teamId });
    const cards = await needs();
    const alert = cards.find(c => c.kind === "main_copy"), reset = cards.find(c => c.kind === "usage_limit_reset");
    expect(alert).toMatchObject({ sessionId, paths: ["src/a.ts"] });
    expect(reset).toMatchObject({ sessionId });
    await f.client.request("needsYou.resolve", { id: alert!.id, action: "dismiss" });
    expect(await needs()).toEqual([reset]);
    await f.client.request("needsYou.resolve", { id: reset!.id, action: "dismiss" });
    expect(await needs()).toEqual([]);
    expect(f.presence(sessionId)).toBe("held");
  });

  it("keeps a member's private chat available while teammates are working", async () => {
    const f = await fixture();
    const team = await f.create([mira, { ...mira, displayName: "Ada" }, { ...mira, displayName: "Lin" }]);
    for (const member of team.members.slice(0, 2)) {
      await f.client.request("session.send", { sessionId: member.sessionId, input: text("Keep working") });
    }
    expect(team.members.slice(0, 2).map(m => f.presence(m.sessionId))).toEqual(["working", "working"]);
    const receipt = await f.client.request("session.send", { sessionId: team.members[2]!.sessionId, input: text("private") });
    expect(receipt.turnId).toEqual(expect.any(String));
    expect(blocks(f.sdk.last(), 0)).toEqual(text("private"));
  });

  it("delivers an earlier message before a vote notice queued behind the same private turn", async () => {
    const f = await fixture();
    const team = await f.create([mira]), sessionId = team.members[0]!.sessionId;
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(f.presence(sessionId)).toBe("working"));
    const q = f.sdk.last(), tools = await f.claudeTools();
    finish(q);
    await vi.waitFor(() => expect(f.presence(sessionId)).toBe("idle"));
    await f.client.request("session.send", { sessionId, input: text("private") });
    await f.client.request("team.post", { teamId: team.id, thread: "general", text: "@Mira first", needsReply: false });
    const vote = await call(tools, "raise", { kind: "plan", body: { tasks: [{ title: "Draft", acceptanceCriteria: ["Readable"] }], vote: true } });
    expect(q.inputs).toHaveLength(2);
    finish(q);
    await vi.waitFor(() => expect(q.inputs).toHaveLength(3));
    expect(blocks(q, 2).map(b => b.text)).toContainEqual(expect.stringContaining("@Mira first"));
    finish(q);
    await vi.waitFor(() => expect(q.inputs).toHaveLength(4));
    expect(blocks(q, 3).map(b => b.text)).toContainEqual(expect.stringContaining(`Vote requested on ${vote.id}`));
  });

  it("converts a running chat, queues its draft privately and pins the user-edited Goal", async () => {
    const f = await fixture();
    const chat = await f.client.request("session.create", { projectId: f.project.id, harness: "claude", draft: { mode: "ask" }, input: text("Review the importer") });
    const original = f.sdk.last();
    await vi.waitFor(() => expect(original.inputs).toHaveLength(1));
    const params = { sessionId: chat.id, displayName: "Mira", agents: [theo] };
    await expect(f.client.request("team.fromSession", { ...params, agents: [mira] })).rejects.toThrow(/distinct/i);
    expect(await f.client.request("team.list")).toHaveLength(0);
    const team = await f.client.request("team.fromSession", params);
    expect(team.members.map(m => m.displayName)).toEqual(["Mira", "Theo"]);
    expect(team.members[0]?.sessionId).toBe(chat.id);
    expect(team.goal.text).toBe("");
    await expect(f.client.request("team.fromSession", params)).rejects.toThrow(/already a team member/);
    expect(await f.client.request("team.list")).toHaveLength(1);
    expect(await f.client.request("session.list")).toHaveLength(2);
    finish(original);
    await vi.waitFor(() => { expect(f.sdk.last()).not.toBe(original); expect(f.sdk.last().inputs).toHaveLength(1); }, { timeout: 5000 });
    const snapshot = await f.client.request("session.subscribe", { sessionId: chat.id });
    expect(snapshot.view.items).toContainEqual(expect.objectContaining({ kind: "user_message", origin: "you",
      input: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("Raise a goal decision") })]) }));
    const tools = await f.claudeTools();
    const proposal = await call(tools, "raise", { kind: "goal", body: { text: "Review the importer and its fixtures" } });
    const [card] = await f.client.request("needsYou.list", { teamId: team.id });
    expect(card?.decisionId).toBe(proposal.id);
    await expect(f.client.request("team.rule", { teamId: card!.teamId, decisionId: card!.decisionId!, approve: false, goalText: "New" })).rejects.toThrow(/approving ruling/);
    const edited = "Ship the importer with a migration fixture.";
    expect(await f.client.request("team.rule", { teamId: card!.teamId, decisionId: card!.decisionId!, approve: true, goalText: edited }))
      .toMatchObject({ id: proposal.id, state: "approved", body: { text: edited } });
    expect((await f.client.request("team.get", { teamId: team.id })).goal.text).toBe(edited);
    expect(await f.client.request("team.readThread", { teamId: team.id, thread: "general" })).toEqual([]);
    expect(await f.client.request("needsYou.list", { teamId: team.id })).toEqual([]);
  });

  it("applies the team workspace and the source chat's auto-resume setting together", async () => {
    const f = await fixture();
    const { id: sessionId } = await f.client.request("session.create", { projectId: f.project.id, harness: "claude", draft: { mode: "ask" } });
    const team = await f.client.request("team.fromSession", {
      sessionId, displayName: "Mira", agents: [theo], defaultWorkspace: "worktree", autoResume: false,
    });
    expect(team).toMatchObject({ defaultWorkspace: "worktree", members: [{ sessionId, autoResume: false }, { displayName: "Theo", autoResume: true }] });
  });

  it("creates and closes Board threads and keeps removed senders addressable in history", async () => {
    const f = await fixture();
    const { id: teamId, members } = await f.create();
    const thread = await f.client.request("team.createThread", { teamId, name: "questions" });
    expect(thread.members).toEqual(members.map(m => m.sessionId));
    await f.client.request("team.setPlanning", { teamId, thread: thread.name, scope: "thread", on: true });
    await f.client.request("team.closeThread", { teamId, thread: thread.name });
    expect((await f.client.request("team.get", { teamId })).threads.find(t => t.name === thread.name)).toMatchObject({ closed: true, planning: false });
    await expect(f.client.request("team.post", { teamId, thread: thread.name, text: "After close" })).rejects.toThrow(/closed/);
    await f.client.request("team.removeMember", { teamId, sessionId: members[0]!.sessionId });
    expect((await f.client.request("team.get", { teamId })).formerNames).toEqual({ [members[0]!.sessionId]: "Mira" });
  });

  it("adds existing and new sessions, applies thread Planning, and removes the old session's team tools", async () => {
    const f = await fixture();
    await f.client.request("settings.set", { integrations: { delegation: false } });
    const ordinary = await f.client.request("session.create", { projectId: f.project.id, harness: "claude", draft: { mode: "ask" } });
    const solo = await f.claudeTools();
    expect((await solo.listTools()).tools.map(t => t.name)).toEqual(["terret_guide", "propose_team", "read_memory", "save_memory", "forget_memory", "search_chats", "read_chat", "report_fixes"]);
    const conversion = { sessionId: ordinary.id, displayName: "Ada" };
    await expect(f.client.request("team.fromSession", { ...conversion, agents: [{ ...mira, displayName: "aDa" }] }))
      .rejects.toThrow(/distinct agent names/);
    const added = await f.client.request("team.fromSession", { ...conversion, agents: [mira, theo] });
    const teamId = added.id;
    expect(added.members.map(m => m.displayName)).toEqual(["Ada", "Mira", "Theo"]);
    await vi.waitFor(() => expect(f.sdk.last().inputs).toHaveLength(1));
    const q = f.sdk.last(), former = await f.claudeTools(q);
    expect((await former.listTools()).tools).toHaveLength(4 + teamTools.length);
    expect(blocks(q, 0)).toEqual([
      { type: "text", text: expect.stringContaining(teamManual[0]) },
      { type: "text", text: expect.stringContaining("Draft the team's Goal") },
    ]);
    expect(q.options).toMatchObject({ resume: ordinary.nativeId });
    expect(q.options.systemPrompt).not.toHaveProperty("append");
    finish(q);
    await vi.waitFor(() => expect(f.presence(ordinary.id)).toBe("idle"));
    expect(await f.client.request("session.list", {})).toHaveLength(3);
    const thread = { teamId, thread: "general" };
    await expect(f.client.request("team.post", { ...thread, text: "Invalid reply", refs: ["#999"] })).rejects.toThrow(/#999/);
    expect((await f.client.request("team.get", { teamId })).threads[0]?.planning).toBe(false);
    const enabled = await f.client.request("team.setPlanning", { ...thread, scope: "thread", on: true });
    expect(enabled).toMatchObject({ kind: "switch_mode", state: "approved", raiser: { kind: "user" }, decidedBy: "user" });
    await f.client.request("team.post", { ...thread, text: "Plan this" });
    expect((await f.client.request("team.get", { teamId })).threads[0]?.planning).toBe(true);
    await f.client.request("team.setPlanning", { ...thread, scope: "thread", on: false });
    expect(await f.client.request("team.readThread", thread)).toMatchObject([
      { kind: "notice", sender: { kind: "user" }, text: expect.stringContaining("turned Planning on") },
      { text: "Plan this" },
      { kind: "notice", sender: { kind: "user" }, text: expect.stringContaining("turned Planning off") },
    ]);
    await f.client.request("session.send", { sessionId: ordinary.id, input: text("joined") });
    expect(blocks(q, 1)).toEqual(text("joined"));
    finish(q);
    await vi.waitFor(() => expect(q.inputs).toHaveLength(3), { timeout: 5000 });
    expect(blocks(q, 2).map(b => b.text)).toEqual(expect.arrayContaining([
      expect.stringContaining("turned Planning on"), expect.stringContaining("Plan this"), expect.stringContaining("turned Planning off"),
    ]));
    finish(q);
    await vi.waitFor(() => expect(f.presence(ordinary.id)).toBe("idle"));
    await f.client.request("team.removeMember", { teamId, sessionId: ordinary.id });
    expect((await f.client.request("team.get", { teamId })).members.map(m => m.displayName)).toEqual(["Mira", "Theo"]);
    expect((await f.client.request("session.subscribe", { sessionId: ordinary.id })).summary.team).toBeUndefined();
    expect((await former.callTool({ name: "my_status" })).isError).toBe(true);
    expect((await (await f.claudeTools()).listTools()).tools.map(t => t.name)).toEqual(["terret_guide", "propose_team", "read_memory", "save_memory", "forget_memory", "search_chats", "read_chat", "report_fixes"]);
    await f.client.request("session.send", { sessionId: ordinary.id, input: text("private after leaving") });
    const afterLeaving = f.sdk.last();
    expect(blocks(afterLeaving, 0)).toEqual([{ type: "text", text: expect.stringContaining("This chat no longer has Terret teammates.") }, ...text("private after leaving")]);
    finish(afterLeaving);
    await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.server.sessions, "test", ordinary.id).view.activeTurnId).toBeNull());
    await f.client.request("session.send", { sessionId: ordinary.id, input: text("still solo") });
    expect(blocks(afterLeaving, 1)).toEqual(text("still solo"));

    await f.client.request("settings.set", { integrations: { enabled: false } });
    await f.client.request("session.send", { sessionId: added.members.find(m => m.displayName === "Mira")!.sessionId, input: text("private") });
    const off = f.sdk.last();
    expect(off.options.mcpServers?.terret).toBeUndefined();
    expect(off.options.systemPrompt).not.toHaveProperty("append");
  });

  it("records a member's thread switch and waits for the user's ruling on team Planning", async () => {
    const f = await fixture();
    const team = await f.create([theo, mira]), teamId = team.id;
    const agent = { kind: "agent", id: team.members[1]!.sessionId };
    expect(team).toMatchObject({ teamMode: "normal", threads: [{ name: "general", planning: false }] });
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(team.members.map(m => f.presence(m.sessionId))).toEqual(["working", "working"]));
    const claude = await f.claudeTools(), codex = await f.codexTools();
    await call(claude, "create_thread", { name: "design" });
    const local = await call(claude, "raise", { kind: "switch_mode", body: { scope: "thread", thread: "design", on: true } });
    expect(await f.client.request("team.decisions", { teamId })).toContainEqual(expect.objectContaining({
      id: local.id, state: "approved", raiser: agent, decidedBy: agent,
    }));
    expect(await f.client.request("team.get", { teamId })).toMatchObject({ teamMode: "normal", threads: expect.arrayContaining([{ name: "design", planning: true }].map(t => expect.objectContaining(t))) });
    expect(await f.client.request("team.readThread", { teamId, thread: "design" })).toMatchObject([
      { kind: "notice", sender: agent, text: "Mira turned Planning on in #design." },
    ]);
    expect(await f.client.request("needsYou.list", { teamId })).toEqual([]);

    await call(codex, "set_attention", { thread: "general", preference: "wait" });
    const proposal = await call(claude, "raise", { kind: "switch_mode", body: { scope: "team", on: true } });
    expect(await f.client.request("needsYou.list", { teamId })).toMatchObject([{ decisionId: proposal.id }]);
    await f.client.request("team.post", { teamId, thread: "general", text: "Review the plan" });
    expect((await f.client.request("team.get", { teamId })).teamMode).toBe("normal");
    expect(f.rpc.calls("turn/steer")).toHaveLength(0);
    await f.client.request("team.rule", { teamId, decisionId: proposal.id, approve: true });
    expect(await f.client.request("team.get", { teamId })).toMatchObject({ teamMode: "planning", threads: expect.arrayContaining([{ name: "design", planning: true }].map(t => expect.objectContaining(t))) });
    await vi.waitFor(() => expect(f.rpc.calls("turn/steer")[0]?.input).toContainEqual({
      type: "text", text: expect.stringContaining("Review the plan"), text_elements: [],
    }));

    const off = await f.client.request("team.setPlanning", { teamId, scope: "team", on: false });
    expect(off).toMatchObject({ body: { scope: "team", on: false }, state: "approved", raiser: { kind: "user" }, decidedBy: "user" });
    expect(await f.client.request("needsYou.list", { teamId })).toEqual([]);
    expect(await f.client.request("team.get", { teamId })).toMatchObject({ teamMode: "normal", threads: expect.arrayContaining([{ name: "design", planning: true }].map(t => expect.objectContaining(t))) });
  });

  it("validates the Planning scope and retains the team's mode after its last member leaves", async () => {
    const f = await fixture();
    const team = await f.create([mira]), teamId = team.id;
    const wrongScope = { teamId, scope: "team" as const, thread: "general", on: true };
    await expect(f.client.request("team.setPlanning", wrongScope)).rejects.toThrow(/Invalid params/);
    await expect(f.client.request("team.setPlanning", { teamId, scope: "thread", thread: "missing", on: true })).rejects.toThrow(/thread/);
    expect(await f.client.request("team.decisions", { teamId })).toHaveLength(1);

    await f.client.request("team.setPlanning", { teamId, scope: "team", on: true });
    await f.client.request("team.removeMember", { teamId, sessionId: team.members[0]!.sessionId });
    expect(await f.client.request("team.get", { teamId })).toMatchObject({ teamMode: "planning", members: [] });
  });

  it.each(["completed", "interrupted"])("omits the guide pointer on same-turn Codex steers and handles the %s outcome", async outcome => {
    const f = await fixture();
    const team = await f.create([theo]), id = team.members[0]!.sessionId;
    const post = (text: string) => f.client.request("team.post", { teamId: team.id, thread: "general", text, needsReply: false });
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(f.presence(id)).toBe("working"));
    const start = f.rpc.calls("turn/start")[0];
    expect(start.input[0].text).toContain("Team kickoff");
    const tools = await f.codexTools();
    expect((await tools.callTool({ name: "terret_guide", arguments: { topic: "team" } })).isError).toBeFalsy();
    await post("@Theo first steer");
    await post("@Theo second steer");
    await vi.waitFor(() => expect(f.rpc.calls("turn/steer")).toHaveLength(2));
    for (const steer of f.rpc.calls("turn/steer")) expect(steer.input.map((p: { text: string }) => p.text).join(" ")).not.toContain("Call terret_guide");
    f.finishCodex(outcome);
    await vi.waitFor(() => expect(f.presence(id)).toBe("idle"));
    await post("@Theo next wake");
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(f.rpc.calls("turn/start")).toHaveLength(2));
    expect(f.rpc.calls("turn/start")[1].additionalContext).toEqual(start.additionalContext);
  });

  it("allows rewind to a private Codex prompt and preserves General history", async () => {
    const f = await fixture();
    const team = await f.create([theo]), id = team.members[0]!.sessionId;
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(f.presence(id)).toBe("working"));
    const tools = await f.codexTools();
    f.finishCodex();
    await vi.waitFor(() => expect(f.presence(id)).toBe("idle"));
    const privateTurn = await f.client.request("session.send", { sessionId: id, input: text("Check the team guide") });
    f.rpc.echo("codex-2", f.rpc.calls("turn/start")[1]);
    f.finishCodex();
    await vi.waitFor(() => expect(f.presence(id)).toBe("idle"));
    await f.client.request("team.post", { teamId: team.id, thread: "general", text: "@Theo next", needsReply: false });
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(f.rpc.calls("turn/start")).toHaveLength(3));
    expect(f.rpc.calls("turn/start")[2].input[0].text).toContain("@Theo next");
    f.finishCodex();
    await vi.waitFor(() => expect(f.presence(id)).toBe("idle"));
    f.rpc.on("thread/revert", () => ({}));
    const choices = { conversation: true, files: false };
    await expect(f.client.request("session.rewind", { sessionId: id, turnId: "codex-3", choices })).rejects.toThrow("rewind point");
    const { history } = await f.client.request("session.subscribe", { sessionId: id });
    expect(history.turns).toContainEqual(expect.objectContaining({ turnId: privateTurn.turnId, promptActions: true }));
    await f.client.request("session.rewind", { sessionId: id, turnId: privateTurn.turnId!, choices });
    expect((await call(tools, "read", { kind: "thread", thread: "general" })).map((m: { text: string }) => m.text)).toContain("@Theo next");
  });

  it("retries in-flight kickoffs after restart and waits for an explicit Hold to be lifted", async () => {
    const f = await fixture(), team = await f.create(), [claude, codex] = team.members;
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(f.rpc.calls("turn/start")).toHaveLength(1));
    await vi.waitFor(() => expect(f.sdk.last()?.inputs).toHaveLength(1));
    const original = f.sdk.last(), receipt = original.inputs[0]!.uuid!;
    original.emit(assistant("started", [], { user_message_uuid: receipt }));
    await vi.waitFor(() => expect(readMainStore(f.dataDir, db => db.prepare("SELECT count(*) AS n FROM turn_queue WHERE state = 'bound'").get()?.n)).toBe(2));
    const members = team.members.map(({ sessionId }) => ({ sessionId, turn: f.server.teams.memberTeam(sessionId)?.kernel.turn(sessionId) }));
    await f.client.request("team.hold", { sessionId: claude!.sessionId });
    // A crash leaves both starts durable but sends no closing status or result to the host.
    const lost = vi.spyOn(f.server.teams, "observe").mockImplementation(() => {});
    f.client.close();
    await f.server.stop();
    lost.mockRestore();
    const next = new TerretServer({ dataDir: f.dataDir, harnesses: [f.claude, f.codex] });
    try {
      await next.start();
      next.teams.stopClock();
      next.teams.advance(2000);
      await vi.waitFor(() => expect(f.rpc.calls("turn/start")).toHaveLength(2));
      expect(f.rpc.calls("turn/start")[1].input[0].text).toContain("Current Goal: Find the answer");
      expect(f.sdk.last()).toBe(original);
      expect(next.teams.get(team.id).members.find(m => m.sessionId === claude!.sessionId)).toMatchObject({ held: true });
      resume(next.sessions, claude!.sessionId);
      next.teams.advance(2000);
      await vi.waitFor(() => expect(f.sdk.last()).not.toBe(original));
      await vi.waitFor(() => expect(f.sdk.last().inputs).toHaveLength(1));
      expect(blocks(f.sdk.last(), 0).map(b => b.text).join("\n")).toContain("Current Goal: Find the answer");
      for (const { sessionId, turn } of members) {
        expect(next.teams.memberTeam(sessionId)?.kernel.turn(sessionId, turn!.turnId)).toMatchObject({ outcome: "interrupted" });
      }
      expect(next.teams.get(team.id).members.find(m => m.sessionId === codex!.sessionId)).toMatchObject({ held: false });
    } finally { await next.stop(); }
  });

  it("recovers the roster and Goal, and acknowledges an already enqueued delivery once after restart", async () => {
    const f = await fixture(true);
    const team = await f.create([mira]), id = team.members[0]!.sessionId;
    await vi.waitFor(() => expect(f.sdk.last()?.inputs.length).toBe(1), { timeout: 8000 });
    f.server.teams.stopClock();
    const q = f.sdk.last();
    finish(q);
    await vi.waitFor(() => expect(f.presence(id)).toBe("idle"));
    const dispatchId = q.inputs[0]!.uuid!;
    const [item] = f.server.sessions.repos.teamDeliveries.starts(id, dispatchId);
    f.client.close();
    await f.server.stop();
    // Model a crash after the queue transaction committed but before the kernel received its ack.
    const kernel = new DatabaseSync(join(f.dataDir, "teams", team.id + ".sqlite"));
    try {
      kernel.prepare("INSERT INTO outbox (id, kind, payload, created_at) VALUES ('replay', 'deliver', ?, 1)").run(JSON.stringify({
        agent: id, dispatchId, mode: "wake", items: [{ ...item, kind: "notice", sender: null, text: blocks(q, 0)[0]!.text }],
      }));
    } finally { kernel.close(); }
    const next = new TerretServer({ dataDir: f.dataDir, harnesses: [f.claude] });
    try {
      await next.start();
      next.teams.stopClock();
      expect(readMainStore(f.dataDir, db => db.prepare("SELECT count(*) AS n FROM fabric_dispatches").get()?.n)).toBe(1);
      expect(next.teams.get(team.id)).toMatchObject({ goal: team.goal, members: [{ sessionId: id, presence: "idle" }] });
      expect(next.teams.decisions(team.id)).toHaveLength(1);
    } finally { await next.stop(); }
    const reopened = new DatabaseSync(join(f.dataDir, "teams", team.id + ".sqlite"), { readOnly: true });
    try { expect(reopened.prepare("SELECT * FROM outbox").all()).toEqual([]); } finally { reopened.close(); }
  });
});
