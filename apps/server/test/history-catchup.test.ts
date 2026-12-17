import { openSnapshot } from "../src/session-routes.ts";
import { rename } from "../src/session-removal.ts";
import * as sessionOpsTranscript from "../src/session-transcript.ts";
import * as sessionOpsCreation from "../src/session-create.ts";
import * as sessionOpsInput from "../src/session-input.ts";
import * as sessionOpsConfig from "../src/session-config.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { SessionSnapshot, type Item } from "@terret/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { assistant, result, streamText } from "../../../packages/harness-claude/test/fake-query.ts";
import { thread, threadStartResponse, turn, userMessage } from "../../../packages/harness-codex/test/fake-codex.ts";
import { draft, folder, setup, text } from "./fabric-fixture.ts";
import { forkHistory } from "../src/session-history.ts";
import { newHistoryItems } from "../src/history-catchup.ts";
import { silentLogger } from "../src/log.ts";

it("adds distinct native items even when their text matches", () => {
  const reply = (id: string, turnId = "copied-turn"): Item =>
    ({ id, turnId, kind: "assistant_message", text: "same", status: "completed", startedAt: null, completedAt: null });
  const later = reply("later"), next = reply("next", "new-turn");
  expect(newHistoryItems([reply("local-only"), reply("known")], [reply("known"), later, later, next]))
    .toEqual([later, next]);
});

it("imports native completions and keeps them when the client resubscribes", async () => {
  const host = setup();
  const { rpc, sessions, project } = host;
  const native = { ...thread("folded-native", project.path), createdAt: 1, updatedAt: 2 };
  rpc.on("thread/list", () => ({ data: [native], nextCursor: null }));
  rpc.on("thread/read", () => ({ thread: native }));
  rpc.on("thread/turns/list", () => ({ data: [
    turn("stopped", "interrupted", { durationMs: 5000, items: [{ type: "reasoning", id: "think", summary: ["Considered"], content: [] }] }),
    turn("failed", "failed", { durationMs: 9000, error: { message: "Read failed" }, items: [
      { type: "agentMessage", id: "reply", text: "Here is the result so far.", phase: "final_answer" },
      { type: "reasoning", id: "more", summary: ["Checking after steer"], content: [] },
    ] }),
  ], nextCursor: null }));
  const { id } = await sessions.browser.open("codex", native.id, project.path);
  const { view, history } = SessionSnapshot.parse(sessionOpsTranscript.subscribe(sessions, "first", id));
  expect(history.turns.find(t => t.turnId === "failed")?.forkAfter).toBe(true);
  expect(forkHistory(view, { turnId: "failed", position: "after" }).items).toEqual(view.items);
  expect(view.turnCompletions).toEqual({
    stopped: { outcome: "interrupted", durationMs: 5000 }, failed: { outcome: "failed", durationMs: 9000 },
  });
  expect(view.items).toContainEqual(expect.objectContaining({ id: "reply", finalAnswer: true }));
  expect(view.items.at(-1)).toMatchObject({ id: "turn-error-failed", message: "Read failed" });
  sessionOpsTranscript.unsubscribe(sessions, "first", id);
  expect(SessionSnapshot.parse(sessionOpsTranscript.subscribe(sessions, "reconnected", id)).view).toEqual(view);
});

it.each(["claude", "codex"] as const)("appends just the native suffix before a %s resume, across pages and restarts", async harness => {
  const cwd = folder(), db = join(cwd, "history.sqlite");
  const first = setup(cwd, db);
  const { id, nativeId } = await sessionOpsCreation.create(first.sessions, first.project.id, harness, draft);
  sessionOpsTranscript.subscribe(first.sessions, "test", id);
  const { turnId } = await sessionOpsInput.send(first.sessions, id, text("first"));
  if (harness === "claude") {
    await sessionOpsInput.steer(first.sessions, id, text("also"));
    first.sdk.last().emit(assistant("live-message", [{ type: "text", text: "same reply" }]), result());
  } else {
    first.rpc.echo(turnId!, first.rpc.calls("turn/start")[0]);
    first.rpc.notify("item/completed", { threadId: nativeId, turnId, item: { type: "agentMessage", id: "first-a", text: "same reply" } });
    first.rpc.notify("turn/completed", { threadId: nativeId, turn: turn(turnId!, "completed") });
  }
  await vi.waitFor(() => expect(first.events).toContainEqual(expect.objectContaining({ type: "turn.completed", turnId })));
  const saved = sessionOpsTranscript.subscribe(first.sessions, "test", id).view.items;
  const claudeHistory = await first.sdk.getSessionMessages(nativeId!);
  const codexStart = first.rpc.calls("turn/start")[0];
  await first.close();

  const host = setup(cwd, db);
  // The CLI finished another item in the last turn, then handled more prompts in the terminal.
  const prompts = Array.from({ length: 103 }, (_, i) => "cli-" + i);
  if (harness === "claude") {
    host.sdk.transcripts.set(nativeId!, [...claudeHistory,
      { type: "assistant", uuid: "extra", parent_tool_use_id: null, message: { content: text("same reply") } },
      ...prompts.flatMap(p => [
        { type: "user" as const, uuid: p, parent_tool_use_id: null, message: { content: p } },
        { type: "assistant" as const, uuid: p + "-a", parent_tool_use_id: null, message: { content: text("same reply") } },
      ]),
    ]);
  } else {
    const reply = (id: string) => ({ type: "agentMessage", id, text: "same reply" });
    const turns = [turn(turnId!, "completed", { durationMs: 14500, items: [userMessage(codexStart), reply("first-a"), reply("extra")] }),
      ...prompts.map(p => turn(p, "completed", { items: [{ type: "userMessage", id: p, content: text(p) }, reply(p + "-a")] }))];
    host.rpc.on("thread/read", ({ threadId }) => ({ thread: thread(threadId) }));
    host.rpc.on("thread/turns/list", ({ cursor, limit }) => ({
      data: turns.slice(Number(cursor), Number(cursor) + limit), nextCursor: cursor ? null : String(limit),
    }));
    host.rpc.on("mcpServerStatus/list", () => ({ data: [], nextCursor: null }));
  }
  const resume = vi.spyOn(host[harness], "resumeSession");
  await sessionOpsConfig.mcpStatus(host.sessions, id);
  function readAll(reader: typeof host) {
    const snap = sessionOpsTranscript.subscribe(reader.sessions, "test", id);
    let { start } = snap, items = snap.view.items;
    expect(start).toBeGreaterThan(0);
    while (start) {
      sessionOpsTranscript.loadPage(reader.sessions, "test", { sessionId: id, snapshotSeq: snap.seq, target: { kind: "older", before: start } });
      const page = reader.pages.pop()!;
      expect(page.start + page.items.length).toBe(start);
      start = page.start;
      items = [...page.items, ...items];
    }
    return { items, turnCompletions: snap.view.turnCompletions };
  }
  const { items, turnCompletions } = readAll(host);
  if (harness === "codex") expect(turnCompletions?.[turnId!]).toEqual({ outcome: "completed", durationMs: 14500 });
  const suffix = harness === "claude" ? ":0" : "";
  expect(items.slice(0, saved.length)).toEqual(saved);
  expect(items.slice(saved.length).map(i => [i.id, i.turnId])).toEqual([
    ["extra" + suffix, turnId], ...prompts.flatMap(p => [[p, p], [p + "-a" + suffix, p]]),
  ]);
  expect(host.repos.items.listItems(id)).toEqual(items);
  expect(resume.mock.calls[0]![1].mayStartFresh).toBeFalsy();

  // A crashed live harness reconnects internally and reads again without replaying the imported turns.
  const read = vi.spyOn(host[harness].history, "read");
  if (harness === "claude") host.sdk.last().end();
  else host.rpc.crash();
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(host.sessions, "test", id).view.status).toBe("error"));
  await sessionOpsConfig.mcpStatus(host.sessions, id);
  expect(read).toHaveBeenCalledOnce();
  expect(readAll(host).items).toEqual(items);
  await host.close();
  const third = setup(cwd, db);
  expect(readAll(third).items).toEqual(items);
});

it.each(["claude", "codex"] as const)("resumes %s after a failed read and recovers the gap before the new Terret turn on reopen", async harness => {
  const cwd = folder(), db = join(cwd, "failed-read.sqlite");
  const first = setup(cwd, db);
  const { id, nativeId } = await sessionOpsCreation.create(first.sessions, first.project.id, harness, draft);
  await first.close();

  const host = setup(cwd, db);
  const warn = vi.spyOn(silentLogger, "warn");
  try {
    const read = vi.spyOn(host[harness].history, "read").mockRejectedValueOnce(new Error("Could not read the last page"));
    const resume = vi.spyOn(host[harness], "resumeSession");
    sessionOpsTranscript.subscribe(host.sessions, "test", id);
    const { turnId } = await sessionOpsInput.send(host.sessions, id, text("continue"));
    expect(read).toHaveBeenCalledOnce();
    expect(resume).toHaveBeenCalledWith({ harness, nativeId, cwd }, expect.objectContaining({ mayStartFresh: true }));
    expect(host.repos.sessions.getSession(id)?.nativeId).toBe(nativeId);
    expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ sessionId: id, nativeId, err: expect.stringContaining("last page") }));
    const notice = { kind: "notice", level: "info", turnId: null, text: expect.stringContaining("Messages added in the terminal may be missing") };
    expect(host.repos.items.listItems(id)).toContainEqual(expect.objectContaining(notice));
    expect(host.events).toContainEqual(expect.objectContaining({ type: "item.completed", item: expect.objectContaining(notice) }));
    if (harness === "claude") {
      host.sdk.last().emit(assistant("resumed", [{ type: "text", text: "Terret reply" }]), result());
    } else {
      host.rpc.echo(turnId!, host.rpc.calls("turn/start")[0]);
      host.rpc.notify("item/completed", { threadId: nativeId, turnId, item: { type: "agentMessage", id: "resumed", text: "Terret reply" } });
      host.rpc.notify("turn/completed", { threadId: nativeId, turn: turn(turnId!, "completed") });
    }
    await vi.waitFor(() => expect(host.events).toContainEqual(expect.objectContaining({ type: "turn.completed", turnId })));
    const local = sessionOpsTranscript.subscribe(host.sessions, "test", id).view.items.filter(item => item.kind !== "notice");
    const missed: Item = { id: "missed", turnId: "terminal", kind: "assistant_message", status: "completed",
      text: "Reply added in the terminal", startedAt: null, completedAt: null };
    const later = { ...missed, id: "later", turnId: "later" };
    read.mockResolvedValue({ items: [missed, ...local, later] });
    expect((await openSnapshot(host.sessions, "another-window", id)).view.items).toEqual([missed, ...local, later]);
    expect(host.repos.items.listItems(id)).toEqual([missed, ...local, later]);
    await openSnapshot(host.sessions, "another-window", id);
    expect(read).toHaveBeenCalledTimes(2);
  } finally { warn.mockRestore(); }
});

it.each(["before the send", "during the send", "after the user echo"])("keeps one Claude turn through a missing resume %s", async timing => {
  const cwd = folder(), db = join(cwd, "history.sqlite");
  vi.stubEnv("CLAUDE_CONFIG_DIR", cwd);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  mkdirSync(join(cwd, "projects"));
  const first = setup(cwd, db);
  const { id, nativeId } = await sessionOpsCreation.create(first.sessions, first.project.id, "claude", draft);
  await first.close();

  const host = setup(cwd, db);
  const snapshot = () => sessionOpsTranscript.subscribe(host.sessions, "test", id);
  snapshot();
  await sessionOpsConfig.mcpStatus(host.sessions, id);
  const old = host.sdk.last();
  expect(old.options.resume).toBe(nativeId);
  const input = text("Reply exactly ONE");
  const send = () => sessionOpsInput.send(host.sessions, id, input);
  const sending = timing === "before the send" ? undefined : send();
  if (timing === "after the user echo") {
    const receipt = await sending!;
    expect(old.inputs[0]?.uuid).toBe(receipt.turnId);
    old.emit({ ...old.inputs[0], isReplay: true });
    await new Promise(resolve => setImmediate(resolve));
    expect(snapshot().view.items).toMatchObject([{ kind: "user_message", turnId: receipt.turnId, input }]);
  }

  const failure = old.missingResume();
  await sending;
  // Output already buffered by the dying CLI can follow its startup result.
  old.emit(...streamText("stale", 0, ["Reply exactly ONE"]), result({ num_turns: 0, result: "" }));
  old.end(failure);
  await vi.waitFor(() => expect(host.sdk.queries).toHaveLength(2));
  expect(old.inputs).toHaveLength(timing === "after the user echo" ? 1 : 0);
  const fresh = host.sdk.last();
  expect(fresh.options.sessionId).toBe(nativeId);
  expect(fresh.options.resume).toBeUndefined();
  const { turnId } = await (sending ?? send());
  await vi.waitFor(() => expect(fresh.inputs).toHaveLength(1));
  expect(fresh.inputs[0]).toMatchObject({ uuid: turnId, message: { content: input } });
  const prompt = { kind: "user_message", id: turnId, turnId, input };
  const reply = { kind: "assistant_message", turnId, text: "ONE" };
  expect(snapshot()).toMatchObject({ summary: { status: "working", nativeId },
    view: { status: "working", activeTurnId: turnId, items: [prompt] } });

  fresh.emit({ ...fresh.inputs[0], isReplay: true }, assistant("fresh", text("ONE"), { user_message_uuid: turnId }));
  await vi.waitFor(() => expect(snapshot().view).toMatchObject({ status: "working", activeTurnId: turnId, items: [prompt, reply] }));
  fresh.emit(result({ user_message_uuid: turnId }));
  await vi.waitFor(() => expect(snapshot()).toMatchObject({ summary: { status: "idle" },
    view: { status: "idle", activeTurnId: null, items: [prompt, reply] } }));
  expect(host.events.filter(e => e.type === "session.status").map(e => e.status)).toEqual(["idle", "working", "idle"]);
  expect(host.events.filter(e => e.type === "turn.started" || e.type === "turn.completed")).toMatchObject([
    { type: "turn.started", turnId }, { type: "turn.completed", turnId, outcome: "completed" },
  ]);
  expect(host.events.filter(e => e.type === "item.completed" && e.item.kind === "user_message")).toHaveLength(1);
  expect(host.repos.items.listItems(id)).toEqual(snapshot().view.items);
});

it("persists Codex's replacement id and resumes it after the next restart", async () => {
  const cwd = folder(), db = join(cwd, "history.sqlite");
  const first = setup(cwd, db);
  const { id, nativeId } = await sessionOpsCreation.create(first.sessions, first.project.id, "codex", draft);
  await first.close();
  const second = setup(cwd, db);
  second.rpc.on("thread/resume", () => { throw Object.assign(new Error("no rollout found for thread id " + nativeId), { code: -32600 }); });
  second.rpc.on("thread/start", () => threadStartResponse("replacement", cwd));
  await sessionOpsInput.send(second.sessions, id, text("hello"));
  expect(second.rpc.calls("thread/read")).toEqual([{ threadId: nativeId, includeTurns: false }]);
  expect(second.rpc.calls("turn/start")[0].threadId).toBe("replacement");
  expect(second.repos.sessions.getSession(id)?.nativeId).toBe("replacement");
  await second.close();
  const third = setup(cwd, db);
  await sessionOpsInput.send(third.sessions, id, text("again"));
  expect(third.rpc.calls("thread/resume")[0].threadId).toBe("replacement");
  expect(third.rpc.calls("thread/start")).toEqual([]);
});

it("does not apply an automatic Codex title after the user renames the chat during sampling", async () => {
  const { sessions, project, rpc } = setup();
  const { id, nativeId } = await sessionOpsCreation.create(sessions, project.id, "codex", draft);
  const live = sessions.entry(id).live!;
  const suggest = vi.spyOn(live, "suggestTitle");
  const applyTitle = vi.spyOn(live, "setSuggestedTitle");
  type Sample = { sourceTurnId: string; responseId: string; text: string; inputTokens: null; cachedInputTokens: null; outputTokens: null };
  let finishSample!: (value: Sample) => void;
  const pending = new Promise<Sample>(resolve => { finishSample = resolve; });
  rpc.on("thread/sample", () => pending);
  const { turnId } = await sessionOpsInput.send(sessions, id, text("Find a title"));
  rpc.echo(turnId!, rpc.calls("turn/start")[0]);
  rpc.notify("item/completed", { threadId: nativeId, turnId, item: { type: "agentMessage", id: "reply", text: "A reply" } });
  rpc.notify("turn/completed", { threadId: nativeId, turn: turn(turnId!, "completed") });
  await vi.waitFor(() => expect(rpc.calls("thread/sample")).toHaveLength(1));
  await rename(sessions, id, "User title");
  finishSample({ sourceTurnId: turnId!, responseId: "sample", text: "Automatic title", inputTokens: null, cachedInputTokens: null, outputTokens: null });
  await suggest.mock.results[0]!.value;
  expect(applyTitle).not.toHaveBeenCalled();
  expect(rpc.calls("thread/name/set").map(call => call.name)).toEqual(["User title"]);
  expect(sessions.entry(id).summary.title).toBe("User title");
});
