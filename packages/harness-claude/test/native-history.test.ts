import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NativeSessionRef } from "@terret/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { ClaudeHarness } from "../src/harness.ts";
import { claudeProjectName, moveClaudeTranscripts } from "../src/transcripts.ts";
import { fakeQueryFactory } from "./fake-query.ts";

it("moves only owned conversations from long-name fallback project directories", async () => {
  const config = mkdtempSync(join(tmpdir(), "claude-relocate-"));
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(config, { recursive: true, force: true }); });
  vi.stubEnv("CLAUDE_CONFIG_DIR", config);
  const oldCwd = join(config, "shared".repeat(36), "work one");
  const unrelatedCwd = join(config, "shared".repeat(36), "work-one");
  const newCwd = join(config, "destination".repeat(20), "new home");
  const otherDestination = join(config, "destination".repeat(20), "new-home");
  const projects = join(config, "projects");
  const prefix = claudeProjectName(oldCwd).slice(0, 200);
  const mixed = join(projects, prefix + "-other-hash");
  const unrelated = join(projects, claudeProjectName(unrelatedCwd));
  const target = join(projects, claudeProjectName(newCwd));
  mkdirSync(join(mixed, "known", "subagents"), { recursive: true });
  mkdirSync(unrelated, { recursive: true });
  const otherTarget = join(projects, claudeProjectName(otherDestination));
  mkdirSync(otherTarget, { recursive: true });
  writeFileSync(join(otherTarget, "destination.jsonl"), JSON.stringify({ cwd: otherDestination }));
  writeFileSync(join(mixed, "known.jsonl"), "{}");
  writeFileSync(join(mixed, "known", "subagents", "child.jsonl"), "child history");
  writeFileSync(join(mixed, "owned.jsonl"), JSON.stringify({ cwd: oldCwd }));
  writeFileSync(join(mixed, "shared.jsonl"), JSON.stringify({ cwd: unrelatedCwd }));
  writeFileSync(join(unrelated, "other.jsonl"), JSON.stringify({ cwd: unrelatedCwd }));
  await moveClaudeTranscripts(oldCwd, newCwd, new Set(["known"]));
  expect(readFileSync(join(target, "known", "subagents", "child.jsonl"), "utf8")).toBe("child history");
  expect(existsSync(join(target, "known.jsonl"))).toBe(true);
  expect(existsSync(join(target, "owned.jsonl"))).toBe(true);
  expect(existsSync(join(mixed, "shared.jsonl"))).toBe(true);
  expect(existsSync(join(unrelated, "other.jsonl"))).toBe(true);
  expect(existsSync(join(target, "shared.jsonl"))).toBe(false);
  expect(existsSync(join(target, "other.jsonl"))).toBe(false);
  expect(existsSync(join(otherTarget, "destination.jsonl"))).toBe(true);
  expect(existsSync(join(otherTarget, "owned.jsonl"))).toBe(false);
});

const ctx = { log() {} };
const cwd = "C:/project", linked = "C:/feature";
const session = (i: number) => ({ sessionId: `cli-${i}`, summary: `Summary ${i}`, lastModified: 1000 - i, cwd });

it("requires both a folderless info miss and an exhaustive transcript miss", async () => {
  const config = mkdtempSync(join(tmpdir(), "claude-lookup-"));
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(config, { recursive: true, force: true }); });
  vi.stubEnv("CLAUDE_CONFIG_DIR", config);
  const sdk = fakeQueryFactory();
  sdk.sessions.push(session(1));
  const getSessionInfo = vi.fn(async (id: string) => sdk.sessions.find(s => s.sessionId === id));
  const h = new ClaudeHarness(ctx, { getSessionInfo });
  const check = (id: string) => h.history.lookup(id, new AbortController().signal);
  expect(await check("cli-1")).toMatchObject({ state: "present", ref: { nativeId: "cli-1" } });
  expect(await check("missing")).toEqual({ state: "unknown" }); // project root unavailable
  const elsewhere = join(config, "projects", "another-checkout", "older-transcripts");
  mkdirSync(elsewhere, { recursive: true });
  writeFileSync(join(elsewhere, "image-only.jsonl"), "");
  expect(await check("image-only")).toEqual({ state: "present" });
  expect(await check("missing")).toEqual({ state: "gone" });
  getSessionInfo.mockRejectedValueOnce(new Error("unreadable"));
  expect(await check("missing")).toEqual({ state: "unknown" });
  expect(getSessionInfo.mock.calls).toEqual([["cli-1"], ["missing"], ["image-only"], ["missing"], ["missing"]]);
});

async function collect(pages: AsyncIterable<NativeSessionRef[]>) {
  const all: NativeSessionRef[] = [];
  for await (const page of pages) all.push(...page);
  return all;
}

it("uses one transcript inventory for all info misses and refreshes it for the next pass", async () => {
  const config = mkdtempSync(join(tmpdir(), "claude-index-"));
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(config, { recursive: true, force: true }); });
  vi.stubEnv("CLAUDE_CONFIG_DIR", config);
  const dir = join(config, "projects", "relocated", "nested");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "existing.jsonl"), "");
  const h = new ClaudeHarness(ctx, { getSessionInfo: async () => undefined });
  const scan = vi.spyOn(h.history, "index"), signal = new AbortController().signal;
  const first = await h.history.index(signal);
  writeFileSync(join(dir, "later.jsonl"), "");
  expect(await h.history.lookup("existing", signal, first)).toEqual({ state: "present" });
  expect(await h.history.lookup("later", signal, first)).toEqual({ state: "gone" });
  expect(scan).toHaveBeenCalledTimes(1);
  expect(await h.history.lookup("later", signal, await h.history.index(signal))).toEqual({ state: "present" });
});

it("renames, archives and restores a saved session in its own working folder", async () => {
  const sdk = fakeQueryFactory();
  sdk.sessions.push({ ...session(1), cwd: linked, summary: "", firstPrompt: "First prompt" });
  const { listSessions, renameSession, archiveSession, unarchiveSession } = sdk;
  const h = new ClaudeHarness(ctx, { listSessions, renameSession, archiveSession, unarchiveSession });
  const handle = { harness: "claude", nativeId: "cli-1", cwd: linked };
  expect(await collect(h.history.list())).toMatchObject([{ title: "First prompt", customTitle: null }]);
  await h.history.rename(handle, "Chosen");
  await h.history.archive(handle, true);
  expect(await collect(h.history.list({ archived: true }))).toMatchObject([{ nativeId: "cli-1", customTitle: "Chosen" }]);
  await h.history.archive(handle, false);
  expect(await collect(h.history.list())).toMatchObject([{ nativeId: "cli-1", title: "Chosen", archived: false }]);
});

it("deletes the selected Claude session and reports both locked transcripts and leftover session folders", async () => {
  const config = mkdtempSync(join(tmpdir(), "claude-delete-"));
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(config, { recursive: true, force: true }); });
  vi.stubEnv("CLAUDE_CONFIG_DIR", config);
  const sdk = fakeQueryFactory();
  sdk.sessions.push(session(1), { ...session(2), cwd: linked });
  const handle = { harness: "claude", nativeId: "cli-2", cwd: linked };
  const folder = join(config, "projects", "linked-worktree", handle.nativeId);
  mkdirSync(folder, { recursive: true });
  writeFileSync(folder + ".jsonl", "transcript");
  const locked = new Error("EPERM: file is locked");
  const remove = vi.fn(sdk.deleteSession).mockRejectedValueOnce(locked);
  const h = new ClaudeHarness(ctx, { deleteSession: remove });
  await expect(h.history.delete(handle)).rejects.toThrow(/transcript still exists.*EPERM/);
  remove.mockImplementationOnce(async () => { rmSync(folder + ".jsonl"); throw locked; });
  await expect(h.history.delete(handle)).rejects.toThrow(/transcript is gone.*session folder remains.*EPERM/);
  remove.mockResolvedValueOnce(undefined);
  await expect(h.history.delete(handle)).rejects.toThrow("session folder remains");
  rmSync(folder, { recursive: true });
  await h.history.delete(handle);
  expect(remove.mock.calls).toEqual(Array(4).fill(["cli-2", { dir: linked }]));
  expect(sdk.sessions.map(s => s.sessionId)).toEqual(["cli-1"]);
});

it("accepts an SDK not-found only for the requested id once its transcript and session folder are gone", async () => {
  const config = mkdtempSync(join(tmpdir(), "claude-delete-miss-"));
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(config, { recursive: true, force: true }); });
  vi.stubEnv("CLAUDE_CONFIG_DIR", config);
  const handle = { harness: "claude", nativeId: "missing", cwd };
  const missing = new Error(`Session missing not found in project directory for ${cwd}`);
  const remove = vi.fn(fakeQueryFactory().deleteSession).mockRejectedValue(missing);
  const h = new ClaudeHarness(ctx, { deleteSession: remove });
  await h.history.delete(handle);
  const folder = join(config, "projects", "another-project", "missing");
  mkdirSync(folder, { recursive: true });
  await expect(h.history.delete(handle)).rejects.toThrow("session folder remains");
  rmSync(folder, { recursive: true });
  writeFileSync(folder + ".jsonl", "saved in another project");
  await expect(h.history.delete(handle)).rejects.toThrow("transcript still exists");
  writeFileSync(folder + ".jsonl", "");
  await h.history.delete(handle);
  expect(existsSync(folder + ".jsonl")).toBe(false);
  remove.mockRejectedValueOnce(new Error(`Session different not found in project directory for ${cwd}`));
  await expect(h.history.delete(handle)).rejects.toThrow("Session different");
  remove.mockRejectedValueOnce(new Error("Permission denied"));
  await expect(h.history.delete(handle)).rejects.toThrow("Permission denied");
});

it("pages a repository and its worktrees or all folders, retaining the CLI metadata", async () => {
  const sdk = fakeQueryFactory();
  sdk.worktrees.set(cwd, [linked]);
  const rows = Array.from({ length: 309 }, (_, i) => session(i));
  sdk.sessions.push(...rows, { ...session(309), cwd: linked, customTitle: "My name", summary: "Full\nsummary",
    firstPrompt: "Full\nprompt", gitBranch: "feature", createdAt: 42 },
    { ...session(310), cwd: "C:/elsewhere" }, { ...session(311), archived: true }, { ...session(312), programmatic: true });
  const listSessions = vi.fn(sdk.listSessions);
  const h = new ClaudeHarness(ctx, { listSessions });

  const scoped = await collect(h.history.list({ cwd }));
  expect(scoped.map(s => s.nativeId)).toEqual([...rows.map(s => s.sessionId), "cli-309"]);
  expect(scoped.at(-1)).toMatchObject({ title: "My name", customTitle: "My name", summary: "Full\nsummary",
    firstPrompt: "Full\nprompt", cwd: linked, createdAt: 42, updatedAt: 691, branch: "feature", archived: false });
  expect(listSessions.mock.calls.map(([p]) => p)).toEqual([0, 100, 200, 300].map(offset =>
    ({ dir: cwd, offset, limit: 100, includeProgrammatic: false, includeWorktrees: true })));
  listSessions.mockClear();
  expect((await collect(h.history.list())).map(s => s.nativeId)).toEqual([...scoped.map(s => s.nativeId), "cli-310"]);
  expect(listSessions.mock.calls.every(([p]) => p && !("dir" in p))).toBe(true);
  expect(await collect(h.history.list({ archived: true }))).toEqual([expect.objectContaining({ nativeId: "cli-311", archived: true })]);
});

it("imports an ordered transcript across message pages", async () => {
  const sdk = fakeQueryFactory();
  const messages = Array.from({ length: 251 }, (_, i) => ({
    type: "user" as const, uuid: `m-${i}`, parent_tool_use_id: null, message: { content: `Prompt ${i}` },
  }));
  sdk.transcripts.set("cli", messages);
  const getSessionMessages = vi.fn(sdk.getSessionMessages);
  const h = new ClaudeHarness(ctx, { getSessionMessages });
  expect((await h.history.read({ nativeId: "cli", cwd: linked })).items.map(i => i.id)).toEqual(messages.map(m => m.uuid));
  const page = (offset: number) => ["cli", { dir: linked, offset, limit: 100 }];
  expect(getSessionMessages.mock.calls).toEqual([page(0), page(100), page(200)]);
});

it("matches a partially streamed API block to its JSONL entry when their text differs", async () => {
  const sdk = fakeQueryFactory();
  sdk.transcripts.set("cli", [
    { type: "user", uuid: "prompt", parent_tool_use_id: null, message: { content: "hello" } },
    { type: "assistant", uuid: "envelope", parent_tool_use_id: null, message: {
      id: "api-message", content: [{ type: "text", text: "finished reply" }, { type: "text", text: "another block" }],
    } },
  ]);
  const h = new ClaudeHarness(ctx, { getSessionMessages: sdk.getSessionMessages });
  const { items } = await h.history.read({ nativeId: "cli", cwd, resumeFrom: [
    { id: "api-message:0", turnId: "prompt", kind: "assistant_message", status: "interrupted", text: "fin", startedAt: 1, completedAt: null },
  ] });
  expect(items.map(i => i.id)).toEqual(["prompt", "api-message:0", "envelope:1"]);
});

it("confirms an empty transcript only from the requested directory", async () => {
  const sdk = fakeQueryFactory();
  sdk.sessions.push({ sessionId: "empty-here", summary: "", lastModified: 100, cwd });
  const h = new ClaudeHarness(ctx, { getSessionMessages: sdk.getSessionMessages, getSessionInfo: sdk.getSessionInfo });
  expect(await h.history.read({ nativeId: "empty-here", cwd })).toMatchObject({ items: [], confirmedEmpty: true });
  expect(await h.history.read({ nativeId: "empty-here", cwd: linked })).toEqual({ items: [] });
  expect(await h.history.read({ nativeId: "missing", cwd })).toEqual({ items: [] });
});
