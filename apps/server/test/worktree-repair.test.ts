import fs from "node:fs/promises";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { CHATS_PROJECT_ID } from "@terret/protocol";
import { Repos, Store } from "@terret/store";
import { expect, it, onTestFinished, vi } from "vitest";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { claudeProjectName, moveClaudeFork } from "../../../packages/harness-claude/src/transcripts.ts";
import { silentLogger } from "../src/log.ts";
import { repairWorktrees } from "../src/worktree-repair.ts";

async function fixture(long = false) {
  const root = mkdtempSync(join(tmpdir(), "mgr-relocate-")), store = Store.open(":memory:");
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(root, "claude"));
  onTestFinished(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const projects = join(root, "claude", "projects");
  const rest = long ? ["segment".repeat(14), "another".repeat(14)] : [];
  const oldData = join(root, "old", ...rest), newData = join(root, "moved", ...rest);
  const from = join(oldData, "chats", "one"), to = join(newData, "chats", "one");
  const repos = new Repos(store);
  repos.projects.insertProject({ id: CHATS_PROJECT_ID, path: join(oldData, "chats"), name: "Chats", createdAt: 1, pinned: false });
  repos.sessions.insertSession({ id: "one", projectId: CHATS_PROJECT_ID, harness: "claude", cwd: from,
    nativeId: "native", title: "Chat", settings: { mode: "ask" }, usage: null, archived: true, worktree: null, createdAt: 1, updatedAt: 1 });
  const log = { ...silentLogger, warn: vi.fn() };
  const harness = new ClaudeHarness({ log: () => {} });
  await repairWorktrees(store, oldData, log, [harness]);
  return { projects, from, to, repos, store, log, repair: () => repairWorktrees(store, newData, log, [harness]) };
}

it("matches the SDK's 200-character cutoff and hash of the unsanitized UTF-16 path", () => {
  const windows = process.platform === "win32";
  const root = windows ? "C:\\" : "/";
  const short = root + "a".repeat(200 - root.length);
  expect(claudeProjectName(short)).toBe(short.replace(/[^a-zA-Z0-9]/g, "-"));
  const long = root + "z".repeat(198) + "é!🦉";
  expect(claudeProjectName(long)).toBe(long.replace(/[^a-zA-Z0-9]/g, "-").slice(0, 200) + (windows ? "-wdcczs" : "-p85h8y"));
});

it("finds a legacy long name by prefix and cwd and gives the new folder the SDK hash", async () => {
  const f = await fixture(true);
  const prefix = claudeProjectName(f.from).slice(0, 200);
  const source = join(f.projects, prefix + "-legacy"), unrelated = join(f.projects, prefix + "-another");
  for (const folder of [source, unrelated]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(unrelated, "other.jsonl"), JSON.stringify({ cwd: f.from + "-other" }));
  const contents = JSON.stringify({ cwd: f.from });
  writeFileSync(join(source, "history.jsonl"), contents);
  expect(await f.repair()).toBe(true);
  expect(f.repos.sessions.getSession("one")!.cwd).toBe(f.to);
  expect(readFileSync(join(f.projects, claudeProjectName(f.to), "history.jsonl"), "utf8")).toBe(contents);
  expect(existsSync(source)).toBe(false);
  expect(existsSync(join(unrelated, "other.jsonl"))).toBe(true);
  expect(f.log.warn).not.toHaveBeenCalled();
});

it("merges nested transcripts into an existing target and preserves both versions of a collision", async () => {
  const f = await fixture();
  const source = join(f.projects, claudeProjectName(f.from)), target = join(f.projects, claudeProjectName(f.to));
  for (const folder of [source, target]) mkdirSync(join(folder, "subagents"), { recursive: true });
  writeFileSync(join(source, "same.jsonl"), "source");
  writeFileSync(join(target, "same.jsonl"), "target");
  writeFileSync(join(source, "subagents", "agent.jsonl"), "agent");
  writeFileSync(join(target, "already.jsonl"), "already here");
  await f.repair();
  expect(readFileSync(join(target, "same.jsonl"), "utf8")).toBe("target");
  expect(readFileSync(join(source, "same.jsonl"), "utf8")).toBe("source");
  expect(readFileSync(join(target, "subagents", "agent.jsonl"), "utf8")).toBe("agent");
  expect(existsSync(join(source, "subagents"))).toBe(false);
  expect(readFileSync(join(target, "already.jsonl"), "utf8")).toBe("already here");
  expect(f.log.warn).toHaveBeenCalledWith(expect.stringContaining("transcript"), expect.objectContaining({ err: expect.stringContaining("same.jsonl") }));
});

it("merges into an existing long-name destination found by prefix", async () => {
  const f = await fixture(true);
  const source = join(f.projects, claudeProjectName(f.from));
  const target = join(f.projects, claudeProjectName(f.to).slice(0, 200) + "-legacy");
  for (const path of [source, target]) mkdirSync(path, { recursive: true });
  writeFileSync(join(source, "native.jsonl"), "history");
  writeFileSync(join(target, "already.jsonl"), JSON.stringify({ cwd: f.to }));
  await f.repair();
  expect(existsSync(join(f.projects, claudeProjectName(f.to)))).toBe(false);
  expect(existsSync(source)).toBe(false);
  expect(readFileSync(join(target, "native.jsonl"), "utf8")).toBe("history");
  expect(f.log.warn).not.toHaveBeenCalled();
});

it("retains a locked file during a merge and finishes moving it when the lock clears", async () => {
  const f = await fixture();
  const source = join(f.projects, claudeProjectName(f.from)), target = join(f.projects, claudeProjectName(f.to));
  for (const path of [source, target]) mkdirSync(path, { recursive: true });
  writeFileSync(join(source, "native.jsonl"), "original");
  vi.spyOn(fs, "unlink").mockRejectedValueOnce(Object.assign(new Error("locked"), { code: "EPERM" }));
  await f.repair();
  expect(readFileSync(join(source, "native.jsonl"), "utf8")).toBe("original");
  expect(f.log.warn).toHaveBeenCalledWith(expect.stringContaining("retry"), expect.objectContaining({ err: expect.stringContaining("locked") }));
  await f.repair();
  expect(existsSync(source)).toBe(false);
  expect(readFileSync(join(target, "native.jsonl"), "utf8")).toBe("original");
});

it("keeps checkpoint files and team edit attribution attached to the relocated folder", async () => {
  const { from, to, repos, repair } = await fixture();
  const { checkpoints, teams } = repos;
  teams.insertTeam({ id: "team", projectId: CHATS_PROJECT_ID, name: "Team", createdAt: 1 });
  teams.insertTeamMember({ teamId: "team", sessionId: "one", displayName: "Mira", held: false, joinedAt: 1 });
  const path = join(from, "before.txt");
  checkpoints.setCheckpointBefore("one", "turn", "before", 1, false, "team", from);
  checkpoints.setCheckpointAfter("one", "turn", "after", [{ path, movePath: join(from, "after.txt") }, { path: "relative.txt" }]);
  checkpoints.recordTeamEdits("one", "turn", "edit", [path], 2, from);

  expect(await repair()).toBe(true);
  expect(checkpoints.getCheckpoint("one", "turn")).toMatchObject({
    cwd: to, before: "before", after: "after",
    files: [{ path: join(to, "before.txt"), movePath: join(to, "after.txt") }, { path: "relative.txt" }],
  });
  expect(checkpoints.editsInFolder(to, 0)).toEqual([{ sessionId: "one", turnId: "turn", path: join(to, "before.txt"), at: 2 }]);
  expect(checkpoints.editsInFolder(from, 0)).toEqual([]);
});

it("reports a failed Windows rename once per folder, keeps its transcripts and retries at the next startup", async () => {
  const f = await fixture();
  const session = f.repos.sessions.getSession("one")!;
  const alias = process.platform === "win32" ? f.from.toUpperCase().replaceAll("\\", "/") : f.from;
  f.repos.sessions.insertSession({ ...session, id: "also-here", cwd: alias, harness: "codex", nativeId: "thread", updatedAt: 0 });
  const source = join(f.projects, claudeProjectName(f.from)), target = join(f.projects, claudeProjectName(f.to));
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "native.jsonl"), "locked transcript");
  const rename = vi.spyOn(fs, "rename").mockRejectedValueOnce(Object.assign(new Error("file in use"), { code: "EPERM" }));
  await f.repair();
  expect(rename).toHaveBeenCalledTimes(1);
  expect(f.log.warn).toHaveBeenCalledWith(expect.stringContaining("retry"), { from: f.from, to: f.to, err: expect.stringContaining("file in use") });
  expect(readFileSync(join(source, "native.jsonl"), "utf8")).toBe("locked transcript");
  expect(existsSync(target)).toBe(false);
  expect(relative(f.repos.sessions.getSession("also-here")!.cwd, f.to)).toBe("");
  expect(await f.repair()).toBe(false); // The working folder already moved. The transcript still needs repair.
  expect(rename).toHaveBeenCalledTimes(2);
  expect(existsSync(source)).toBe(false);
  expect(readFileSync(join(target, "native.jsonl"), "utf8")).toBe("locked transcript");
  await f.repair();
  expect(rename).toHaveBeenCalledTimes(2);
});

it("moves only a new Claude fork's transcript to its private chat", async () => {
  const f = await fixture();
  const source = join(f.projects, claudeProjectName(f.from));
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "parent.jsonl"), "parent");
  writeFileSync(join(source, "child.jsonl"), "child");
  await moveClaudeFork(f.from, f.to, "child");
  expect(readFileSync(join(source, "parent.jsonl"), "utf8")).toBe("parent");
  expect(existsSync(join(source, "child.jsonl"))).toBe(false);
  expect(readFileSync(join(f.projects, claudeProjectName(f.to), "child.jsonl"), "utf8")).toBe("child");
});

it("repairs workspace roots and moves transcripts by their saved folder", async () => {
  const f = await fixture();
  const session = f.repos.sessions.getSession("one")!;
  const transcript = join(f.from, "transcripts"), target = join(f.to, "transcripts");
  const external = join(tmpdir(), "outside-portable");
  f.repos.sessions.updateSession("one", { cwd: external, settings: { ...session.settings as object,
    transcriptCwd: transcript, extraRoots: [external, join(f.from, "extra")] } });
  const source = join(f.projects, claudeProjectName(transcript));
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "native.jsonl"), "transcript data");
  await f.repair();
  expect(f.repos.sessions.getSession("one")).toMatchObject({ cwd: external, settings: {
    transcriptCwd: target, extraRoots: [external, join(f.to, "extra")],
  } });
  expect(readFileSync(join(f.projects, claudeProjectName(target), "native.jsonl"), "utf8")).toBe("transcript data");
});
