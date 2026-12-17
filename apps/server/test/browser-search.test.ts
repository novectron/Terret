import * as sessionOpsProjects from "../src/projects.ts";
import * as sessionOpsRemoval from "../src/session-removal.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { CodexHarness } from "../../../packages/harness-codex/src/harness.ts";
import { expect, it, onTestFinished, vi } from "vitest";
import { fakeQueryFactory } from "../../../packages/harness-claude/test/fake-query.ts";
import { FakeCodex, thread } from "../../../packages/harness-codex/test/fake-codex.ts";
import { browserResults } from "../../client/src/renderer/shell/browser-results.ts";
import { NativeSessionRef } from "@terret/protocol";
import { FakeHarness } from "./fake-harness.ts";
import { TerretServer } from "../src/server.ts";

it("searches the two CLI catalogs together and keeps first-prompt matches when Codex also returns full-text hits", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "mgr-browser-search-"));
  const ctx = { log() {} }, sdk = fakeQueryFactory(), fake = new FakeCodex();
  const cwd = import.meta.dirname, second = join(cwd, "..", "src");
  sdk.sessions.push({ sessionId: "shared", cwd, lastModified: 1, customTitle: "Deploy app", summary: "Summary" },
    { sessionId: "claude-prompt", cwd: second, lastModified: 2, summary: "Summary", firstPrompt: "Please DEPLOY" });
  const threads = [{ ...thread("shared", second), preview: "Different first prompt", updatedAt: 1, createdAt: 1 },
    { ...thread("codex-prompt", cwd), name: "A chosen title", preview: "Deploy preview", updatedAt: 2, createdAt: 1 }];
  fake.on("thread/list", p => ({ data: p.archived ? [] : threads, nextCursor: null }));
  const server = new TerretServer({ dataDir, ephemeral: true, harnesses: [
    new ClaudeHarness(ctx, { listSessions: sdk.listSessions }), new CodexHarness(ctx, { connector: fake.connector }),
  ] });
  onTestFinished(async () => { await server.stop(); rmSync(dataDir, { recursive: true, force: true }); });
  const browser = server.sessions.browser;
  const { rows } = await browser.list();
  const search = async () => {
    const hits = await browser.find("deploy", false);
    return browserResults(rows, "deploy", new Map(hits.map(h => [h.harness, new Set(h.ids)])), "regular", 0).groups;
  };
  const fallback = await search();
  expect(fallback.get(cwd)?.map(r => r.nativeId)).toEqual(["codex-prompt", "shared"]);
  expect(fallback.get(second)?.map(r => r.nativeId)).toEqual(["claude-prompt"]);
  fake.on("thread/search", () => ({ data: [{ thread: threads[0], snippet: "later reply: deploy" }], nextCursor: null }));
  const groups = await search();
  expect(groups.get(cwd)?.map(r => r.nativeId)).toEqual(["codex-prompt", "shared"]);
  expect(groups.get(second)?.map(r => r.nativeId)).toEqual(["shared", "claude-prompt"]);
});

it("searches archived inventory in its own native partition", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "mgr-browser-archive-"));
  const ctx = { log() {} }, fake = new FakeCodex();
  const active = thread("active", process.cwd()), archived = thread("archived", join(dataDir, "..", "missing-archive-folder"));
  let isArchived = true;
  fake.on("thread/list", p => ({ data: p.archived ? (isArchived ? [archived] : []) : (isArchived ? [active] : [active, archived]), nextCursor: null }));
  fake.on("thread/search", p => ({ data: [{ thread: p.archived ? archived : active, snippet: "needle" }], nextCursor: null }));
  fake.on("thread/unarchive", () => { isArchived = false; return {}; });
  const server = new TerretServer({ dataDir, ephemeral: true, harnesses: [new CodexHarness(ctx, { connector: fake.connector })] });
  onTestFinished(async () => { await server.stop(); rmSync(dataDir, { recursive: true, force: true }); });
  const browser = server.sessions.browser;
  const { rows } = await browser.list();
  const archiveRow = rows.find(r => r.nativeId === "archived");
  expect(archiveRow?.archived).toBe(true);
  expect(archiveRow?.otherReason).toBeUndefined();
  const hits = await browser.find("needle", true);
  expect(hits).toEqual([{ harness: "codex", ids: ["archived"] }]);
  expect(fake.calls("thread/search")).toMatchObject([{ archived: true }]);
  const partition = new Map(hits.map(h => [h.harness, new Set(h.ids)]));
  expect([...browserResults(rows, "needle", partition, "regular", 0).groups.values()].flat()).toEqual([]);
  expect([...browserResults(rows, "needle", partition, "other", 0).groups.values()].flat()).toEqual([]);
  expect([...browserResults(rows, "needle", partition, "archived", 0).groups.values()].flat()).toMatchObject([
    { nativeId: "archived" },
  ]);
  await browser.unarchive("codex", archived.id, archived.cwd);
  expect(fake.calls("thread/unarchive")).toEqual([{ threadId: archived.id }]);
  expect((await browser.list()).rows.find(r => r.nativeId === "archived"))
    .toMatchObject({ archived: false, otherReason: "missingFolder" });
});

it("uses the saved Terret archive for Claude conversations", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "mgr-browser-claude-archive-"));
  const ctx = { log() {} }, sdk = fakeQueryFactory();
  const cwd = process.cwd(), nativeId = "terret-archived";
  sdk.sessions.push({ sessionId: nativeId, cwd, lastModified: 1, customTitle: "A Claude conversation", summary: "" });
  const harness = new ClaudeHarness(ctx, { listSessions: sdk.listSessions,
    getSessionMessages: async () => [{ type: "user", uuid: "u1", session_id: nativeId, parent_tool_use_id: null, message: { role: "user", content: "Hello" } }] });
  vi.spyOn(harness.history, "lookup").mockResolvedValue({ state: "present", ref: { nativeId, cwd, title: "A Claude conversation",
    createdAt: null, updatedAt: 1, archived: null, firstPrompt: null, customTitle: "A Claude conversation", branch: null,
    summary: null, createdByTerret: false } });
  const server = new TerretServer({ dataDir, ephemeral: true, harnesses: [harness] });
  onTestFinished(async () => { await server.stop(); rmSync(dataDir, { recursive: true, force: true }); });
  const browser = server.sessions.browser;
  sessionOpsProjects.addProject(server.sessions, cwd, false);
  const saved = await browser.open("claude", nativeId, cwd);
  await sessionOpsRemoval.archive(server.sessions, saved.id, true);
  const rows = async () => (await browser.list()).rows;
  expect(await rows()).toMatchObject([{ nativeId, archived: true }]);
  await browser.unarchive("claude", nativeId, cwd);
  expect(await rows()).toMatchObject([{ nativeId, archived: false }]);
});

it.each(["claude", "codex"])("previews %s native messages without registering the folder or importing the session", async id => {
  const dataDir = mkdtempSync(join(tmpdir(), "mgr-preview-"));
  const harness = new FakeHarness(id), cwd = process.cwd(), nativeId = "preview-only";
  harness.native.push(NativeSessionRef.parse({ nativeId, cwd, title: "Preview", createdAt: 1, updatedAt: 2 }));
  const server = new TerretServer({ dataDir, ephemeral: true, harnesses: [harness] });
  onTestFinished(async () => { await server.stop(); rmSync(dataDir, { recursive: true, force: true }); });
  const { browser } = server.sessions;
  const inventory = await browser.list();
  expect(inventory.rows[0]?.action).toBe("Import");
  expect((await browser.preview(id, nativeId, cwd)).items.map(item => item.kind)).toEqual(["user_message", "assistant_message"]);
  expect(server.sessions.listSessions(true)).toEqual([]);
  expect(sessionOpsProjects.listProjects(server.sessions)).toEqual([]);
  expect(await browser.list()).toEqual(inventory);
});
