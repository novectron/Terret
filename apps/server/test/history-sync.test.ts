import { folderKey, insideFolder, normalizedFolder } from "@terret/platform";
import { disposeSessions } from "../src/session-lifecycle.ts";
import * as sessionOpsProjects from "../src/projects.ts";
import * as sessionOpsTranscript from "../src/session-transcript.ts";
import * as sessionOpsRemoval from "../src/session-removal.ts";
import * as sessionOpsInput from "../src/session-input.ts";
import * as sessionOpsCreation from "../src/session-create.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTick } from "node:timers/promises";
import { type NativeSessionLookup } from "@terret/harness-api";
import { NativeSessionRef } from "@terret/protocol";
import { Repos, Store } from "@terret/store";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { opendir } from "node:fs/promises";
import { silentLogger } from "../src/log.ts";
import { SessionCore } from "../src/session-core.ts";
import { FakeHarness } from "./fake-harness.ts";
import { draft, folder, setup as nativeHarnesses } from "./fabric-fixture.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, opendir: vi.fn(fs.opendir) };
});

const cwd = "C:\\History\\Work";
const dataDir = "C:\\History\\Terret";
const settings = { model: null, effort: null, mode: "ask", planMode: false } as const;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
const ref = (nativeId: string, patch: Partial<NativeSessionRef> = {}) =>
  NativeSessionRef.parse({ nativeId, cwd, title: "CLI summary", firstPrompt: "First prompt", createdAt: 100, updatedAt: 200, ...patch });

function seed(repos: Repos, id: string, title: string, opts: { chosen?: boolean; archived?: boolean; empty?: boolean } = {}) {
  repos.sessions.insertSession({ id, projectId: "p", harness: "fake", nativeId: id, cwd, createdAt: 1, updatedAt: 2,
    title, titleChosen: opts.chosen, archived: !!opts.archived, settings, usage: null,
    worktree: null });
  repos.items.upsertItem(id, "prompt", "turn", { kind: "user_message", id: "prompt", turnId: "turn", status: "completed", input: [{ type: "text", text: "First\n  prompt" }] });
  repos.items.upsertItem(id, "reply", "turn", { kind: "assistant_message", id: "reply", turnId: "turn", status: "completed", text: opts.empty ? "" : "Saved reply" });
}

function setup(prepare?: (repos: Repos, store: Store) => void, storage = dataDir) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(10_000);
  const directory = { read: async () => null, close: async () => {} } as Awaited<ReturnType<typeof opendir>>;
  const readable = vi.mocked(opendir).mockReset().mockResolvedValue(directory);
  const store = Store.open(":memory:"), repos = new Repos(store);
  repos.projects.insertProject({ id: "p", path: cwd, name: "Work", createdAt: 1 });
  prepare?.(repos, store);
  const h = new FakeHarness(), notify = vi.fn();
  const sessions = new SessionCore({
    repos, harnesses: [h], log: silentLogger, notifyAll: notify, notifyClient() {}, onActivity() {},
    worktreesDir: join(storage, "worktrees"), chatsDir: join(storage, "chats"), teamsDir: join(storage, "teams"),
    checkpointRetentionDays: () => 30, toolServers: { forSession: () => [] },
  });
  const unlisted: NativeSessionRef[] = [];
  const find = (id: string) => [...h.native, ...unlisted].find(n => n.nativeId === id);
  h.history.lookup.mockImplementation(async id => {
    const saved = find(id);
    return saved ? { state: "present", ref: { ...saved } } : { state: "gone" };
  });
  h.history.rename.mockImplementation(async ({ nativeId }, title) => { find(nativeId)!.customTitle = title; });
  h.history.archive.mockImplementation(async ({ nativeId }, archived) => { find(nativeId)!.archived = archived; });
  onTestFinished(async () => { await disposeSessions(sessions); store.close(); });
  const pass = () => sessions.history.run();
  const enable = () => { sessions.history.setEnabled(true); return pass(); };
  const list = (removed = false) => removed ? repos.native.list(undefined, true) : sessions.nativeHistory.syncedConversations();
  return { h, store, repos, sessions, pass, enable, list, notify, readable, directory, unlisted };
}

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it("keeps rename, archive and restore local when the CLI has no history writer", async () => {
  const f = setup(repos => seed(repos, "saved", "Original"));
  Object.assign(f.h, { history: undefined });
  await sessionOpsRemoval.rename(f.sessions, "saved", "Local");
  for (const archived of [true, false]) {
    expect(await sessionOpsRemoval.archive(f.sessions, "saved", archived)).toEqual({ keptFolder: null });
    expect(f.repos.sessions.getSession("saved")).toMatchObject({ title: "Local", archived });
    expect(f.repos.native.state("saved")).toMatchObject({ titlePending: false, archivePending: false });
  }
});

it("lists lightweight entries by normalized folder, excludes private paths, and imports messages only on open", async () => {
  const f = setup(), read = vi.spyOn(f.h.history, "read");
  f.h.native.push(ref("one", { cwd: "//?/c:/History/Work/" }), ref("two", { archived: true, cwd: "C:/History/Other" }),
    ref("task", { cwd: dataDir + "\\tasks\\one" }), ref("chat", { cwd: dataDir + "\\chats\\two" }),
    ref("temp", { cwd: join(tmpdir(), "transient") }), ref("terret", { createdByTerret: true }));
  await f.pass();
  expect(await f.list()).toEqual([]);
  await f.enable();
  expect(f.sessions.listSessions(true)).toHaveLength(0);
  expect(read).not.toHaveBeenCalled();
  expect((await f.list()).map(r => r.nativeId).sort()).toEqual(["one", "two"]);
  expect(await (await f.list()).filter(row => row.projectId === "p")).toMatchObject([{ cwd, nativeId: "one", projectId: "p", sessionId: null }]);
  expect(sessionOpsProjects.listProjects(f.sessions)).toContainEqual(expect.objectContaining({ path: "C:\\History\\Other", pinned: false, discovered: true }));
  await expect(f.sessions.nativeHistory.openSynced("fake", "two")).rejects.toThrow("Trust and add");
  f.repos.projects.keepProject((await f.list()).find(row => row.nativeId === "two")!.projectId!);
  const opened = await f.sessions.nativeHistory.openSynced("fake", "two");
  expect(opened.archived).toBe(true);
  expect(sessionOpsTranscript.subscribe(f.sessions, "client", opened.id).view.items).toHaveLength(2);
  expect((await f.sessions.nativeHistory.openSynced("fake", "two")).id).toBe(opened.id);
  expect(read).toHaveBeenCalledTimes(1);
  f.sessions.history.setEnabled(false);
  expect(await f.list()).toEqual([]);
  expect(f.sessions.listSessions(true)).toHaveLength(1);
});

it("pushes first-sync choices before pulling later native choices and retries a failed Terret edit", async () => {
  const f = setup(repos => {
    seed(repos, "chosen", "Mine", { chosen: true, archived: true });
    seed(repos, "named", "Older name");
    seed(repos, "prompt", "First prompt");
    seed(repos, "default", "New session");
    seed(repos, "modern", "Fork of First prompt");
  });
  f.h.native = ["chosen", "named", "prompt", "default", "modern"].map(id =>
    ref(id, { customTitle: id === "chosen" || id === "named" ? "CLI name" : null, archived: false }));
  await f.enable();
  expect(f.h.history.rename.mock.calls.map(([handle, name]) => [handle.nativeId, name])).toEqual([["chosen", "Mine"]]);
  expect(f.h.history.archive.mock.calls.map(([handle, archived]) => [handle.nativeId, archived])).toEqual([["chosen", true]]);
  expect(f.repos.sessions.getSession("named")).toMatchObject({ title: "CLI name", titleChosen: true });
  for (const id of ["default", "prompt", "modern"]) expect(f.repos.sessions.getSession(id)?.titleChosen).toBe(false);
  Object.assign(f.h.native[0]!, { customTitle: "Renamed in CLI", archived: false });
  f.h.native.find(n => n.nativeId === "prompt")!.title = "Different automatic summary";
  await f.pass();
  expect(f.repos.sessions.getSession("chosen")).toMatchObject({ title: "Renamed in CLI", archived: false });
  expect(f.repos.sessions.getSession("prompt")?.title).toBe("First prompt");
  f.h.history.rename.mockRejectedValueOnce(new Error("Locked"));
  await expect(sessionOpsRemoval.rename(f.sessions, "chosen", "Renamed locally")).rejects.toThrow("Locked");
  await f.pass();
  expect(f.h.native[0]!.customTitle).toBe("Renamed locally");
  await sessionOpsRemoval.archive(f.sessions, "chosen", true);
  expect(f.h.native[0]!.archived).toBe(true);
});

it("checks unlisted Terret sessions at startup and on open, excluding team members and sessions without a stored reply", async () => {
  const f = setup(repos => {
    seed(repos, "saved", "My name", { chosen: true });
    seed(repos, "empty", "New session", { empty: true });
    seed(repos, "member", "Team name");
    repos.teams.insertTeam({ id: "team", projectId: "p", name: "Team", createdAt: 0 });
    repos.teams.insertTeamMember({ teamId: "team", sessionId: "member", displayName: "Scout", joinedAt: 1, held: true });
  });
  f.unlisted.push(ref("saved", { archived: true }));
  f.h.native.push(ref("member", { customTitle: "External name", archived: true }));
  await f.enable();
  expect(f.unlisted[0]).toMatchObject({ customTitle: "My name", archived: false });
  await f.pass();
  expect(f.h.history.lookup.mock.calls.map(([id]) => id)).toEqual(["saved"]);
  await f.sessions.history.onOpen("empty");
  await f.sessions.history.onOpen("member");
  f.unlisted.length = 0;
  await f.sessions.history.onOpen("saved");
  expect(f.h.history.lookup.mock.calls.map(([id]) => id)).toEqual(["saved", "saved"]);
  expect(f.repos.sessions.getSession("saved")?.nativeGone).toBe(true);
  expect(f.repos.sessions.getSession("empty")?.nativeGone).toBe(false);
  expect(f.repos.sessions.getSession("member")).toMatchObject({ nativeGone: false, title: "Team name", archived: false });
  expect(await f.list()).toEqual([]);
});

it("rechecks an unlisted conversation when a local history action blocks startup reconciliation", async () => {
  const f = setup(repos => seed(repos, "saved", "Old title"));
  f.unlisted.push(ref("saved", { customTitle: "New native title" }));
  const entry = f.sessions.entry("saved");
  entry.historyAction = "fork";
  await f.enable();
  expect(entry.summary.title).toBe("Old title");
  delete entry.historyAction;
  await f.pass();
  expect(entry.summary.title).toBe("New native title");
  expect(f.h.history.lookup).toHaveBeenCalledTimes(2);
});

it("shares the inventory across startup checks and gives the next pass a fresh one", async () => {
  const f = setup(repos => {
    seed(repos, "one", "First prompt");
    seed(repos, "two", "First prompt");
    repos.sessions.updateSession("two", { cwd: "C:\\History\\Other" });
  });
  const indexing = deferred<void>(), release = deferred<void>();
  const index = vi.fn(async () => () => false).mockImplementationOnce(async () => {
    indexing.resolve();
    await release.promise;
    return () => false;
  });
  Object.assign(f.h.history, { index });
  f.h.history.lookup.mockResolvedValue({ state: "unknown" });
  const startup = f.enable();
  await indexing.promise;
  await vi.advanceTimersByTimeAsync(5_001);
  release.resolve();
  await startup;
  expect(index).toHaveBeenCalledOnce();
  const inventory = await index.mock.results[0]!.value;
  for (const id of ["one", "two"]) expect(f.h.history.lookup).toHaveBeenCalledWith(id, expect.any(AbortSignal), inventory);
  f.h.history.lookup.mockImplementation(async id => ({ state: "present", ref: ref(id, { archived: false }) }));
  await f.pass();
  expect(index).toHaveBeenCalledTimes(2);
  await f.pass();
  expect(index).toHaveBeenCalledTimes(2);
  f.h.native = [ref("briefly-listed")];
  await f.pass();
  f.h.native = [];
  f.h.history.lookup.mockResolvedValue({ state: "gone" });
  await f.pass();
  expect(index).toHaveBeenCalledTimes(3);
  expect(f.h.history.lookup).toHaveBeenLastCalledWith("briefly-listed", expect.any(AbortSignal), await index.mock.results[2]!.value);
});

it("skips confirmed-gone sessions on restart and revives them when the CLI lists them again", async () => {
  const f = setup(repos => {
    seed(repos, "cli", "First prompt");
    seed(repos, "terret", "First prompt");
  });
  await f.enable();
  expect(f.repos.sessions.listSessions().every(s => s.nativeGone)).toBe(true);
  f.h.history.lookup.mockClear();
  f.sessions.history.setEnabled(false);
  await f.enable();
  expect(f.h.history.lookup).not.toHaveBeenCalled();
  f.h.native = [ref("cli"), ref("terret", { createdByTerret: true })];
  await f.pass();
  expect(f.repos.sessions.listSessions().every(s => !s.nativeGone)).toBe(true);
  expect(f.sessions.listSessions().map(s => s.id).sort()).toEqual(["cli", "terret"]);
});

it("does not roll back a rename or archive that landed while an old CLI page was in flight", async () => {
  const f = setup(repos => seed(repos, "saved", "First prompt"));
  f.h.native = [ref("saved", { customTitle: "Old native name" })];
  await f.enable();
  const reading = deferred<void>(), release = deferred<void>();
  vi.spyOn(f.h.history, "list").mockImplementation(async function* ({ archived } = {}) {
    if (archived) return;
    const snapshot = { ...f.h.native[0]! };
    reading.resolve();
    await release.promise;
    yield [snapshot];
  });
  const pass = f.pass();
  await reading.promise;
  await sessionOpsRemoval.rename(f.sessions, "saved", "Newer local name");
  await sessionOpsRemoval.archive(f.sessions, "saved", true);
  release.resolve();
  await pass;
  expect(f.repos.sessions.getSession("saved")).toMatchObject({ title: "Newer local name", titleChosen: true, archived: true });
  expect(await f.list()).toMatchObject([{ title: "Newer local name", archived: true }]);
});

it("keeps first-sync choices when a concurrent open has already pushed them to an unlisted session", async () => {
  const f = setup(repos => seed(repos, "saved", "My name", { chosen: true, archived: true }));
  f.unlisted.push(ref("saved", { customTitle: "Earlier CLI name" }));
  const started = deferred<void>(), stale = deferred<NativeSessionLookup>();
  f.h.history.lookup.mockImplementationOnce(() => { started.resolve(); return stale.promise; });
  const initial = f.enable();
  await started.promise;
  const old = { ...f.unlisted[0]! };
  await f.sessions.history.onOpen("saved");
  expect(f.unlisted[0]).toMatchObject({ customTitle: "My name", archived: true });
  stale.resolve({ state: "present", ref: old });
  await initial;
  expect(f.repos.sessions.getSession("saved")).toMatchObject({ title: "My name", archived: true });
});

it("delivers a rename made before the first reply without probing the empty Terret session", async () => {
  const f = setup(repos => seed(repos, "empty", "New session", { empty: true }));
  f.unlisted.push(ref("empty"));
  await f.enable();
  await sessionOpsRemoval.rename(f.sessions, "empty", "Keep this name");
  await f.pass();
  expect(f.h.history.rename).not.toHaveBeenCalled();
  f.repos.items.upsertItem("empty", "reply", "turn", { kind: "assistant_message", text: "Now saved" });
  await f.pass();
  expect(f.h.history.lookup).not.toHaveBeenCalled();
  expect(f.unlisted[0]?.customTitle).toEqual("Keep this name");
});

it("retains a confirmed-gone transcript, refuses sends, and drops only the unopened catalog entry", async () => {
  const f = setup();
  f.h.native = [ref("opened"), ref("unopened")];
  await f.enable();
  const { id } = await f.sessions.nativeHistory.openSynced("fake", "opened");
  f.h.native = [];
  await f.pass();
  expect(f.h.history.lookup.mock.calls.map(([key]) => key).sort()).toEqual(["opened", "unopened"]);
  expect(await f.list()).toEqual([]);
  expect(sessionOpsTranscript.subscribe(f.sessions, "client", id)).toMatchObject({ summary: { nativeGone: true }, view: { items: [{ kind: "user_message" }, { text: "native reply" }] } });
  const input = [{ type: "text" as const, text: "Another turn" }];
  await expect(sessionOpsInput.send(f.sessions, id, input)).rejects.toThrow("No longer in Fake");
  await expect(sessionOpsInput.steer(f.sessions, id, input)).rejects.toThrow("No longer in Fake");
  expect(f.h.resumed).toEqual([]);
  await sessionOpsRemoval.deleteSession(f.sessions, id);
  expect(f.repos.sessions.getSession(id)).toBeUndefined();
  expect(await f.list(true)).toEqual([]);
});

it("keeps an inconclusive empty import retryable and discards it only after a confirmed miss", async () => {
  const f = setup();
  f.h.native = [ref("empty")];
  await f.enable();
  vi.spyOn(f.h.history, "read").mockResolvedValue({ items: [] });
  f.h.history.lookup.mockResolvedValueOnce({ state: "unknown" });
  await expect(f.sessions.nativeHistory.openSynced("fake", "empty")).rejects.toThrow("could not confirm");
  expect(await f.list()).toHaveLength(1);
  f.h.history.lookup.mockResolvedValueOnce({ state: "present" });
  await expect(f.sessions.nativeHistory.openSynced("fake", "empty")).rejects.toThrow("could not confirm");
  expect(f.sessions.listSessions(true)).toEqual([]);
  f.h.native = [];
  await expect(f.sessions.nativeHistory.openSynced("fake", "empty")).rejects.toThrow("no longer available");
  expect(await f.list()).toEqual([]);
  expect(f.sessions.listSessions(true)).toEqual([]);
});

it("keeps the removed list across folder deletion, revives only later activity, and remembers hidden folders", async () => {
  const f = setup(undefined, folder());
  f.h.native = [ref("stays"), ref("continued"), ref("pruned")];
  await f.enable();
  await f.sessions.nativeHistory.openSynced("fake", "stays");
  await sessionOpsProjects.deleteProject(f.sessions, "p", []);
  await f.pass();
  expect(sessionOpsProjects.listProjects(f.sessions)).toEqual([]);
  expect(await f.list(true)).toHaveLength(3);
  expect((await f.list(true)).every(n => n.removedAt === 10_000 && n.projectId === null)).toBe(true);
  f.h.native = [ref("stays", { updatedAt: 11_000, customTitle: "Renamed while removed" }), ref("continued", { updatedAt: 12_000 })];
  await f.pass();
  expect((await f.list()).map(n => n.nativeId)).toEqual(["continued"]);
  expect((await f.list(true)).map(n => n.nativeId)).toEqual(["continued", "stays"]);
  const projectId = (await f.list())[0]!.projectId!;
  sessionOpsProjects.removeProject(f.sessions, projectId);
  f.h.native.push(ref("hidden", { updatedAt: 20_000 }));
  await f.pass();
  expect(await f.list()).toEqual([]);
  expect(await f.list(true)).toContainEqual(expect.objectContaining({ nativeId: "hidden", hidden: true }));
  await expect(sessionOpsProjects.pinProject(f.sessions, projectId, true)).rejects.toThrow("Trust and add");
  f.repos.projects.keepProject(projectId);
  await sessionOpsProjects.pinProject(f.sessions, projectId, true);
  expect((await f.list()).map(n => n.nativeId)).toEqual(["hidden", "continued"]);
});

it("keeps a Terret-only deletion hidden across sync until the CLI conversation continues", async () => {
  const f = setup();
  f.h.native = [ref("kept-in-cli")];
  await f.enable();
  const { id } = await f.sessions.nativeHistory.openSynced("fake", "kept-in-cli");
  await sessionOpsRemoval.deleteSession(f.sessions, id);
  await f.pass();
  expect(f.repos.sessions.getSession(id)).toBeUndefined();
  expect(f.h.history.delete).not.toHaveBeenCalled();
  expect(await f.list()).toEqual([]);
  expect(await f.list(true)).toMatchObject([{ nativeId: "kept-in-cli", removedAt: 10_000, sessionId: null }]);
  f.h.native[0]!.updatedAt = 12_000;
  await f.pass();
  expect(await f.list()).toMatchObject([{ nativeId: "kept-in-cli", removedAt: null }]);
});

it("drops a natively deleted conversation even if a stale CLI listing arrives afterward", async () => {
  const f = setup();
  f.h.native = [ref("delete-me")];
  await f.enable();
  const { id } = await f.sessions.nativeHistory.openSynced("fake", "delete-me");
  const reading = deferred<void>(), release = deferred<void>();
  vi.spyOn(f.h.history, "list").mockImplementationOnce(async function* () {
    const stale = [...f.h.native];
    reading.resolve();
    await release.promise;
    yield stale;
  });
  const pass = f.pass();
  await reading.promise;
  try {
    await sessionOpsRemoval.deleteSession(f.sessions, id, true);
    expect(f.h.native).toEqual([]);
    expect(await f.list(true)).toEqual([]);
  } finally { release.resolve(); await pass; }
  expect(await f.list(true)).toEqual([]);
});

it("cleans up a removed id allocated before the first reply only after a confirmed miss", async () => {
  const f = setup(repos => seed(repos, "never-saved", "New session", { empty: true }));
  await f.enable();
  expect(f.h.history.lookup).not.toHaveBeenCalled();
  await sessionOpsRemoval.deleteSession(f.sessions, "never-saved");
  f.h.history.lookup.mockResolvedValueOnce({ state: "unknown" });
  await f.pass();
  expect(await f.list(true)).toMatchObject([{ nativeId: "never-saved", removedAt: 10_000 }]);
  await f.pass();
  expect(await f.list(true)).toEqual([]);
});

it.each(["claude", "codex"] as const)("finishes an explicit %s delete for unsaved and pruned sessions with sync off", async harness => {
  const cwd = folder(), f = nativeHarnesses(cwd);
  vi.stubEnv("CLAUDE_CONFIG_DIR", cwd);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  f.rpc.on("thread/delete", ({ threadId }) => { throw Object.assign(new Error(`thread not found: ${threadId}`), { code: -32600 }); });
  for (const pruned of [false, true]) {
    const { id, nativeId } = await sessionOpsCreation.create(f.sessions, f.project.id, harness, draft);
    if (pruned) f.repos.items.upsertItem(id, "reply", "turn", { kind: "assistant_message", text: "Terret kept this reply" });
    expect(sessionOpsRemoval.canDeleteNative(f.sessions, id)).toBe(pruned);
    await sessionOpsRemoval.deleteSession(f.sessions, id, true);
    expect(f.repos.sessions.getSession(id)).toBeUndefined();
    expect(f.repos.native.get(harness, nativeId!)).toBeUndefined();
  }
});

it("keeps a readable Terret copy if local cleanup fails after the native delete", async () => {
  const f = setup();
  f.h.native = [ref("saved")];
  await f.enable();
  const { id } = await f.sessions.nativeHistory.openSynced("fake", "saved");
  vi.spyOn(f.sessions.checkpoints, "removeRefs").mockRejectedValueOnce(new Error("Checkpoint is locked"));
  await expect(sessionOpsRemoval.deleteSession(f.sessions, id, true)).rejects.toThrow(/Deleted from Fake.*Terret could not finish.*Checkpoint is locked/);
  expect(sessionOpsTranscript.subscribe(f.sessions, "client", id)).toMatchObject({ summary: { nativeGone: true }, view: { items: [
    { kind: "user_message" }, { text: "native reply" },
  ] } });
  expect(await f.list(true)).toEqual([]);
  await sessionOpsRemoval.deleteSession(f.sessions, id);
  expect(f.repos.sessions.getSession(id)).toBeUndefined();
  expect(await f.list(true)).toEqual([]);
  expect(f.h.history.delete).toHaveBeenCalledTimes(1);
});

it("finishes outstanding native writes before deleting and refuses a later edit", async () => {
  const f = setup(repos => seed(repos, "saved", "First prompt"));
  const started = deferred<void>(), release = deferred<void>();
  f.h.history.rename.mockImplementationOnce(async () => { started.resolve(); await release.promise; });
  const rename = sessionOpsRemoval.rename(f.sessions, "saved", "My title");
  await started.promise;
  const deletion = sessionOpsRemoval.deleteSession(f.sessions, "saved", true);
  try {
    await expect(sessionOpsRemoval.archive(f.sessions, "saved", false)).rejects.toThrow("being deleted");
    expect(f.h.history.delete).not.toHaveBeenCalled();
  } finally { release.resolve(); await Promise.all([rename, deletion]); }
  expect(f.h.history.delete).toHaveBeenCalledExactlyOnceWith({ harness: "fake", nativeId: "saved", cwd });
});

it("discards a late deletion proof after the working folder has disconnected or the setting was disabled", async () => {
  const f = setup();
  f.h.native = [ref("saved")];
  await f.enable();
  f.h.native = [];
  const checking = deferred<void>(), late = deferred<NativeSessionLookup>();
  f.h.history.lookup.mockImplementationOnce(() => { checking.resolve(); return late.promise; });
  const pass = f.pass();
  await checking.promise;
  f.readable.mockRejectedValueOnce(new Error("Disconnected"));
  late.resolve({ state: "gone" });
  await pass;
  expect(await f.list()).toHaveLength(1);
  const started = deferred<void>(), stopped = deferred<NativeSessionLookup>();
  f.h.history.lookup.mockImplementationOnce(() => { started.resolve(); return stopped.promise; });
  const canceled = f.pass();
  await started.promise;
  f.sessions.history.setEnabled(false);
  await canceled;
  stopped.resolve({ state: "gone" });
  await nextTick();
  expect(f.repos.native.get("fake", "saved")).toBeDefined();
});

it("treats a failed list, an unreadable folder, and late folder or native reads as unknown", async () => {
  const f = setup();
  f.h.native = [ref("kept")];
  await f.enable();
  f.h.native = [];
  const listing = vi.spyOn(f.h.history, "list").mockImplementationOnce(async function* () { throw new Error("Read failed"); });
  await f.pass();
  expect(f.h.history.lookup).not.toHaveBeenCalled();
  listing.mockRestore();
  f.readable.mockRejectedValueOnce(new Error("Drive offline"));
  await f.pass();
  expect(await f.list()).toHaveLength(1);
  expect(f.h.history.lookup).not.toHaveBeenCalled();
  let release!: () => void;
  const readingFolder = deferred<void>();
  f.readable.mockImplementationOnce(() => { readingFolder.resolve(); return new Promise<void>(r => { release = r; }).then(() => f.directory); });
  let pass = f.pass();
  await readingFolder.promise;
  await vi.advanceTimersByTimeAsync(5_001);
  await pass;
  release();
  expect(f.h.history.lookup).not.toHaveBeenCalled();
  const readingId = deferred<void>(), late = deferred<NativeSessionLookup>();
  f.h.history.lookup.mockImplementationOnce(() => { readingId.resolve(); return late.promise; });
  pass = f.pass();
  await readingId.promise;
  await vi.advanceTimersByTimeAsync(5_001);
  await pass;
  late.resolve({ state: "gone" });
  await nextTick();
  expect(await f.list()).toHaveLength(1);
  f.h.history.lookup.mockResolvedValueOnce({ state: "present" });
  await f.pass();
  expect(await f.list()).toHaveLength(1);
});

it("records a timed-out listing even when there are no changes, then clears the failure on a successful pass", async () => {
  const f = setup();
  const log = vi.spyOn(silentLogger, "info");
  const listing = vi.spyOn(f.h.history, "list").mockImplementationOnce(async function* () {
    await new Promise<void>(() => {});
  });
  const pass = f.enable();
  f.notify.mockClear();
  await vi.advanceTimersByTimeAsync(5_000);
  await pass;
  expect(log).toHaveBeenCalledWith("native history sync completed", {
    startedAt: 10_000, durationMs: expect.any(Number),
    harnesses: [{ harness: "fake", durationMs: expect.any(Number), failureCount: 1, readFailureCount: 1 }],
  });
  expect(f.sessions.history.unavailable).toEqual(["Fake"]);
  expect(f.notify.mock.calls).toEqual([["nativeSessions.syncStatusChanged", {}]]);

  listing.mockRestore();
  await f.pass();
  expect(log).toHaveBeenLastCalledWith("native history sync completed", expect.objectContaining({ startedAt: 15_000,
    harnesses: [expect.objectContaining({ harness: "fake", failureCount: 0, readFailureCount: 0 })],
  }));
  expect(f.sessions.history.unavailable).toEqual([]);
  expect(f.notify).toHaveBeenCalledTimes(2);
});

it("summarizes native read failures by harness", async () => {
  const f = setup();
  const info = vi.spyOn(silentLogger, "info"), warn = vi.spyOn(silentLogger, "warn");
  f.h.native = Array.from({ length: 25 }, (_, i) => ref(String(i), { cwd: join(cwd, String(i)) }));
  f.readable.mockRejectedValue(new Error("Drive offline"));
  await f.enable();
  expect(info).toHaveBeenCalledExactlyOnceWith("native history sync completed", {
    startedAt: 10_000, durationMs: expect.any(Number),
    harnesses: [{ harness: "fake", durationMs: expect.any(Number), failureCount: 25, readFailureCount: 25 }],
  });
  expect(warn).not.toHaveBeenCalled();
});

it("records a pending edit timeout without marking its harness unavailable", async () => {
  const f = setup(repos => seed(repos, "unlisted", "New session", { empty: true }));
  await f.enable();
  await sessionOpsRemoval.rename(f.sessions, "unlisted", "Keep this title");
  f.repos.items.upsertItem("unlisted", "reply", "turn", { kind: "assistant_message", text: "Now saved" });
  const log = vi.spyOn(silentLogger, "info");
  const writing = deferred<void>(), write = deferred<void>();
  f.h.history.rename.mockImplementationOnce(() => { writing.resolve(); return write.promise; });
  const pass = f.pass();
  await writing.promise;
  await vi.advanceTimersByTimeAsync(5_000);
  await pass;
  write.resolve();
  expect(log).toHaveBeenLastCalledWith("native history sync completed", expect.objectContaining({
    harnesses: [expect.objectContaining({ harness: "fake", failureCount: 1, readFailureCount: 0 })],
  }));
  expect(f.sessions.history.unavailable).toEqual([]);
});

it("coalesces overlapping passes, batches an oversized native page, and bounds incremental reads", async () => {
  const f = setup();
  const rows = Array.from({ length: 417 }, (_, i) => ref(String(i), { updatedAt: 900 - i }));
  const gate = deferred<void>();
  let pages = 0, pageSize = rows.length;
  vi.spyOn(f.h.history, "list").mockImplementation(async function* ({ archived } = {}) {
    if (archived) return;
    await gate.promise;
    for (let i = 0; i < rows.length; i += pageSize) { pages++; yield rows.slice(i, i + pageSize); }
  });
  const batches: number[] = [];
  const transaction = f.repos.transaction.bind(f.repos);
  vi.spyOn(f.repos, "transaction").mockImplementation(fn => {
    const before = f.repos.native.list().length, result = transaction(fn);
    batches.push(f.repos.native.list().length - before);
    return result;
  });
  const first = f.enable();
  expect(f.pass()).toBe(first);
  gate.resolve();
  await nextTick();
  expect((await f.list()).length).toBeLessThan(rows.length);
  await first;
  expect(await f.list()).toHaveLength(rows.length);
  expect(pages).toBe(1);
  expect(Math.max(...batches)).toBeLessThanOrEqual(50);
  expect(batches.filter(n => n > 0).length).toBeGreaterThan(1);
  pageSize = 100;
  rows.pop();
  await f.pass();
  expect(pages).toBe(2);
  expect(f.h.history.lookup).not.toHaveBeenCalled();
  expect(await f.list()).toHaveLength(417);
  vi.setSystemTime(1_000_000);
  await f.pass();
  expect(await f.list()).toHaveLength(416);
  expect(f.h.history.lookup.mock.calls.map(([id]) => id)).toEqual(["416"]);
});

it("bounds a folder full of slow id reads and finishes the remaining startup checks on a later pass", async () => {
  const f = setup(repos => {
    for (const id of ["a", "b", "c", "d"]) seed(repos, id, "First prompt");
  });
  const started = Array.from({ length: 3 }, () => deferred<void>());
  let calls = 0;
  f.h.history.lookup.mockImplementation(() => {
    started[calls++]?.resolve();
    return new Promise(() => {});
  });
  const pass = f.enable();
  for (const [index, next] of started.entries()) {
    await next.promise;
    await vi.advanceTimersByTimeAsync(index === 2 ? 2_001 : 5_000);
  }
  await pass;
  expect(calls).toBe(3);
  expect(f.sessions.listSessions(true).every(s => !s.nativeGone)).toBe(true);
  f.h.history.lookup.mockImplementation(async id => ({ state: "present", ref: ref(id, { archived: false }) }));
  await f.pass();
  await f.pass();
  expect(f.h.history.lookup.mock.calls.map(([id]) => id).sort()).toEqual(["a", "a", "b", "b", "c", "c", "d"]);
});

it("normalizes drive, UNC and namespaced paths without matching a sibling folder", () => {
  expect(normalizedFolder("//?/c:/History/Work/")).toBe(cwd);
  expect(folderKey("//?/UNC/Server/Share/Root/")).toBe(folderKey("\\\\server\\share\\root"));
  expect(insideFolder("//?/C:/tmp", "c:\\TMP\\folder")).toBe(true);
  expect(insideFolder("C:\\tmp", "C:/tmp-project")).toBe(false);
});

it("requires a reader and native confirmation before importing an empty conversation manually", async () => {
  const f = setup();
  f.h.native = [ref("manual")];
  const importNative = () => f.sessions.nativeHistory.importNative("p", "fake", "manual");
  const read = f.h.history.read.bind(f.h);
  Object.defineProperty(f.h.history, "read", { configurable: true, value: undefined, writable: true });
  await expect(importNative()).rejects.toThrow("cannot import");
  f.h.history.read = vi.fn(read).mockResolvedValueOnce({ items: [] }).mockResolvedValueOnce({ items: [], confirmedEmpty: true });
  await expect(importNative()).rejects.toThrow("could not confirm");
  expect(f.sessions.listSessions(true)).toEqual([]);
  expect(await importNative()).toMatchObject({ nativeId: "manual" });
});
