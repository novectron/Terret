import * as sessionOpsTranscript from "../src/session-transcript.ts";
import * as sessionOpsInput from "../src/session-input.ts";
import { PROPOSE_TEAM, type TeamSuggestionItem } from "@terret/protocol";
import { expect, it, vi } from "vitest";
import { assistant, result } from "../../../packages/harness-claude/test/fake-query.ts";
import { threadStartResponse } from "../../../packages/harness-codex/test/fake-codex.ts";
import { memoryRules } from "../src/memory-guide.ts";
import { TEAM_SUGGESTION_DISMISSED, TEAM_SUGGESTION_RULE } from "../src/fabric/team-suggestion.ts";
import { TerretServer } from "../src/server.ts";
import { fixture, mira, text, theo } from "./team-host-fixture.ts";

const proposal = {
  goal: "Draft onboarding and troubleshooting in parallel, then review both chapters.",
  reason: "The chapters can be drafted independently.",
  agents: [{ harness: "codex", model: "gpt-test" }],
};

it.each(["claude", "codex"] as const)("shows a team draft after consent in %s auto mode", async harness => {
  const f = await fixture();
  // This test isolates the existing team consent rule from the delegation instructions.
  await f.client.request("settings.set", { integrations: { delegation: false } });
  f.rpc.on("thread/start", ({ cwd }) => ({ ...threadStartResponse("thr_1", cwd), approvalsReviewer: "auto_review" }));
  const { id: sessionId } = await f.client.request("session.create", { projectId: f.project.id, harness, draft: { mode: "auto" } });
  const tools = harness === "claude" ? await f.claudeTools() : await f.codexTools();
  expect((await tools.listTools()).tools.map(t => t.name)).toEqual(["terret_guide", PROPOSE_TEAM, "read_memory", "save_memory", "forget_memory", "search_chats", "read_chat", "report_fixes"]);
  expect((await tools.callTool({ name: "terret_guide" })).content).toEqual([
    expect.objectContaining({ text: expect.stringContaining("After dismissal") }),
  ]);
  if (harness === "claude") {
    expect(f.sdk.last().options.systemPrompt).toMatchObject({ append: expect.stringContaining(TEAM_SUGGESTION_RULE) });
    expect(f.sdk.last().options.permissionMode).toBe("auto");
  } else {
    expect(f.rpc.calls("thread/start")[0]).toMatchObject({ approvalsReviewer: "auto_review" });
  }
  const view = () => sessionOpsTranscript.subscribe(f.server.sessions, "test", sessionId).view;
  const suggestions = () => view().items.filter((i): i is TeamSuggestionItem => i.kind === "team_suggestion");
  const propose = () => tools.callTool({ name: PROPOSE_TEAM, arguments: proposal });
  await f.client.request("session.subscribe", { sessionId });
  expect((await propose()).isError).toBe(true);

  const send = async (prompt: string) => {
    const echoed = new Promise<string | null>(resolve => {
      const off = f.client.on("session.event", ({ sessionId: source, event }) => {
        if (source !== sessionId || event.type !== "item.completed" || event.item.kind !== "user_message" ||
            !event.item.input.some(part => part.type === "text" && part.text === prompt)) return;
        off();
        resolve(event.item.turnId);
      });
    });
    const { turnId } = await f.client.request("session.send", { sessionId, input: text(prompt) });
    expect(turnId).toEqual(expect.any(String));
    if (harness === "codex") f.rpc.echo(turnId!, f.rpc.calls("turn/start").at(-1));
    expect(await echoed).toBe(turnId);
  };
  const finish = async () => {
    const finished = new Promise<void>(resolve => {
      const off = f.client.on("session.turnFinished", event => {
        if (event.sessionId !== sessionId) return;
        off();
        resolve();
      });
    });
    if (harness === "claude") f.sdk.last().emit(result());
    else f.finishCodex();
    await finished;
  };

  await send("Could you put together a team?");
  if (harness === "codex") {
    expect(f.rpc.calls("turn/start")[0].additionalContext).toEqual({ terret_solo: { kind: "application", value: TEAM_SUGGESTION_RULE + "\n\n" + memoryRules } });
  }
  expect((await propose()).isError).toBe(false);
  expect((await propose()).isError).toBe(true);
  const first = suggestions()[0]!;
  expect(first).toMatchObject({ ...proposal, state: "offered" });
  await finish();
  await expect(f.client.request("team.fromSession", {
    sessionId, displayName: "Ada", agents: [theo], suggestion: { id: first.id, goal: first.goal },
  })).rejects.toThrow("no longer open");
  await f.client.request("team.dismissSuggestion", { sessionId, id: first.id });
  await expect(f.client.request("team.acceptSuggestion", { sessionId, id: first.id })).rejects.toThrow("no longer open");
  expect(suggestions()).toMatchObject([{ id: first.id, state: "dismissed" }]);

  await send("Please put together a team for the appendix.");
  expect((await propose()).isError).toBe(false);
  const second = suggestions().at(-1)!;
  expect(second).toMatchObject({ ...proposal, state: "offered" });
  await finish();
  await f.client.request("team.acceptSuggestion", { sessionId, id: second.id });
  const { view: accepted } = await f.client.request("session.subscribe", { sessionId });
  expect(accepted.items).toContainEqual(expect.objectContaining({ id: second.id, state: "open" }));
  const listed = () => f.client.request("team.list", {});
  expect(await listed()).toEqual([]);
  const goal = "Draft both chapters and have a reviewer check their terminology.";
  const team = await f.client.request("team.fromSession", {
    sessionId, displayName: "Ada", agents: [mira], suggestion: { id: second.id, goal },
  });
  expect(team).toMatchObject({ goal: { text: goal }, members: [{ sessionId }, { displayName: mira.displayName, model: mira.model }] });
  expect(suggestions()).toMatchObject([{ state: "dismissed" }, { state: "created" }]);
  expect((await listed()).map(t => t.id)).toEqual([team.id]);
  expect((await propose().catch(() => ({ isError: true }))).isError).toBe(true);
});

it.each(["claude", "codex"] as const)("rejects a %s team request queued before Dismiss", async harness => {
  const f = await fixture();
  const { id: sessionId } = await f.client.request("session.create", { projectId: f.project.id, harness, draft: {} });
  const tools = await (harness === "claude" ? f.claudeTools() : f.codexTools());
  const propose = () => tools.callTool({ name: PROPOSE_TEAM, arguments: proposal });
  const view = () => sessionOpsTranscript.subscribe(f.server.sessions, "test", sessionId).view;
  const send = (prompt: string) => f.client.request("session.send", { sessionId, input: text(prompt) });
  const first = await send("Please propose a team.");
  const echo = (turnId: string) => { if (harness === "codex") f.rpc.echo(turnId, f.rpc.calls("turn/start").at(-1)); };
  echo(first.turnId!);
  await vi.waitFor(() => expect(view().items.at(-1)).toMatchObject({ kind: "user_message", turnId: first.turnId }));
  expect((await propose()).isError).toBe(false);
  const card = view().items.find(i => i.kind === "team_suggestion")!;

  const queued = text("Please suggest a team for the appendix.");
  expect(await send(queued[0]!.text)).toEqual({ turnId: null });
  expect(await f.client.request("session.queue.list", { sessionId })).toMatchObject([{ input: queued }]);
  await f.client.request("team.dismissSuggestion", { sessionId, id: card.id });
  const finish = () => {
    if (harness === "codex") f.finishCodex();
    else f.sdk.last().emit(assistant(crypto.randomUUID(), text("Okay.")), result());
  };
  finish();
  await vi.waitFor(() => {
    expect(view().activeTurnId).toEqual(expect.any(String));
    expect(view().activeTurnId).not.toBe(first.turnId);
  });
  echo(view().activeTurnId!);
  await vi.waitFor(() => expect(view().items.at(-1)).toMatchObject({ kind: "user_message", input: queued }));
  expect(await propose()).toMatchObject({ isError: true, content: [expect.objectContaining({ text: expect.stringContaining("dismissed") })] });

  if (harness === "claude") {
    finish();
    await vi.waitFor(() => expect(view().activeTurnId).toBeNull());
    expect(await f.client.request("session.rewind", { sessionId, turnId: first.turnId!, choices: { conversation: true, files: false } }))
      .toMatchObject({ conversation: true });
    expect(view().items.some(item => item.kind === "team_suggestion" && item.state === "offered")).toBe(false);
  }
});

it("keeps Dismiss when the same native conversation is imported again", async () => {
  const f = await fixture();
  const offer = "Would you like me to suggest a team?";
  const { id, nativeId } = await f.client.request("session.create", {
    projectId: f.project.id, harness: "claude", draft: {}, input: text("Please propose a team."),
  });
  const propose = async () => (await f.claudeTools()).callTool({ name: PROPOSE_TEAM, arguments: proposal });
  expect((await propose()).isError).toBe(false);
  f.sdk.last().emit(assistant("offer", text(offer)), result());
  const view = (sessionId: string) => sessionOpsTranscript.subscribe(f.server.sessions, "test", sessionId).view;
  await vi.waitFor(() => expect(view(id).activeTurnId).toBeNull());
  const card = view(id).items.find(i => i.kind === "team_suggestion")!;
  await f.client.request("team.dismissSuggestion", { sessionId: id, id: card.id });

  f.sdk.sessions.push({ sessionId: nativeId!, cwd: f.project.path, summary: "Handbook", lastModified: Date.now() });
  await f.client.request("session.delete", { sessionId: id });
  await f.client.request("nativeSessions.bringBack", { harness: "claude", nativeId: nativeId! });
  const imported = await f.client.request("nativeSessions.open", { cwd: f.project.path, harness: "claude", nativeId: nativeId! });
  expect(imported.id).not.toBe(id);
  expect(view(imported.id).items.at(-1)).toMatchObject({ kind: "assistant_message", text: offer });
  await f.client.request("session.send", { sessionId: imported.id, input: text("Please continue.") });
  expect(f.sdk.last().inputs[0]!.message.content).toEqual([
    expect.objectContaining({ text: expect.stringContaining(TEAM_SUGGESTION_DISMISSED) }), ...text("Please continue."),
  ]);
});

it("restores a dismissed card and its guard when a solo conversation resumes after restart", async () => {
  const f = await fixture();
  const { id } = await f.client.request("session.create", {
    projectId: f.project.id, harness: "claude", draft: { mode: "ask" }, input: text("Please propose a team."),
  });
  const tools = await f.claudeTools();
  expect((await tools.callTool({ name: PROPOSE_TEAM, arguments: proposal })).isError).toBe(false);
  const q = f.sdk.last();
  q.emit(assistant("shown", text("Here is the suggestion."), { user_message_uuid: q.inputs[0]!.uuid }), result());
  const view = () => sessionOpsTranscript.subscribe(f.server.sessions, "test", id).view;
  await vi.waitFor(() => expect(view().activeTurnId).toBeNull());
  const card = view().items.find(i => i.kind === "team_suggestion")!;
  await f.client.request("team.dismissSuggestion", { sessionId: id, id: card.id });
  f.client.close();
  await f.server.stop();

  const next = new TerretServer({ dataDir: f.dataDir, harnesses: [f.claude, f.codex] });
  try {
    await next.start();
    expect(sessionOpsTranscript.subscribe(next.sessions, "test", id).view.items).toContainEqual(expect.objectContaining({ id: card.id, state: "dismissed" }));
    await sessionOpsInput.send(next.sessions, id, text("Please continue."));
    const resumed = f.sdk.last();
    expect(resumed.inputs[0]!.message.content).toEqual([
      expect.objectContaining({ text: expect.stringContaining(TEAM_SUGGESTION_DISMISSED) }), ...text("Please continue."),
    ]);

  } finally {
    await next.stop();
  }
});

it("sends team suggestion instructions as Codex application context only in a project chat", async () => {
  const f = await fixture();
  await f.client.request("session.create", { projectId: f.project.id, harness: "codex", draft: {}, input: text("Plan the work.") });
  expect(f.rpc.calls("turn/start").at(-1).additionalContext.terret_solo.value).toContain(TEAM_SUGGESTION_RULE);
  const previous = await f.codexTools();
  expect((await previous.listTools()).tools.map(t => t.name)).toContain(PROPOSE_TEAM);
  await f.client.request("session.create", { harness: "codex", draft: {}, input: text("Plan the work.") });
  const folderless = await f.codexTools();
  expect((await folderless.listTools()).tools.map(t => t.name)).toEqual(["terret_guide", "search_chats", "read_chat", "report_fixes"]);
  expect(f.rpc.calls("turn/start").at(-1).additionalContext?.terret_solo?.value ?? "").not.toContain(TEAM_SUGGESTION_RULE);
});
