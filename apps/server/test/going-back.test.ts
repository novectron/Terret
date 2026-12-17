import * as rewind from "../src/session-rewind.ts";
import * as checkpoints from "../src/session-checkpoints.ts";
import * as sessionOpsCreation from "../src/session-create.ts";
import * as sessionOpsTranscript from "../src/session-transcript.ts";
import * as sessionOpsInput from "../src/session-input.ts";
import * as sessionOpsHistoryActions from "../src/session-history-actions.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../../packages/git/src/git.ts";
import { expect, it, vi } from "vitest";
import { assistant, result } from "../../../packages/harness-claude/test/fake-query.ts";
import { type FakeCodex, thread, threadStartResponse, turn } from "../../../packages/harness-codex/test/fake-codex.ts";
import { draft, setup, text } from "./fabric-fixture.ts";

const filesOnly = { conversation: false, files: true }, chatOnly = { conversation: true, files: false };

function nativeFork(rpc: FakeCodex, cwd: string, sourceId: string, ids: string[]) {
  const threads = new Map<string, string[]>([[sourceId, ids]]);
  const metadata = (id: string) => ({ ...thread(id, cwd), historyMode: "paginated" });
  rpc.on("thread/read", ({ threadId, includeTurns }) => {
    expect(includeTurns).toBe(false);
    return { thread: metadata(threadId) };
  });
  rpc.on("thread/fork", ({ threadId, beforeTurnId, lastTurnId, excludeTurns }) => {
    const source = threads.get(threadId)!;
    const end = beforeTurnId ? source.indexOf(beforeTurnId) : source.indexOf(lastTurnId) + 1;
    const ids = source.slice(0, end);
    threads.set("child", ids);
    return { ...threadStartResponse("child", cwd), thread: { ...metadata("child"),
      turns: excludeTurns ? [] : ids.map(id => turn(id, "completed")) } };
  });
  rpc.on("thread/turns/list", ({ threadId, cursor }) => {
    const ids = threads.get(threadId)!;
    const offset = Number(cursor ?? 0);
    return { data: ids.slice(offset, offset + 1).map(id => turn(id, "completed", { itemsView: "notLoaded" })),
      nextCursor: offset + 1 < ids.length ? String(offset + 1) : null };
  });
  rpc.on("thread/items/list", () => ({ data: [], nextCursor: null }));
  rpc.on("thread/unsubscribe", () => ({})).on("thread/revert", () => ({}));
  return threads;
}

async function gitSession(harness: "claude" | "codex", initial: Record<string, string>) {
  const { project, sessions, rpc, sdk, repos } = setup();
  const cwd = project.path;
  function write(files: Record<string, string>) {
    for (const [name, value] of Object.entries(files)) writeFileSync(join(cwd, name), value + "\n");
  }
  await git(cwd, ["init", "-qb", "main"]);
  write(initial);
  await git(cwd, ["add", "--", ...Object.keys(initial)]);
  await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "initial"]);
  const parent = await sessionOpsCreation.create(sessions, project.id, harness, draft);
  const view = (id = parent.id) => sessionOpsTranscript.subscribe(sessions, "test", id).view;
  async function send(value: string, files: Record<string, string>) {
    const id = (await sessionOpsInput.send(sessions, parent.id, text(value))).turnId!;
    const threadId = parent.nativeId;
    if (harness === "codex") {
      rpc.notify("turn/started", { threadId, turn: turn(id) });
      rpc.echo(id, rpc.calls("turn/start").at(-1));
    }
    write(files);
    if (harness === "claude") sdk.last().emit(assistant("reply", [{ type: "text", text: value }]), result());
    else {
      rpc.notify("item/completed", { threadId, turnId: id, item: { type: "agentMessage", id: id + "-reply", text: value } });
      rpc.notify("turn/completed", { threadId, turn: turn(id, "completed") });
    }
    await vi.waitFor(() => expect(view().turnChanges[id]).toHaveLength(Object.keys(files).length), { timeout: 5000 });
    return id;
  }
  return { cwd, sessions, rpc, sdk, repos, parent, view, send, write };
}

it.each(["claude", "codex"] as const)("keeps the selected %s turns, their native ids and independent Git restore points", async harness => {
  const { cwd, sessions, rpc, sdk, repos, parent, view, send } = await gitSession(harness, { "note.txt": "original" });
  const path = join(cwd, "note.txt");
  const first = await send("first", { "note.txt": "first" }), second = await send("second", { "note.txt": "second" });
  const parentItems = view(parent.id).items;
  const native = harness === "codex" ? nativeFork(rpc, cwd, parent.nativeId!, [first, second]) : undefined;
  if (harness === "codex") {
    expect(await rewind.rewind(sessions, parent.id, second, filesOnly)).toMatchObject({ conversation: false, files: {
      source: "checkpoint", canRewind: true, filesChanged: ["note.txt"],
    } });
    expect(readFileSync(path, "utf8").trim()).toBe("first");
    expect(view(parent.id).items).toEqual(parentItems);
    expect(rpc.calls("thread/revert")).toHaveLength(0);
  }
  const child = await sessionOpsHistoryActions.fork(sessions, parent.id, { turnId: second, position: "before" });
  expect(child.title).toBe("Edit of first");
  expect(sessions.listSessions()).toContainEqual(expect.objectContaining({ id: parent.id, title: "first" }));
  expect(view(parent.id).items).toEqual(parentItems);
  const items = view(child.id).items;
  const childTurn = items[0]!.turnId!;
  expect(items.map(i => i.kind)).toEqual(["user_message", "assistant_message"]);
  expect(items.every(i => i.turnId === childTurn)).toBe(true);
  if (harness === "claude") {
    expect(childTurn).not.toBe(first);
    expect(childTurn).toBe((await sdk.getSessionMessages(child.nativeId!))[0]!.uuid);
    expect(items[0]?.id).toBe(childTurn);
    vi.spyOn(sdk.last(), "rewindFiles").mockRejectedValue(new Error("No file checkpoint found for this message."));
  } else {
    expect(childTurn).toBe(first);
    expect(native?.get(child.nativeId!)).toEqual([first]);
    expect(rpc.calls("thread/fork")).toMatchObject([{ beforeTurnId: second, excludeTurns: true }]);
  }
  expect(Object.keys(view(child.id).turnChanges)).toEqual([childTurn]);
  expect(repos.checkpoints.turnFilesInFolder(cwd, 0).some(row => row.sessionId === child.id)).toBe(false);
  writeFileSync(path, "current edit\n");
  expect(await rewind.rewind(sessions, parent.id, first, chatOnly)).toMatchObject({ conversation: true });
  expect(readFileSync(path, "utf8").trim()).toBe("current edit");
  expect(view(parent.id).items).toEqual([]);
  expect(repos.checkpoints.checkpointTurns(parent.id)).toEqual([]);
  expect(await checkpoints.checkpointPaths(sessions, child.id, childTurn)).toEqual(["note.txt"]);
  expect(await rewind.rewind(sessions, child.id, childTurn, filesOnly)).toMatchObject({ conversation: false, files: {
    source: "checkpoint", canRewind: true, filesChanged: ["note.txt"],
  } });
  expect(readFileSync(path, "utf8").trim()).toBe("original");
  expect(view(child.id).items).toEqual(items);
  expect(await rewind.rewind(sessions, child.id, childTurn, chatOnly)).toMatchObject({ conversation: true });
  expect(view(child.id).items).toEqual([]);
});

it.each(["codex", "claude"] as const)("rewinds files across later %s turns while the picker restores just one turn", async harness => {
  const { cwd, sessions, sdk, parent, view, send, write } = await gitSession(harness, { "a.txt": "original a", "b.txt": "original b" });
  const { id } = parent;
  const read = (name: string) => readFileSync(join(cwd, name), "utf8").trimEnd();
  await send("first", { "a.txt": "first a" });
  const second = await send("second", { "b.txt": "second b" });
  await send("third", { "a.txt": "third a", "c.txt": "third c" });
  const items = view().items;
  write({ "unrelated.txt": "later work" });

  const paths = await checkpoints.checkpointPaths(sessions, id, second);
  expect(paths).toEqual(["b.txt"]);
  await checkpoints.restoreFromCheckpoint(sessions, { sessionId: id, turnId: second, paths });
  expect([read("a.txt"), read("b.txt"), read("c.txt")]).toEqual(["third a", "original b", "third c"]);
  write({ "b.txt": "second b" });

  const native = harness === "claude" && vi.spyOn(sdk.last(), "rewindFiles").mockResolvedValueOnce({
    canRewind: false, error: "No file checkpoint found for this message.",
  });
  expect(await rewind.rewind(sessions, id, second, filesOnly)).toMatchObject({ conversation: false, files: {
    source: "checkpoint", canRewind: true, filesChanged: ["a.txt", "b.txt", "c.txt"],
  } });
  if (native) expect(native).toHaveBeenCalledWith(second, { dryRun: true });
  expect([read("a.txt"), read("b.txt")]).toEqual(["first a", "original b"]);
  expect(existsSync(join(cwd, "c.txt"))).toBe(false);
  expect(read("unrelated.txt")).toBe("later work");
  expect(view().items).toEqual(items);
});

it("refuses the whole file rewind when a later checkpoint is missing or belongs to another checkout", async () => {
  const { cwd, sessions, repos, parent, send } = await gitSession("codex", { "note.txt": "original" });
  const { id } = parent;
  const first = await send("first", { "note.txt": "first" });
  const after = repos.checkpoints.getCheckpoint(id, first)!.after!;
  // An interrupted turn can have a checkpoint without a transcript item.
  repos.checkpoints.setCheckpointBefore(id, "interrupted", after);
  const last = await send("last", { "note.txt": "last" });
  async function refuses(error: RegExp) {
    expect((await rewind.rewind(sessions, id, first, filesOnly)).files).toMatchObject({
      canRewind: false, filesChanged: [], error: expect.stringMatching(error),
    });
    expect(readFileSync(join(cwd, "note.txt"), "utf8").trimEnd()).toBe("last");
  }
  await refuses(/final checkpoint/i);
  repos.checkpoints.setCheckpointAfter(id, "interrupted", after, []);
  repos.checkpoints.setCheckpointBefore(id, "interrupted", after, 1, false, null, cwd, "terret/task-older");
  await refuses(/checkout/i);
  repos.checkpoints.setCheckpointBefore(id, "interrupted", after, 1, false, null, join(cwd, "other"));
  await refuses(/checkout/i);
  repos.checkpoints.setCheckpointBefore(id, "interrupted", after);
  repos.checkpoints.deleteCheckpoints(id, [last]);
  await refuses(/checkpoint/i);
});

it("reports Claude's real file result, a refusal and a thrown error over the session API", async () => {
  const { project, sessions, sdk, finish } = setup();
  const { id } = await sessionOpsCreation.create(sessions, project.id, "claude", draft);
  const turn = (await sessionOpsInput.send(sessions, id, text("prompt"))).turnId!;
  finish(turn);
  const view = () => sessionOpsTranscript.subscribe(sessions, "test", id).view;
  await vi.waitFor(() => expect(view().activeTurnId).toBeNull());
  const items = view().items;
  const restore = vi.spyOn(sdk.last(), "rewindFiles");
  restore.mockResolvedValueOnce({ canRewind: true, filesChanged: ["a", "link"] }).mockResolvedValueOnce({ canRewind: true, skippedLinks: 1 });
  expect(await rewind.rewind(sessions, id, turn, filesOnly)).toMatchObject({
    conversation: false, files: { source: "native", canRewind: true, filesChanged: ["a", "link"], skippedLinks: 1 },
  });
  restore.mockResolvedValueOnce({ canRewind: false, error: "File checkpointing is disabled" });
  expect((await rewind.rewind(sessions, id, turn, filesOnly)).files).toMatchObject({ canRewind: false, error: "File checkpointing is disabled" });
  restore.mockRejectedValueOnce(new Error("No file checkpoint found for this message."));
  expect((await rewind.rewind(sessions, id, turn, filesOnly)).files).toMatchObject({ source: "native", canRewind: false, error: "No file checkpoint found for this message." });
  expect(view().items).toEqual(items);
  restore.mockResolvedValueOnce({ canRewind: true, filesChanged: ["a"] }).mockRejectedValueOnce(new Error("Backup could not be read"));
  expect(await rewind.rewind(sessions, id, turn, { conversation: true, files: true })).toMatchObject({
    conversation: true, files: { source: "native", canRewind: false, error: "Backup could not be read" },
  });
  expect(view().items).toEqual([]);
});

it("keeps Claude file restores across compaction and limits conversation changes to later turns", async () => {
  const { project, sessions, sdk } = setup();
  const { id } = await sessionOpsCreation.create(sessions, project.id, "claude", draft);
  const query = sdk.last();
  const view = () => sessionOpsTranscript.subscribe(sessions, "test", id).view;
  async function send(value: string) {
    const { turnId } = await sessionOpsInput.send(sessions, id, text(value));
    query.emit(assistant("reply", [{ type: "text", text: value }]), result());
    await vi.waitFor(() => expect(view().activeTurnId).toBeNull());
    return turnId!;
  }
  const first = await send("first");
  const message = "The CLI keeps only a summary of the conversation before its last compaction.";
  await sessionOpsInput.compact(sessions, id);
  query.emit({ type: "system", subtype: "status", status: "compacting" });
  await vi.waitFor(() => expect(view().items.at(-1)).toMatchObject({ kind: "compaction", status: "in_progress" }));
  for (const position of ["before", "after"] as const) {
    await expect(sessionOpsHistoryActions.fork(sessions, id, { turnId: first, position })).rejects.toThrow(message);
  }
  await expect(rewind.rewind(sessions, id, first, chatOnly)).rejects.toThrow(message);
  query.emit({ type: "system", subtype: "compact_boundary", uuid: "boundary", compact_metadata: { trigger: "manual" } }, result());
  await vi.waitFor(() => expect(view().activeTurnId).toBeNull());
  const later = await send("later");
  const items = view().items;
  const restore = vi.spyOn(query, "rewindFiles");
  for (const position of ["before", "after"] as const) {
    await expect(sessionOpsHistoryActions.fork(sessions, id, { turnId: first, position })).rejects.toThrow(message);
  }
  await expect(rewind.rewind(sessions, id, first, chatOnly)).rejects.toThrow(message);
  await expect(rewind.rewind(sessions, id, first, { conversation: true, files: true })).rejects.toThrow(message);
  expect(restore).not.toHaveBeenCalled();
  expect(await rewind.rewind(sessions, id, first, filesOnly)).toMatchObject({ conversation: false, files: { source: "native", canRewind: true } });
  expect(view().items).toEqual(items);
  expect((await sessionOpsHistoryActions.fork(sessions, id, { turnId: later, position: "after" })).title).toBe("Fork of first");
  expect((await sessionOpsHistoryActions.fork(sessions, id, { turnId: later, position: "before" })).title).toBe("Edit of first");
  expect((await sessionOpsHistoryActions.fork(sessions, id)).title).toBe("Fork of first");
  expect(await rewind.rewind(sessions, id, later, chatOnly)).toMatchObject({ conversation: true });
});

it("keeps Codex fork and rewind points before a completed compaction", async () => {
  const { project, sessions, rpc } = setup();
  const parent = await sessionOpsCreation.create(sessions, project.id, "codex", draft);
  const { turnId } = await sessionOpsInput.send(sessions, parent.id, text("first"));
  const threadId = parent.nativeId, first = turnId!;
  rpc.echo(first, rpc.calls("turn/start")[0]);
  rpc.notify("item/completed", { threadId, turnId: first, item: { type: "agentMessage", id: "reply", text: "Done" } });
  rpc.notify("turn/completed", { threadId, turn: turn(first, "completed") });
  rpc.notify("item/completed", { threadId, turnId: "compact", item: { type: "contextCompaction", id: "boundary" } });
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(sessions, "test", parent.id).view.items.at(-1)).toMatchObject({ kind: "compaction", status: "completed" }));
  const native = nativeFork(rpc, project.path, threadId!, [first, "compact"]);
  const forked = await sessionOpsHistoryActions.fork(sessions, parent.id, { turnId: first, position: "after" });
  expect(forked.title).toBe("Fork of first");
  expect(native.get(forked.nativeId!)).toEqual([first]);
  expect(rpc.calls("thread/fork")).toMatchObject([{ lastTurnId: first, excludeTurns: true }]);
  expect((await sessionOpsHistoryActions.fork(sessions, parent.id, { turnId: first, position: "before" })).title).toBe("New session");
  expect(await rewind.rewind(sessions, parent.id, first, chatOnly)).toMatchObject({ conversation: true });
});

it.each([true, false])("keeps member forks at the head and file restores in the checkpoint picker (integrations=%s)", async enabled => {
  const { sessions, member, sdk } = setup(undefined, undefined, () => enabled);
  const id = await member();
  await expect(sessionOpsHistoryActions.fork(sessions, id, { turnId: "turn", position: "after" })).rejects.toThrow(/full conversation/);
  await expect(rewind.rewind(sessions, id, "turn", filesOnly)).rejects.toThrow(/shared files/);
  expect(sdk.last().calls.some(c => c.method === "rewindFiles")).toBe(false);
});

it("keeps new input queued while a file rewind is in flight and resumes delivery afterward", async () => {
  const { project, sessions, sdk, finish } = setup();
  const { id } = await sessionOpsCreation.create(sessions, project.id, "claude", draft);
  const turn = (await sessionOpsInput.send(sessions, id, text("first"))).turnId!;
  finish(turn);
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(sessions, "test", id).view.activeTurnId).toBeNull());
  const q = sdk.last();
  let release!: () => void;
  const preview = new Promise<void>(resolve => { release = resolve; });
  const call = vi.spyOn(q, "rewindFiles").mockImplementationOnce(async () => {
    await preview;
    return { canRewind: true, filesChanged: ["a"] };
  });
  const rewinding = rewind.rewind(sessions, id, turn, filesOnly);
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith(turn, { dryRun: true }));
  await expect(rewind.rewind(sessions, id, turn, chatOnly)).rejects.toThrow(/already changing/);
  expect(await sessionOpsInput.send(sessions, id, text("next"))).toEqual({ turnId: null });
  expect(q.inputs).toHaveLength(1);
  release();
  expect(await rewinding).toMatchObject({ files: { canRewind: true, filesChanged: ["a"] } });
  await vi.waitFor(() => expect(q.inputs).toHaveLength(2));
});
