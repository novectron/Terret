import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addWorktree, git } from "@terret/git";
import type { NativeSessionRef } from "@terret/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { CLIENT_INFO } from "../src/connection.ts";
import { CodexHarness } from "../src/harness.ts";
import { FakeCodex, thread, turn } from "./fake-codex.ts";

const cwd = "C:/work";
function setup() {
  const fake = new FakeCodex();
  const harness = new CodexHarness({ log() {} }, { connector: fake.connector });
  onTestFinished(() => harness.dispose());
  return { fake, harness };
}

function page<T>(rows: T[], { cursor, limit = 100 }: { cursor?: string | null; limit?: number }) {
  const start = cursor ? Number(cursor.slice("after-".length)) : 0;
  return { data: rows.slice(start, start + limit), nextCursor: start + limit < rows.length ? `after-${start + limit}` : null };
}

async function collect(pages: AsyncIterable<NativeSessionRef[]>) {
  const all: NativeSessionRef[] = [];
  for await (const rows of pages) all.push(...rows);
  return all;
}

it("searches native threads across pages and archive partitions", async () => {
  const { fake, harness } = setup();
  fake.on("thread/search", p => ({ data: [{ thread: thread(p.archived ? "archived" : p.cursor ?? "first") }],
    nextCursor: !p.archived && !p.cursor ? "next" : null }));
  expect(await harness.history.search("later reply", true)).toEqual(["first", "next", "archived"]);
  expect(fake.calls("thread/search").map(p => [p.searchTerm, p.cursor, p.archived])).toEqual([
    ["later reply", null, false], ["later reply", "next", false], ["later reply", null, true],
  ]);
});

it("only treats the pinned thread/read error as gone, including on an unloaded thread", async () => {
  const { fake, harness } = setup();
  const check = () => harness.history.lookup("saved", new AbortController().signal);
  for (const [code, message, state] of [
    [-32600, "thread not loaded: saved", "gone"], [-32600, "permission denied", "unknown"],
    [-32000, "thread not loaded: saved", "unknown"], [-32600, "no rollout found for thread id saved", "unknown"],
  ] as const) {
    fake.on("thread/read", () => { throw Object.assign(new Error(message), { code }); });
    expect((await check()).state).toBe(state);
  }
  fake.on("thread/read", () => ({ thread: { ...thread("saved"), path: "C:/fake/archived_sessions/saved.jsonl", name: "Chosen" } }));
  expect(await check()).toMatchObject({ state: "present", ref: { customTitle: "Chosen", archived: true } });
  expect(fake.calls("thread/read")).toEqual(Array(5).fill({ threadId: "saved", includeTurns: false }));
  fake.on("thread/read", () => new Promise(() => {}));
  const controller = new AbortController();
  const pending = harness.history.lookup("saved", controller.signal);
  await vi.waitFor(() => expect(fake.calls("thread/read")).toHaveLength(6));
  controller.abort();
  expect(await pending).toEqual({ state: "unknown" });
});

it("excludes exec and sub-agent sources even when Codex omits a parent id", async () => {
  const { fake, harness } = setup();
  const sources = [{ source: "exec" }, { source: { subAgent: "review" } }, { threadSource: "sub_agent_thread_spawn" },
    { threadSource: "codex_exec" }, { source: "cli" }];
  fake.on("thread/list", () => ({ data: sources.map((source, i) => ({ ...thread(String(i)), ...source })), nextCursor: null }));
  expect((await collect(harness.history.list())).map(r => r.nativeId)).toEqual(["4"]);
});

it("renames, archives and restores a saved thread by id", async () => {
  const { fake, harness } = setup();
  const handle = { harness: "codex", nativeId: "saved", cwd };
  for (const method of ["thread/name/set", "thread/archive", "thread/unarchive"]) fake.on(method, () => ({}));
  await harness.history.rename(handle, "Chosen");
  await harness.history.archive(handle, true);
  await harness.history.archive(handle, false);
  expect(fake.calls("thread/name/set")).toEqual([{ threadId: "saved", name: "Chosen" }]);
  expect(fake.calls("thread/archive")).toEqual([{ threadId: "saved" }]);
  expect(fake.calls("thread/unarchive")).toEqual([{ threadId: "saved" }]);
});

it("deletes the selected Codex thread by id and surfaces an app-server refusal", async () => {
  const { fake, harness } = setup();
  const handle = { harness: "codex", nativeId: "saved", cwd };
  fake.on("thread/delete", () => { throw new Error("Thread is busy"); });
  await expect(harness.history.delete(handle)).rejects.toThrow("Thread is busy");
  fake.on("thread/delete", () => ({}));
  await harness.history.delete(handle);
  expect(fake.calls("thread/delete")).toEqual([{ threadId: "saved" }, { threadId: "saved" }]);
  expect(fake.calls("thread/loaded/list")).toEqual([]);
});

it("accepts an unsaved Codex deletion only when both delete and read confirm the same id is missing", async () => {
  const { fake, harness } = setup();
  const remove = () => harness.history.delete({ harness: "codex", nativeId: "missing", cwd });
  const fail = (message: string, code = -32600) => { throw Object.assign(new Error(message), { code }); };
  for (const [code, message] of [[-32000, "thread not found: missing"], [-32600, "thread not found: other"]] as const) {
    fake.on("thread/delete", () => fail(message, code));
    await expect(remove()).rejects.toThrow(message);
  }
  expect(fake.calls("thread/read")).toEqual([]);
  fake.on("thread/delete", () => fail("thread not found: missing"));
  await remove(); // FakeCodex returns the pinned thread/read miss for an unsaved thread.
  expect(fake.calls("thread/read")).toEqual([{ threadId: "missing", includeTurns: false }]);
  fake.on("thread/read", () => ({ thread: { ...thread("missing"), path: "C:/fake/sessions/missing.jsonl" } }));
  await expect(remove()).rejects.toThrow("thread not found: missing");
  fake.on("thread/read", () => fail("thread not loaded: other"));
  await expect(remove()).rejects.toThrow("thread not found: missing");
});

it("pages past 300 threads in one folder or across all folders using Codex's cursors", async () => {
  const { fake, harness } = setup();
  const rows = Array.from({ length: 312 }, (_, i) => ({
    ...thread(`id-${i}`, i === 310 ? "C:/second" : cwd), updatedAt: 900 - i, createdAt: 1,
    archived: i === 311, preview: "first line\nsecond line", name: i === 309 ? "Chosen" : null,
    gitInfo: { branch: "main" }, originator: i === 309 ? CLIENT_INFO.name : null,
    ephemeral: i === 0, parentThreadId: i === 1 ? "parent" : null,
  }));
  fake.on("thread/list", p => page(rows.filter(t => (!p.cwd || t.cwd === p.cwd) && t.archived === p.archived), p));
  const scoped = await collect(harness.history.list({ cwd }));
  expect(scoped.map(t => t.nativeId)).toEqual(rows.slice(2, 310).map(t => t.id));
  expect(fake.calls("thread/list").map(p => p.cursor)).toEqual([null, "after-100", "after-200", "after-300"]);
  expect(fake.calls("thread/list").every(p => p.cwd === cwd && p.limit === 100)).toBe(true);
  expect(scoped[0]).toMatchObject({ title: "first line", customTitle: null });
  expect(scoped.at(-1)).toMatchObject({ title: "Chosen", customTitle: "Chosen", firstPrompt: "first line\nsecond line",
    cwd, branch: "main", createdAt: 1000, updatedAt: 591000, archived: false, createdByTerret: true });
  expect((await collect(harness.history.list())).map(t => t.nativeId)).toEqual(rows.slice(2, 311).map(t => t.id));
  expect(fake.calls("thread/list").slice(4).every(p => !("cwd" in p))).toBe(true);
  expect(await collect(harness.history.list({ archived: true }))).toEqual([expect.objectContaining({ nativeId: "id-311", archived: true })]);
});

it("includes linked Git worktrees in both archive partitions", async () => {
  const { fake, harness } = setup();
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "codex-history-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo"), linked = join(root, "linked checkout");
  await git(root, ["init", "-q", "-b", "main", repo]);
  await git(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "init"]);
  await addWorktree(repo, linked, "feature");
  const rows = [repo, linked, root].map((dir, i) => ({ ...thread(String(i), dir), createdAt: 1, updatedAt: 3 - i }));
  fake.on("thread/list", p => page(rows.filter(t => p.cwd.includes(t.cwd)), p));
  expect((await collect(harness.history.list({ cwd: repo, archived: "all" }))).map(s => [s.cwd, s.archived]))
    .toEqual([[repo, false], [linked, false], [repo, true], [linked, true]]);
  expect(fake.calls("thread/list").map(p => [p.cwd, p.archived])).toEqual([[[repo, linked], false], [[repo, linked], true]]);
});

it.each(["paged", "legacy thread"])("imports long turn and item histories in order (%s)", async behavior => {
  const { fake, harness } = setup();
  const turns = Array.from({ length: 124 }, (_, i) => {
    const id = `t${i}`;
    const prompt = { type: "userMessage", id: `${id}-u`, content: [{ type: "text", text: `Prompt ${i}`, text_elements: [] }] };
    const replies = Array.from({ length: i === 57 ? 204 : 1 }, (_, j) => ({ type: "agentMessage", id: `${id}-${j}`, text: `Reply ${i}.${j}` }));
    const items = [prompt, ...replies];
    return { ...turn(id, i === 57 ? "failed" : i === 58 ? "interrupted" : "completed"), items,
      durationMs: i === 57 ? 12000 : i === 58 ? 7000 : null, error: i === 57 ? { message: "Interrupted tool" } : null };
  });
  const entries = turns.flatMap(t => t.items.map(item => ({ turnId: t.id, item, startedAtMs: 10, completedAtMs: 20 })));
  if (behavior === "paged") {
    fake.on("thread/turns/list", p => {
      const rows = p.itemsView === "full" ? [...turns] : turns.map(t => ({ ...t, items: [], itemsView: "notLoaded" }));
      return page(p.sortDirection === "asc" ? rows : rows.reverse(), p);
    });
    fake.on("thread/items/list", p => {
      // A writer appends a turn after the turn list was captured.
      const appended = { ...entries[0]!, turnId: "new-turn" };
      const captured = [...entries, appended].filter(entry => !p.turnId || entry.turnId === p.turnId);
      return page(p.sortDirection === "asc" ? captured : captured.reverse(), p);
    });
  }
  fake.on("thread/read", ({ threadId, includeTurns }) => {
    const historyMode = behavior === "legacy thread" ? "legacy" : "paginated";
    if (includeTurns && historyMode === "paginated") throw new Error("Full-history hydration is deprecated");
    return { thread: { ...thread(threadId), historyMode, turns: includeTurns ? turns : [] } };
  });
  const { items, turnCompletions } = await harness.history.read({ nativeId: "native", cwd });
  expect(turnCompletions).toMatchObject({
    t57: { outcome: "failed", durationMs: 12000 }, t58: { outcome: "interrupted", durationMs: 7000 },
  });
  expect(items.map(i => [i.turnId, i.id])).toEqual(turns.flatMap(t => [
    ...t.items.map(i => [t.id, i.id]), ...(t.error ? [[t.id, `turn-error-${t.id}`]] : []),
  ]));
  expect(items[0]).toMatchObject({ kind: "user_message", input: [{ type: "text", text: "Prompt 0" }] });
  expect(items.find(i => i.kind === "error")).toMatchObject({ message: "Interrupted tool", turnId: "t57" });
  expect(items.at(-1)).toMatchObject({ kind: "assistant_message", text: "Reply 123.0" });
  if (behavior === "paged") {
    expect(fake.calls("thread/turns/list").map(p => p.cursor)).toEqual([null, "after-100"]);
    expect(fake.calls("thread/items/list").filter(p => p.turnId === "t57").map(p => p.cursor)).toEqual([null, "after-100", "after-200"]);
    expect(items[0]).toMatchObject({ startedAt: 10, completedAt: 20 });
    expect(fake.calls("thread/read")).toEqual([{ threadId: "native", includeTurns: false }]);
  } else {
    expect(fake.calls("thread/read")).toEqual([{ threadId: "native", includeTurns: false }, { threadId: "native", includeTurns: true }]);
    expect(fake.calls("thread/turns/list")).toEqual([]);
  }
});

it("surfaces a failed import page on a paginated thread without falling back to full hydration", async () => {
  const { fake, harness } = setup();
  fake.on("thread/turns/list", () => ({ data: [turn("t", "completed", { itemsView: "notLoaded" })], nextCursor: null }));
  fake.on("thread/items/list", ({ cursor }) => {
    if (cursor) throw new Error("Cannot read the next page");
    return { data: [{ turnId: "t", item: { type: "agentMessage", id: "a", text: "First page" } }], nextCursor: "next" };
  });
  fake.on("thread/read", () => ({ thread: { ...thread("native"), historyMode: "paginated" } }));
  await expect(harness.history.read({ nativeId: "native", cwd })).rejects.toThrow("Cannot read the next page");
  expect(fake.calls("thread/items/list").map(p => p.cursor)).toEqual([null, "next"]);
  expect(fake.calls("thread/read").filter(p => p.includeTurns)).toEqual([]);
});

it("uses full inline turns from an app-server that already supplied the item detail", async () => {
  const { fake, harness } = setup();
  fake.on("thread/read", ({ threadId }) => ({ thread: thread(threadId) }));
  fake.on("thread/turns/list", () => ({ data: [turn("t", "completed", { items: [{ type: "agentMessage", id: "a", text: "Inline" }] })], nextCursor: null }));
  expect((await harness.history.read({ nativeId: "native", cwd })).items).toMatchObject([{ id: "a", turnId: "t", text: "Inline" }]);
  expect(fake.calls("thread/items/list")).toEqual([]);
  expect(fake.calls("thread/read")).toEqual([{ threadId: "native", includeTurns: false }]);
});

it("imports Codex document mentions as reopenable attachments and keeps inline file references", async () => {
  const { fake, harness } = setup();
  fake.on("thread/read", ({ threadId }) => ({ thread: thread(threadId) }));
  fake.on("thread/turns/list", () => ({ data: [turn("t", "completed", { items: [
    { type: "userMessage", id: "u", content: [
      { type: "text", text: "Review @source.ts with the attachments" },
      { type: "mention", name: "source.ts", path: "src/source.ts" },
      { type: "mention", name: "brief.pdf", path: "docs/brief.pdf" },
      { type: "mention", name: "notes.txt", path: "docs/notes.txt" },
    ] },
  ] })], nextCursor: null }));
  const { items } = await harness.history.read({ nativeId: "native", cwd });
  expect(items).toMatchObject([{ kind: "user_message", input: [
    { type: "text", mentions: { "source.ts": "src/source.ts" } },
    { type: "document", name: "brief.pdf", path: "docs/brief.pdf", mediaType: "application/pdf" },
    { type: "document", name: "notes.txt", path: "docs/notes.txt", mediaType: "text/plain" },
  ] }]);
});

it("imports asynchronous questions alongside their message", async () => {
  const { fake, harness } = setup();
  fake.on("thread/read", ({ threadId }) => ({ thread: thread(threadId) }));
  fake.on("thread/turns/list", () => ({ data: [turn("t", "completed", { items: [
    { type: "agentMessage", id: "a", text: "Choose", delivery: "async", questions: [{ title: "Where?", options: null }] },
  ] })], nextCursor: null }));
  expect((await harness.history.read({ nativeId: "native", cwd })).items).toMatchObject([
    { id: "a", text: "Choose" }, { kind: "question", turnId: "t", delivery: "open", questions: [{ question: "Where?", options: [] }] },
  ]);
});

it("recognizes a stored dispatch id while catching up a team prompt", async () => {
  const { fake, harness } = setup();
  fake.on("thread/read", ({ threadId }) => ({ thread: thread(threadId) }));
  const prompt = { type: "userMessage", id: "native-item", clientId: "dispatch", content: [{ type: "text", text: "task" }] };
  fake.on("thread/turns/list", () => ({ data: [turn("t", "completed", { items: [prompt] })], nextCursor: null }));
  const ref = { nativeId: "native", cwd };
  expect((await harness.history.read(ref)).items[0]?.id).toBe("native-item");
  expect((await harness.history.read({ ...ref, resumeFrom: [
    { id: "dispatch", turnId: "t", kind: "user_message", status: "completed", input: [{ type: "text", text: "task" }], startedAt: 1, completedAt: 1 },
  ] })).items[0]?.id).toBe("dispatch");
});

it("keeps the utility process alive while an import overlaps a shorter list request", async () => {
  const { fake, harness } = setup();
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  let start!: () => void, finish!: () => void;
  const reading = new Promise<void>(r => { start = r; });
  const release = new Promise<void>(r => { finish = r; });
  fake.on("thread/read", ({ threadId }) => ({ thread: thread(threadId) }));
  fake.on("thread/turns/list", async () => { start(); await release; return { data: [], nextCursor: null }; });
  fake.on("thread/list", () => ({ data: [], nextCursor: null }));
  const history = harness.history.read({ nativeId: "slow", cwd });
  await reading;
  await collect(harness.history.list());
  await vi.advanceTimersByTimeAsync(60_001);
  finish();
  expect((await history).items).toEqual([]);
  expect((await history).confirmedEmpty).toBe(true);
  expect(fake.connections).toBe(1);
});
