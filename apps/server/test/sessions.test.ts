import * as sessionTeam from "../src/session-team.ts";
import { interrupt } from "../src/session-input.ts";
import { memberPresence, removeTeamMember } from "../src/session-team.ts";
import * as sessionRewind from "../src/session-rewind.ts";
import * as nativeConsole from "../src/native-console.ts";
import * as sessionReview from "../src/session-review.ts";
import * as checkpoints from "../src/session-checkpoints.ts";
import * as sessionOpsCreation from "../src/session-create.ts";
import * as sessionOpsInput from "../src/session-input.ts";
import * as sessionOpsCli from "../src/cli-terminal.ts";
import * as sessionOpsConfig from "../src/session-config.ts";
import * as sessionOpsTranscript from "../src/session-transcript.ts";
import * as sessionOpsProjects from "../src/projects.ts";
import { scopedSkills, setSkillPreference } from "../../../packages/harness-claude/src/scoped-skills.ts";
import type { ExtensionAction, ExtensionKind } from "@terret/protocol";
import { readHistoryPage } from "./read-history-page.ts";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { claudeLayers } from "../../../packages/harness-claude/src/settings-files.ts";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { addWorktree, handoffPreview, repoInfo } from "@terret/git";
import { git } from "../../../packages/git/src/git.ts";
import * as gitTools from "@terret/git";
import { TerretClient } from "@terret/client-sdk";
import { formatItem, type FabricItem } from "@terret/acf-agent";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { ConflictError, type Harness, type HarnessSession } from "@terret/harness-api";
import { trustedFile } from "@terret/platform";
import { applySessionEvent, CHATS_PROJECT_ID, ErrorCode, ModelOption, PROTOCOL_VERSION, NativeSessionRef, type Item, type NotificationOf, type QuestionItem, type RequestResponse, type SessionEvent, type SessionEventEnvelope, type SessionSummary, type UserInput } from "@terret/protocol";
import { assistant, result } from "../../../packages/harness-claude/test/fake-query.ts";
import { normalizeClaudePermission } from "../../../packages/harness-claude/src/modes.ts";
import { turn } from "../../../packages/harness-codex/test/fake-codex.ts";
import * as codexResolver from "../../../packages/harness-codex/src/resolve.ts";
import { draft, joinMember, setup as harnessFixture } from "./fabric-fixture.ts";
import { FakeHarness, type FakeSession } from "./fake-harness.ts";
import { stopTestServer } from "./terminal-cleanup.ts";
import { attachmentPath, attachmentViewerCache, newAttachmentId, Repos, Store } from "@terret/store";
import { createBackup, mainFile, restoreBackup } from "@terret/store/backups";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { TerretServer } from "../src/server.ts";
import * as editors from "../src/editors.ts";
import { exportConversation, recapAttribution } from "../src/conversation-export.ts";
import type { Logger } from "../src/log.ts";
import { claudeProjectName, moveClaudeTranscripts } from "../../../packages/harness-claude/src/transcripts.ts";
import { CORE_TEXT } from "../src/fabric/core-text.ts";
import type { MemberTools } from "../src/fabric/tool-servers.ts";
import { LocalTerminalProcesses } from "../src/terminal-processes.ts";

// Each call starts PowerShell, which can be slow on CI. The editor ACL and composer editor tests cover the real one.
vi.mock("../src/editor-acl.ts", () => ({ protectEditorPath: () => {} }));

// ── Helpers ───────────────────────────────────────────────────────────

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const cleanups: (() => unknown)[] = [];
const folders: string[] = [];
afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  } finally {
    for (const folder of folders.splice(0).reverse()) rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  }
});

it("rejects stale attach, logs and stop after a Claude supervisor job is replaced", async () => {
  const outside = tempDir("mgr-active-work-replaced-");
  let actionId = "first-job";
  const stopActiveWork = vi.fn(async () => {});
  const activeWorkLogs = vi.fn(async () => "output");
  const harness = Object.assign(new FakeHarness("claude"), {
    activeWork: () => ({ list: async () => [{ kind: "session" as const, nativeId: "conversation", actionId, title: "Job", cwd: outside,
      status: "Running", working: true, attach: true, logs: true, stop: true }],
    attach: () => ({ executable: process.execPath, args: [] }),
    logs: activeWorkLogs, stop: stopActiveWork }),
  });
  const { client } = await start(tempDir("mgr-active-work-data-"), harness);
  const [first] = await client.request("activeWork.list", {});
  actionId = "second-job";
  const ref = { id: first!.id, selection: first!.selection };
  for (const method of ["activeWork.attach", "activeWork.logs", "activeWork.stop"] as const) {
    await expect(client.request(method, ref)).rejects.toThrow(/this job changed.*refresh/i);
  }
  expect(stopActiveWork).not.toHaveBeenCalled();
  expect(activeWorkLogs).not.toHaveBeenCalled();
});

it("keeps an Active work selection tied to the Codex turn that was shown", async () => {
  const harness = new FakeHarness("codex"), { client } = await start(tempDir("mgr-active-work-turn-"), harness);
  const { id: sessionId } = await client.request("session.create", { harness: "codex", draft: {} });
  const live = harness.sessions[0]!, interrupt = vi.spyOn(live, "interrupt");
  await client.request("session.send", { sessionId, input: text("hang") });
  const [first] = await client.request("activeWork.list", {});
  live.reply("t1", "done");
  await client.request("session.send", { sessionId, input: text("hang") });
  const [second] = await client.request("activeWork.list", {});
  expect(second?.id).toBe(first?.id);
  const old = { id: first!.id, selection: first!.selection };
  for (const method of ["activeWork.attach", "activeWork.logs", "activeWork.stop"] as const)
    await expect(client.request(method, old)).rejects.toThrow(/this job changed.*refresh/i);
  expect(interrupt).not.toHaveBeenCalled();
  await client.request("activeWork.stop", { id: second!.id, selection: second!.selection });
  expect(interrupt).toHaveBeenCalledExactlyOnceWith(true, "t2");
});

it("merges the Codex terminal reported both locally and by native inventory", async () => {
  const harness = Object.assign(new FakeHarness("codex"), { activeWork: () => ({ list: async () => [
    { kind: "terminal" as const, nativeId: "process", ownerId: "nested-thread", title: "Process",
      status: "Running", working: true },
  ] }) });
  const { client } = await start(tempDir("mgr-active-terminal-"), harness);
  const { id: sessionId } = await client.request("session.create", { harness: "codex", draft: {} });
  harness.sessions[0]!.channel.push({ type: "child.updated", child: { id: "local-terminal", kind: "terminal", processId: "process",
    parentId: "nested-thread", parentTurnId: null, rootTurnId: null, status: "in_progress", title: "Process" } });
  await vi.waitFor(async () => {
    const terminals = (await client.request("activeWork.list", {})).filter(row => row.kind === "terminal");
    expect(terminals).toMatchObject([{ nativeId: "process", ownerId: "nested-thread", sessionId }]);
  });
});

it("rejects Active work Stop when the team member's native turn advances before its view", async () => {
  const harness = new FakeHarness(), { client, server } = await start(tempDir("mgr-active-work-member-turn-"), harness);
  server.teams.stopClock();
  const project = await client.request("project.add", { path: tempDir("mgr-active-work-member-folder-") });
  const team = await client.request("team.create", { projectId: project.id, goal: "Discuss the work",
    agents: ["Mira", "Theo"].map(displayName => ({ harness: "fake", displayName })) });
  const sessionId = team.members[0]!.sessionId;
  await client.request("session.send", { sessionId, input: text("hang") });
  const live = harness.sessions[0]!;
  const [row] = await client.request("activeWork.list", {});
  expect(row).toMatchObject({ sessionId, stop: true });
  const stopped = vi.fn();
  const interrupt = vi.spyOn(live as HarnessSession, "interrupt").mockImplementation(async (_byUser, expectedTurnId) => {
    if (expectedTurnId && expectedTurnId !== "t2") throw new ConflictError("This job changed. Refresh and select it again.");
    stopped("t2");
  });
  await expect(client.request("activeWork.stop", { id: row!.id, selection: row!.selection })).rejects.toMatchObject({
    code: ErrorCode.Conflict, message: "This job changed. Refresh and select it again.",
  });
  expect(interrupt).toHaveBeenCalledExactlyOnceWith(true, "t1", undefined);
  expect(stopped).not.toHaveBeenCalled();
});

it("offers the selected composer command's output and stop in Active work", async () => {
  const { client } = await start(tempDir("mgr-active-work-shell-"));
  const { id: sessionId } = await client.request("session.create", { harness: "fake", draft: {} });
  let finish!: () => void;
  const done = new Promise<{ output: string; exitCode: number | null; stopped: boolean }>(resolve => {
    finish = () => resolve({ output: "Selected command output", exitCode: null, stopped: true });
  });
  const run = vi.spyOn(LocalTerminalProcesses.prototype, "run").mockReturnValueOnce({
    done, stop: finish, output: () => "Selected command output",
  });
  cleanups.push(() => { run.mockRestore(); finish(); });
  await client.request("terminal.command.run", { sessionId, command: "example" });
  const [row] = await client.request("activeWork.list", {});
  expect(row).toMatchObject({ sessionId, kind: "terminal", logs: true, stop: true });
  expect(row?.attach).toBeFalsy();
  const ref = { id: row!.id, selection: row!.selection };
  await expect(client.request("activeWork.attach", ref)).rejects.toThrow("Attach is unavailable");
  await expect(client.request("activeWork.logs", ref)).resolves.toEqual({ text: "Selected command output" });
  await client.request("activeWork.stop", ref);
  await vi.waitFor(async () => expect(await client.request("activeWork.list", {})).toEqual([]));
});

function tempDir(prefix: string) {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  folders.push(d);
  return d;
}

async function start(dataDir: string, harness = new FakeHarness(), logger?: Logger, other: Harness[] = []) {
  const toolServers = { forSession: () => [{ kind: "sdk" as const, name: "terret", instance: {} }] };
  const server = new TerretServer({ dataDir, harnesses: [harness, ...other], toolServers, logger });
  await server.start();
  const client = new TerretClient({ url: `ws://127.0.0.1:${server.port}`, token: server.token, client: { kind: "test", name: "t" } });
  const hello = await client.connect();
  const stop = async () => {
    client.close();
    await stopTestServer(server, dataDir);
  };
  cleanups.push(stop);
  return { server, client, harness, stop, hello };
}

const text = (t: string): UserInput => [{ type: "text", text: t }];

it("deduplicates the active local chat and its child, keeps native actions, and checks attach trust", async () => {
  const outside = tempDir("mgr-active-work-external-");
  const stopNative = vi.fn(async () => {}), stopChild = vi.fn(async () => {});
  const harness = Object.assign(new FakeHarness("claude"), {
    activeWork: () => ({ list: async () => [
      { kind: "session" as const, nativeId: "native-1", title: "CLI duplicate", cwd: outside, status: "busy", working: true },
      { kind: "session" as const, nativeId: "outside", title: "External", cwd: outside, status: "blocked", working: false,
        attach: true, logs: true, stop: true },
    ],
    attach: () => ({ executable: process.execPath, args: [] }),
    logs: async () => "Native output",
    stop: stopNative }),
  });
  const { client } = await start(tempDir("mgr-active-work-data-"), harness);
  const project = await client.request("project.add", { path: tempDir("mgr-active-work-project-") });
  const { id: sessionId } = await client.request("session.create", { projectId: project.id, harness: "claude", draft: {} });
  const live = Object.assign(harness.sessions[0]!, { stopChild });
  await client.request("session.send", { sessionId, input: text("hang") });
  live.channel.push({ type: "child.updated", child: { kind: "task", id: "tool", taskId: "task", stopId: "task",
    parentId: "native-1", ownerNativeId: "native-1", parentTurnId: "t1", rootTurnId: "t1", status: "in_progress", title: "Check",
    subagent: { harness: "claude" } } });
  await vi.waitFor(async () => expect((await client.request("activeWork.list", {})).map(row => row.kind).sort())
    .toEqual(["session", "session", "subagent"]));
  const rows = await client.request("activeWork.list", {});
  const external = rows.find(row => row.nativeId === "outside")!;
  const child = rows.find(row => row.nativeId === "task")!;
  const externalRef = { id: external.id, selection: external.selection };
  const childRef = { id: child.id, selection: child.selection };
  const local = rows.filter(row => row.nativeId === "native-1");
  expect(local).toHaveLength(1);
  expect(local[0]).toMatchObject({ sessionId, harness: "claude", stop: true });
  expect(external.needsTrust).toBe(true);
  await expect(client.request("activeWork.attach", externalRef)).rejects.toThrow("Trust and add");
  await expect(client.request("activeWork.attach", childRef)).resolves.toEqual({ sessionId, childId: "tool" });
  await expect(client.request("activeWork.logs", externalRef)).resolves.toEqual({ text: "Native output" });
  await client.request("activeWork.stop", childRef);
  await client.request("activeWork.stop", externalRef);
  expect(stopChild).toHaveBeenCalledExactlyOnceWith("tool", "task");
  expect(stopNative).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ nativeId: "outside" }), expect.any(String));
});

it.each(["claude", "codex"] as const)("%s applies folders to the same idle conversation and hands off the full plan", async id => {
  const harness = new FakeHarness(id);
  harness.capabilities.planMode = true;
  const { client } = await start(tempDir("mgr-workspace-data-"), harness);
  const parent = await deliveryRepo();
  const ceiling = join(parent, "fixtures");
  const cwd = join(ceiling, "original"), next = join(ceiling, "next"), extra = join(ceiling, "extra");
  for (const path of [cwd, next, extra]) mkdirSync(path, { recursive: true });
  const priorCeiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = ceiling;
  cleanups.push(() => {
    if (priorCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = priorCeiling;
  });
  expect(await git(cwd, ["rev-parse", "--show-toplevel"], { allowFail: true })).toBe("");
  const project = await client.request("project.add", { path: cwd });
  const session = await client.request("session.create", { projectId: project.id, harness: id, draft: { planMode: true } });
  const sessionId = session.id;
  const original = await client.request("session.workspace", { sessionId });
  for (const folders of [{ cwd: next, extraRoots: [] }, { cwd, extraRoots: [extra] }]) {
    await expect(client.request("session.workspace", { sessionId, folders: { ...folders, version: original.version } }))
      .rejects.toThrow("Trust and add");
  }
  expect(harness.sessions).toHaveLength(1);
  await client.request("project.add", { path: next, pin: false });
  await client.request("project.add", { path: extra, pin: false });
  const applied = await client.request("session.workspace", { sessionId, folders: { cwd: next, extraRoots: [extra, extra], version: original.version } });
  expect(applied).toMatchObject({ cwd: next, extraRoots: [extra] });
  expect(harness.resumed.at(-1)?.nativeId).toBe(harness.sessions[0]!.nativeId);
  expect(harness.sessions[0]!.closed).toBe(true);
  const resume = harness.resumeSession.bind(harness);
  vi.spyOn(harness, "resumeSession").mockImplementationOnce(async (handle, config) => {
    const live = await resume(handle, config);
    vi.spyOn(live, "readWorkspace").mockRejectedValueOnce(new Error("CLI did not confirm folders"));
    return live;
  });
  await expect(client.request("session.workspace", { sessionId, folders: { cwd, extraRoots: [], version: applied.version } })).rejects.toThrow("did not confirm folders");
  await expect(client.request("session.workspace", { sessionId })).resolves.toMatchObject({ cwd: next, extraRoots: [extra] });
  const removed = await client.request("session.workspace", { sessionId, folders: { cwd: next, extraRoots: [], version: applied.version } });
  expect(removed.extraRoots).toEqual([]);
  await expect(client.request("session.workspace", { sessionId, folders: { cwd: next, extraRoots: [extra], version: applied.version } }))
    .rejects.toThrow("Workspace folders changed");
  await client.request("session.workspace", { sessionId, folders: { cwd: next, extraRoots: [extra], version: removed.version } });
  const plan = "# Plan\n\n1. Update the first file.\n2. Test the change.";
  const { session: child } = await client.request("session.implementPlan", { sessionId, plan });
  expect(child).toMatchObject({ harness: id, projectId: project.id, cwd: next, settings: { planMode: false, extraRoots: [extra] } });
  expect(child.id).not.toBe(sessionId);
  expect(harness.sessions.at(-1)!.sent[0]).toEqual(text("Implement the following plan.\n\n" + plan));
});

it("holds a Claude plan until the exact implementation permission change is confirmed", async () => {
  const harness = new FakeHarness("claude");
  harness.capabilities.planMode = true;
  const { client } = await start(tempDir("mgr-workspace-data-"), harness);
  const cwd = tempDir("mgr-workspace-plan-");
  const project = await client.request("project.add", { path: cwd });
  const launch = { harness: "claude", disallowedTools: ["Bash"], settingSources: ["project"] } as const;
  const { id: sessionId } = await client.request("session.create", {
    projectId: project.id, harness: "claude", draft: { mode: "acceptEdits", planMode: true, launch: { ...launch, settingSources: ["project"], disallowedTools: ["Bash"] } },
  });
  const source = harness.sessions[0]!;
  vi.spyOn(source, "settings").mockReturnValue({ ...source.settings(), permissionReport: { mode: "plan", label: "Plan" } });
  const { session, confirmation } = await client.request("session.implementPlan", { sessionId, plan: "# The plan" });
  expect(session).toMatchObject({ cwd, settings: { mode: "acceptEdits", planMode: false, launch } });
  expect(confirmation?.differences).toEqual(["Permissions change from Plan to acceptEdits."]);
  const child = harness.sessions.at(-1)!;
  expect(child.sent).toEqual([]);
  await expect(client.request("session.confirmPlanHandoff", { sessionId: session.id, confirmationId: "wrong" })).rejects.toThrow("expired");
  await client.request("session.confirmPlanHandoff", { sessionId: session.id, confirmationId: confirmation!.id });
  expect(child.sent).toEqual([text("Implement the following plan.\n\n# The plan")]);
  await expect(client.request("session.confirmPlanHandoff", { sessionId: session.id, confirmationId: confirmation!.id })).rejects.toThrow("expired");
});

it("restores Codex's previous empty workspace grant on the next resume after a refused edit", async () => {
  const harness = new FakeHarness("codex");
  const { client } = await start(tempDir("mgr-workspace-data-"), harness);
  const extra = tempDir("mgr-workspace-extra-");
  const { id: sessionId, cwd } = await client.request("session.create", { harness: "codex", draft: {} });
  await client.request("project.add", { path: extra, pin: false });
  const { version } = await client.request("session.workspace", { sessionId });
  const resume = harness.resumeSession.bind(harness);
  const resumed = vi.spyOn(harness, "resumeSession").mockImplementationOnce(async (handle, config) => {
    const live = await resume(handle, config);
    vi.spyOn(live, "readWorkspace").mockRejectedValueOnce(new Error("Unconfirmed workspace"));
    return live;
  });
  await expect(client.request("session.workspace", { sessionId, folders: { cwd, extraRoots: [extra], version } }))
    .rejects.toThrow("Unconfirmed workspace");
  await client.request("session.send", { sessionId, input: text("Read here") });
  expect(resumed.mock.lastCall?.[1].folders).toEqual({ cwd, extraRoots: [] });
});

it("moves a moved Claude chat's native fork from the original transcript folder", async () => {
  const harness = new FakeHarness("claude");
  const config = tempDir("mgr-workspace-transcripts-");
  vi.stubEnv("CLAUDE_CONFIG_DIR", config);
  cleanups.push(() => vi.unstubAllEnvs());
  const { client } = await start(tempDir("mgr-workspace-data-"), harness);
  const next = tempDir("mgr-workspace-next-");
  await client.request("project.add", { path: next, pin: false });
  const parent = await client.request("session.create", { harness: "claude", draft: { mode: "default" }, input: text("First") });
  const sessionId = parent.id;
  const { version } = await client.request("session.workspace", { sessionId });
  await client.request("session.workspace", { sessionId, folders: { cwd: next, extraRoots: [], version } });
  const live = harness.sessions.at(-1)!;
  const nativeId = live.nativeId + "-fork";
  vi.spyOn(live, "fork").mockImplementationOnce(async () => {
    const dir = join(config, "projects", claudeProjectName(parent.cwd));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, nativeId + ".jsonl"), "forked transcript");
    return { harness: "claude", nativeId, cwd: next };
  });
  const fork = await client.request("session.fork", { sessionId });
  expect(fork.nativeId).toBe(nativeId);
  expect(fork.settings.transcriptCwd).toBeUndefined();
  expect(readFileSync(join(config, "projects", claudeProjectName(fork.cwd), nativeId + ".jsonl"), "utf8")).toBe("forked transcript");
});

it("counts a worktree subfolder and an extra-root grant as live users before removal", async () => {
  const harness = new FakeHarness("codex");
  const { client } = await start(tempDir("mgr-workspace-data-"), harness);
  const cwd = tempDir("mgr-workspace-worktree-");
  await git(cwd, ["init", "-qb", "main"]);
  await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "seed"]);
  const project = await client.request("project.add", { path: cwd });
  const owner = await client.request("session.create", { projectId: project.id, harness: "codex", draft: {}, workspace: "worktree" });
  const nested = join(owner.cwd, "nested");
  mkdirSync(nested);
  for (const folders of [{ cwd: nested, extraRoots: [] }, { cwd, extraRoots: [owner.cwd] }]) {
    const { id: sessionId } = await client.request("session.create", { projectId: project.id, harness: "codex", draft: {}, workspace: "local" });
    const { version } = await client.request("session.workspace", { sessionId });
    await client.request("session.workspace", { sessionId, folders: { ...folders, version } });
  }
  expect(await client.request("session.worktreeRemoval", { sessionId: owner.id })).toMatchObject({ users: 2 });
  await expect(client.request("session.archive", { sessionId: owner.id, archived: true, removeWorktree: true }))
    .rejects.toThrow("2 other sessions use this worktree");
});

it("resets a former Codex member's task grant to the verified solo workspace", async () => {
  const data = tempDir("mgr-former-member-");
  const projectPath = tempDir("mgr-team-project-"), cwd = tempDir("mgr-solo-cwd-"), extra = tempDir("mgr-solo-extra-");
  const { client, harness } = await start(data, new FakeHarness("codex"));
  await client.request("settings.set", { integrations: { enabled: true } });
  const project = await client.request("project.add", { path: projectPath });
  const team = await client.request("team.create", { projectId: project.id, goal: "Review", agents: [{ harness: "codex", displayName: "Mira" }] });
  const sessionId = team.members[0]!.sessionId;
  const store = Store.open(join(data, "state.sqlite3")), repos = new Repos(store);
  cleanups.push(() => store.close());
  repos.sessionSettings.setTaskGrant(sessionId, true);
  await client.request("team.removeMember", { teamId: team.id, sessionId });
  await client.request("project.add", { path: cwd, pin: false });
  await client.request("project.add", { path: extra, pin: false });
  const { version } = await client.request("session.workspace", { sessionId });
  const resume = vi.spyOn(harness, "resumeSession");
  const create = vi.spyOn(harness, "createSession");
  await client.request("session.workspace", { sessionId, folders: { cwd, extraRoots: [extra], version } });
  const reset = (resume.mock.lastCall?.[1] ?? create.mock.lastCall?.[0])?.taskWorkspace;
  expect(reset?.current()).toEqual([cwd, extra]);
  reset?.applied([cwd, extra]);
  expect(repos.sessionSettings.hadTaskGrant(sessionId)).toBe(false);
  expect(reset?.current()).toBeUndefined();
});

async function deliveryRepo() {
  const cwd = tempDir("mgr-delivery-project-");
  await git(cwd, ["init", "-q", "-b", "main"]);
  for (const file of ["one.txt", "two.txt"]) writeFileSync(join(cwd, file), "base\n");
  await git(cwd, ["add", "."]);
  await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-qm", "initial"]);
  return cwd;
}

function checkoutBytes(cwd: string) {
  return readdirSync(cwd, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => [join(entry.parentPath, entry.name), readFileSync(join(entry.parentPath, entry.name))] as const)
    .sort(([a], [b]) => a.localeCompare(b));
}

it("opens Changes without touching the checkout", async () => {
  const cwd = await deliveryRepo();
  const { client } = await start(tempDir("mgr-changes-data-"), new FakeHarness("codex"));
  const project = await client.request("project.add", { path: cwd });
  const session = await client.request("session.create", { projectId: project.id, harness: "codex", draft: {} });
  const ref = { sessionId: session.id };
  writeFileSync(join(cwd, "one.txt"), "dirty file with fresh bytes\n");
  writeFileSync(join(cwd, "untracked.txt"), "untracked bytes");
  const before = checkoutBytes(cwd);
  // These are the requests fired when the Changes panel opens with no turn selected.
  await Promise.all([
    client.request("diff.bases", ref),
    client.request("diff.workingTree", { ...ref, target: { kind: "uncommitted" } }),
  ]);
  expect(checkoutBytes(cwd)).toEqual(before);
});

it.each(["claude", "codex"] as const)("submits /init to %s as a normal session turn", async id => {
  const cwd = tempDir("configuration-init-"), { client, harness } = await start(tempDir("configuration-init-data-"), new FakeHarness(id));
  const project = await client.request("project.add", { path: cwd });
  const { id: sessionId } = await client.request("session.create", { harness: id, projectId: project.id, draft: {} });
  expect(await client.request("session.send", { sessionId, input: text("/init") })).toMatchObject({ turnId: "t1" });
  expect(harness.sessions[0]!.sent).toEqual([text("/init")]);
  expect(existsSync(join(cwd, id === "claude" ? "CLAUDE.md" : "AGENTS.md"))).toBe(false);
});

it.each(["claude", "codex"] as const)("%s lists and reveals dormant hooks without starting or resuming a session", async id => {
  const cwd = tempDir("configuration-hook-folder-");
  const hooks = vi.fn(async () => ({ rows: [], scopes: [], events: [], types: [], notices: [], runs: [] }));
  const revealHook = vi.fn(async () => ({ review: ["echo private-value"], proof: "shown" }));
  // A saved entry can exist without a live query after the server restarts.
  const target = tempDir("configuration-hook-restart-");
  const initial = await start(target, new FakeHarness(id));
  const savedProject = await initial.client.request("project.add", { path: cwd });
  const saved = await initial.client.request("session.create", { harness: id, projectId: savedProject.id, draft: {} });
  await initial.stop();
  cleanups.pop();
  const dormant = Object.assign(new FakeHarness(id), { configuration: { hooks, revealHook } });
  const restored = await start(target, dormant);
  const context = { harness: id, sessionId: saved.id };
  const reveal = { id: "hook", version: "current", confirmed: true } as const;
  expect(await restored.client.request("hooks.list", context)).toMatchObject({ rows: [] });
  expect(hooks).toHaveBeenCalledWith(cwd);
  await expect(restored.server.router.dispatch("hooks.reveal", { ...context, reveal: { ...reveal, confirmed: false } }, { clientId: "test" }))
    .rejects.toThrow("Invalid params");
  expect(revealHook).not.toHaveBeenCalled();
  await expect(restored.client.request("hooks.reveal", { ...context, reveal })).resolves.toEqual({ review: ["echo private-value"], proof: "shown" });
  expect(revealHook).toHaveBeenCalledWith(cwd, reveal);
  expect(dormant.sessions).toHaveLength(0);
});

it.each(["claude", "codex"] as const)("%s refuses a commit while its turn is running", async harness => {
  const { sessions, project, sdk, rpc } = harnessFixture();
  const session = await sessionOpsCreation.create(sessions, project.id, harness, draft);
  const { turnId } = await sessionOpsInput.send(sessions, session.id, text("work"));
  await expect(checkpoints.commitReviewedFiles(sessions, session.id, ["file.ts"], "Reviewed", { branch: "main", head: null })).rejects.toThrow(/Stop the running turn/);
  if (harness === "claude") sdk.last().emit(result());
  else rpc.notify("turn/completed", { threadId: session.nativeId, turn: turn(turnId!, "completed") });
});

it.each(["claude", "codex"] as const)("%s excludes a delayed native review and a held commit hook in both orders", async harness => {
  const cwd = tempDir("mgr-review-race-");
  await git(cwd, ["init", "-q", "-b", "main"]);
  await git(cwd, ["config", "user.name", "Reviewer"]);
  await git(cwd, ["config", "user.email", "r@example.test"]);
  const { sessions, project, claude, codex } = harnessFixture(cwd);
  const create = vi.spyOn(harness === "claude" ? claude : codex, "createSession");
  const { id } = await sessionOpsCreation.create(sessions, project.id, harness, draft);
  const live = await create.mock.results.at(-1)!.value;
  let rejectStart!: (reason: Error) => void;
  const gate = new Promise<never>((_resolve, reject) => { rejectStart = reject; });
  const adapter = vi.spyOn(live!, "review").mockReturnValueOnce(gate);
  const review = () => sessionReview.review(sessions, id, harness === "claude"
    ? { harness, effort: "low", target: { type: "currentDiff" } }
    : { harness, target: { type: "uncommittedChanges" } });
  const commit = () => checkpoints.commitReviewedFiles(sessions, id, ["file.ts"], "Reviewed", { branch: "main", head: null });
  writeFileSync(join(cwd, "file.ts"), "reviewed\n");
  const started = review();
  try {
    await vi.waitFor(() => expect(adapter).toHaveBeenCalledOnce(), { timeout: 5000 });
    await expect(commit()).rejects.toThrow(/Wait for the current turn/);
  } finally {
    rejectStart(new Error("Native review unavailable"));
    await expect(started).rejects.toThrow("Native review unavailable");
  }
  const hooks = join(cwd, ".git", "hooks");
  await git(cwd, ["config", "core.hooksPath", hooks]);
  writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\ntouch .git/hook-entered\nwhile test ! -e .git/hook-release; do sleep 0.1; done\n", { mode: 0o755 });
  const committing = commit();
  try {
    await vi.waitFor(() => expect(existsSync(join(cwd, ".git", "hook-entered"))).toBe(true), { timeout: 5000 });
    await expect(review()).rejects.toThrow();
    expect(adapter).toHaveBeenCalledOnce();
  } finally {
    writeFileSync(join(cwd, ".git", "hook-release"), "");
    await committing;
  }
});

it("returns scoped selections with the displayed diff and removes commit eligibility on detach", async () => {
  const { client } = await start(tempDir("mgr-files-scope-server-"));
  const cwd = tempDir("mgr-files-scope-"), sub = join(cwd, "sub");
  mkdirSync(sub);
  await git(cwd, ["init", "-q", "-b", "main"]);
  writeFileSync(join(sub, "assumed.ts"), "tracked");
  await git(cwd, ["add", "."]);
  await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "initial"]);
  await git(cwd, ["update-index", "--assume-unchanged", "sub/assumed.ts"]);
  writeFileSync(join(sub, "assumed.ts"), "changed on disk");
  writeFileSync(join(sub, "inside.ts"), "inside");
  writeFileSync(join(cwd, "outside.ts"), "outside");
  const project = await client.request("project.add", { path: sub });
  const session = await client.request("session.create", { projectId: project.id, harness: "fake", draft: {} });
  const params = { sessionId: session.id };
  const diff = await client.request("diff.workingTree", { ...params, target: { kind: "uncommitted" } });
  expect(diff.files).toHaveLength(3);
  expect(diff.commitSelection).toEqual({ branch: "main", head: (await git(cwd, ["rev-parse", "HEAD"])).trim(), paths: [join(sub, "inside.ts")] });
  await git(cwd, ["checkout", "--detach"]);
  expect((await client.request("diff.workingTree", { ...params, target: { kind: "uncommitted" } })).commitSelection).toBeUndefined();
  expect((await client.request("diff.bases", params))?.checkedOut).toBe(false);
});

it("remembers the editor and manual executable independently across a server restart", async () => {
  const root = tempDir("mgr-preferred-editor-");
  const first = await start(root);
  await first.client.request("settings.set", { editor: { preferred: "Cursor" } });
  const executable = join(root, "editor.exe");
  writeFileSync(executable, "");
  await first.client.request("settings.set", { editor: { executable } });
  await expect(first.client.request("settings.set", { editor: { executable: "unknown.cmd" } })).rejects.toThrow(/executable/);
  await first.stop();
  const second = await start(root);
  expect(second.hello.settings.editor).toEqual({ preferred: "Cursor", executable });
});

it("excludes registered projects, worktrees, extra roots and child folders from automatic editor discovery", async () => {
  const data = tempDir("mgr-editor-discovery-");
  const { client, harness } = await start(data, new FakeHarness("codex"));
  const other = tempDir("mgr-editor-other-project-"), current = tempDir("mgr-editor-current-project-");
  const extra = tempDir("mgr-editor-extra-"), child = tempDir("mgr-editor-child-");
  const worktree = join(data, "worktrees", "project", "checkout");
  const trusted = tempDir("mgr-editor-install-");
  const exe = "aqua64.exe";
  for (const dir of [other, current, worktree, extra, child, trusted]) {
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(join(dir, "bin", exe), "");
  }
  await client.request("project.add", { path: other });
  const project = await client.request("project.add", { path: current });
  const { id } = await client.request("session.create", { projectId: project.id, harness: harness.id, draft: {} });
  const extraProject = await client.request("project.add", { path: extra, pin: false });
  const { version } = await client.request("session.workspace", { sessionId: id });
  await client.request("session.workspace", { sessionId: id, folders: { cwd: current, extraRoots: [extra], version } });
  await client.request("project.delete", { projectId: extraProject.id, confirmedTeamIds: [] });
  const live = harness.sessions.at(-1)!;
  live.channel.push({ type: "child.updated", child: {
    id: "editor-child", kind: "thread", parentId: live.nativeId, parentTurnId: null, rootTurnId: null, title: "Child", status: "completed", cwd: child,
  } });
  await vi.waitFor(async () => expect((await client.request("session.subscribe", { sessionId: id })).view.children).toHaveLength(1));
  const path = [other, current, worktree, extra, child, trusted].map(dir => join(dir, "bin")).join(delimiter);
  vi.stubEnv("PATH", path);
  vi.stubEnv("ProgramFiles", "");
  vi.stubEnv("ProgramFiles(x86)", "");
  vi.stubEnv("LOCALAPPDATA", "");
  let receiptRoot: string | undefined;
  const launch = vi.spyOn(editors, "waitForComposerEditor").mockImplementation(async (file, _settings, env, folders) => {
    receiptRoot = dirname(dirname(file));
    expect(editors.probeEditors(env, folders).find(editor => editor.label === "Aqua")?.path)
      .toBe(join(trusted, "bin", exe));
  });
  const open = vi.spyOn(editors, "openInEditor").mockImplementation(async (dir, _path, _line, _settings, folders) => {
    expect(dir).toBe(child);
    expect(editors.probeEditors(process.env, folders).find(editor => editor.label === "Aqua")?.path).toBe(join(trusted, "bin", exe));
  });
  onTestFinished(() => {
    if (receiptRoot) rmSync(receiptRoot, { recursive: true, force: true });
  });
  try {
    expect((await client.request("editors.list", {})).find(editor => editor.label === "Aqua")?.path)
      .toBe(join(trusted, "bin", exe));
    for (const draftId of [id, "new"]) {
      await expect(client.request("editors.compose", { id: draftId, text: "Draft" })).resolves.toBeNull();
    }
    expect(launch).toHaveBeenCalledTimes(2);
    await client.request("files.openInEditor", { sessionId: id, childId: "editor-child", path: "bin/" + exe });
    expect(open).toHaveBeenCalledTimes(1);
  } finally { launch.mockRestore(); open.mockRestore(); vi.unstubAllEnvs(); }
});

it("retires a saved editor receipt and an outstanding edit when their sessions are deleted", async () => {
  const { client } = await start(tempDir("mgr-editor-delete-"));
  const create = () => client.request("session.create", { projectId: null, harness: "fake", draft: {} });
  const saved = await create(), pending = await create();
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const files: string[] = [];
  const launch = vi.spyOn(editors, "waitForComposerEditor").mockImplementation(async file => {
    files.push(file);
    if (files.length === 2) await wait;
    writeFileSync(file, "Edited");
  });
  onTestFinished(() => {
    if (files.length) rmSync(dirname(dirname(files[0]!)), { recursive: true, force: true });
  });
  try {
    await expect(client.request("editors.compose", { id: saved.id, text: "Draft" })).resolves.toMatchObject({ text: "Edited" });
    const root = dirname(dirname(files[0]!));
    expect(readdirSync(root)).toEqual([expect.stringMatching(/\.json$/)]);
    const editing = client.request("editors.compose", { id: pending.id, text: "Draft" });
    try {
      await vi.waitFor(() => expect(files).toHaveLength(2));
      for (const { id } of [saved, pending]) {
        await client.request("session.delete", { sessionId: id });
        expect(await client.request("editors.composeStatus", { id })).toBeNull();
      }
    } finally { release(); }
    await expect(editing).resolves.toBeNull();
    expect(readdirSync(root)).toEqual([]);
  } finally { launch.mockRestore(); }
});

it("reads and commits the session worktree even when the main checkout has the same file", async () => {
  const { client } = await start(tempDir("mgr-files-server-"));
  const cwd = tempDir("mgr-files-project-");
  await git(cwd, ["init", "-q", "-b", "main"]);
  await git(cwd, ["config", "user.name", "Reviewer"]);
  await git(cwd, ["config", "user.email", "review@example.test"]);
  writeFileSync(join(cwd, "a.ts"), "main");
  await git(cwd, ["add", "a.ts"]);
  await git(cwd, ["commit", "-qm", "initial"]);
  const project = await client.request("project.add", { path: cwd });
  const session = await client.request("session.create", { projectId: project.id, harness: "fake", workspace: "worktree", draft: {} });
  writeFileSync(join(session.cwd, "a.ts"), "worktree");
  const projectRoot = { projectId: project.id };
  expect((await client.request("files.read", { ...projectRoot, path: "a.ts" })).lines).toEqual(["main"]);
  expect((await client.request("files.list", { root: projectRoot })).entries).toContainEqual({ path: "a.ts", directory: false });
  expect((await client.request("git.status", { sessionId: session.id }))?.branch).toEqual(session.worktree?.branch);
  const params = { sessionId: session.id, path: "a.ts", line: 1 };
  expect((await client.request("files.read", params)).lines).toEqual(["worktree"]);
  await expect(client.request("files.openInEditor", { ...params, path: join(cwd, "a.ts") })).rejects.toThrow(/outside/);
  const { commitSelection } = await client.request("diff.workingTree", { sessionId: session.id, target: { kind: "uncommitted" } });
  const { commit } = await client.request("diff.commitFiles", { sessionId: session.id, message: "Reviewed", paths: ["a.ts"], base: commitSelection! });
  expect((await client.request("diff.commit", { sessionId: session.id, commit })).files[0]?.diff).toContain("+worktree");
  expect(await git(cwd, ["show", "HEAD:a.ts"])).toBe("main");
});

it("keeps prompts per CLI across restarts and removes a deleted conversation's unique prompts", async () => {
  const dir = tempDir("mgr-prompt-history-");
  const open = () => start(dir, new FakeHarness("claude"), undefined, [new FakeHarness("codex")]);
  const first = await open();
  const create = (harness: string) => first.client.request("session.create", { projectId: null, harness, draft: {} });
  const [claude, duplicate, codex] = [await create("claude"), await create("claude"), await create("codex")];
  const prompt = { text: "/plan @notes", mentions: { notes: "C:/notes" }, commandIntent: { prefix: "/plan", source: "literal" as const } };
  const surviving = { ...prompt, mentions: { notes: "C:/earlier" } };
  await first.client.request("promptHistory.record", { sessionId: duplicate.id, prompt: surviving });
  for (const text of [prompt.text, "Review", prompt.text, "   "])
    await first.client.request("promptHistory.record", { sessionId: claude.id, prompt: { ...prompt, text } });
  await first.client.request("promptHistory.record", { sessionId: codex.id, prompt: { text: "Codex prompt", mentions: {} } });
  await first.stop();
  const { client } = await open();
  expect(await client.request("promptHistory.list", { harness: "claude" })).toEqual([prompt, { ...prompt, text: "Review" }]);
  expect(await client.request("promptHistory.list", { harness: "codex" })).toEqual([{ text: "Codex prompt", mentions: {} }]);
  await client.request("session.delete", { sessionId: claude.id });
  expect(await client.request("promptHistory.list", { harness: "claude" })).toEqual([surviving]);
  await client.request("session.delete", { sessionId: duplicate.id });
  expect(await client.request("promptHistory.list", { harness: "claude" })).toEqual([]);
});

it.each(["claude", "codex"] as const)("copies and exports %s history without loading transcript pages", async id => {
  const recap = vi.fn<NonNullable<Harness["recap"]>>(async () => ({ summary: "A short recap" }));
  const sideQuestion = vi.fn<NonNullable<Harness["sideQuestion"]>>(async () => "A side answer");
  const harness = Object.assign(new FakeHarness(id), { recap, sideQuestion, conversationExport: id === "claude" ? "text" as const : "markdown" as const });
  const { client } = await start(tempDir("mgr-conversation-export-"), harness);
  const session = await client.request("session.create", { projectId: null, harness: id, draft: {} });
  const sessionId = session.id;
  await client.request("session.send", { sessionId, input: text("check the first prompt") });
  await vi.waitFor(async () => expect(await client.request("session.copyReply", { sessionId })).toBe("echo: check the first prompt"));
  await client.request("session.send", { sessionId, input: text("latest reply") });
  await vi.waitFor(async () => expect(await client.request("session.copyReply", { sessionId })).toBe("echo: latest reply"));
  const native = await client.request("session.export", { sessionId });
  expect(native.format).toBe(harness.conversationExport);
  expect(native.content).toContain("check the first prompt");
  expect(native.content).toContain("echo: latest reply");
  const markdown = await client.request("session.export", { sessionId, markdown: true });
  expect(markdown.content).toContain("## User\n\ncheck the first prompt");
  expect(markdown.content).toContain("## Assistant\n\necho: latest reply");
  expect(await client.request("session.recap", { sessionId })).toEqual({ summary: "A short recap" });
  expect(recap).toHaveBeenCalledOnce();
  expect(await client.request("session.sideQuestion", { sessionId, question: "Why?" })).toBe("A side answer");
  const { view } = await client.request("session.subscribe", { sessionId });
  const prompts = view.items.flatMap(item => item.kind === "user_message" ? [{ id: item.id, turnId: item.turnId }] : []);
  expect(prompts.map(prompt => prompt.turnId)).toEqual(["t1", "t2"]);
  expect(sideQuestion).toHaveBeenCalledWith(expect.objectContaining({ nativeId: "native-1" }), expect.anything(), "t2", "Why?",
    { mcpChoices: {}, prompts, replyItemId: "t2-a" });
  expect(harness.sessions[0]!.sent).toHaveLength(2);
});

it("exports Fabric authors and notices using the same attribution as recap", () => {
  const [notice, agent, unverified, context] = ([
    { kind: "notice", text: "Team closed" },
    { kind: "message", sender: "Alias", body: "Review complete", thread: "general", number: 4, fromUser: false },
    { kind: "message", sender: "You", body: "Another item", thread: "general", number: 5, fromUser: true },
    { kind: "context", text: "Private team instructions" },
  ] satisfies FabricItem[]).map(formatItem);
  const item = (id: string, text: string, origin?: "agent" | "fabric", sender?: string): Item => ({
    id, kind: "user_message", turnId: "t", status: "completed", startedAt: null, completedAt: null, input: [{ type: "text", text }], origin, sender,
  });
  const items = [item("notice", notice!, "fabric"), item("agent", agent!, "agent", "Mira"),
    item("unverified", unverified!, "fabric"), item("context", context!, "fabric")];
  for (const format of ["markdown", "text"] as const) {
    const output = exportConversation(items, format, "Codex", false);
    expect(output).toContain("Team notice");
    expect(output).toContain("Team closed");
    expect(output).toContain("Team message from Mira");
    expect(output).toContain("Review complete");
    expect(output).toContain("“You” (unverified)");
    expect(output).not.toMatch(/\[Team|Alias|## User|Private team instructions/);
  }
  const attribution = recapAttribution(items);
  expect(attribution).toContain('"sender":"Mira"');
  expect(attribution).toContain('"unverified":true');
  expect(attribution).not.toMatch(/\[Team|Alias|Review complete/);
  expect(exportConversation([item("literal", unverified!)], "markdown", "Codex", false))
    .toContain("## User\n\n[Team: You");
});

it("previews a sent attachment by message position and prepares a safe copy for opening", async () => {
  const root = tempDir("mgr-open-attachment-");
  const path = join(root, "notes.ps1");
  writeFileSync(path, "Read this as text.");
  const { client } = await start(root);
  const { id: sessionId } = await client.request("session.create", { projectId: null, harness: "fake", draft: {} });
  await client.request("session.send", { sessionId, input: [...text("See notes"),
    { type: "document", path, mediaType: "text/plain", name: "notes.ps1", size: 18 }] });
  const itemId = await vi.waitFor(async () => {
    const { view } = await client.request("session.subscribe", { sessionId });
    const prompt = view.items.find(item => item.kind === "user_message");
    expect(prompt).toBeDefined();
    return prompt!.id;
  });
  const params = { sessionId, itemId, part: 1 };
  await vi.waitFor(async () => expect(await client.request("session.attachment", params)).toMatchObject({ text: "Read this as text." }));
  const { openPath } = await client.request("session.attachment", { ...params, open: true });
  expect(openPath).toMatch(/open-[a-f0-9]{64}\.txt$/);
  expect(dirname(openPath!)).toBe(attachmentViewerCache(root));
  expect(readFileSync(openPath!, "utf8")).toBe("Read this as text.");
  await expect(client.request("session.attachment", { ...params, part: 0 })).rejects.toThrow(/no attachment/);
});

it("sends and opens the same managed attachment after the data folder moves", async () => {
  const parent = tempDir("mgr-moved-attachment-");
  const root = join(parent, "before"), moved = join(parent, "after");
  const first = await start(root);
  const path = newAttachmentId(".txt");
  const original = attachmentPath(root, path)!;
  mkdirSync(dirname(original), { recursive: true });
  writeFileSync(original, "Portable notes.");
  const input: UserInput = [{ type: "document", path, name: "Notes.txt", mediaType: "text/plain" }];
  await first.client.request("draft.save", { id: "new", fields: ["attachments"], draft: { text: "", mentions: {},
    attachments: [{ id: "notes", part: { type: "document", path, name: "Notes.txt", mediaType: "text/plain" } }] },
    attachmentEdits: [{ id: "notes", value: { id: "notes", part: { type: "document", path, name: "Notes.txt", mediaType: "text/plain" } } }] });
  await first.stop();
  renameSync(root, moved);
  const { client } = await start(moved);
  expect(await client.request("draft.list")).toMatchObject([{ draft: { attachments: [{ part: { path } }] } }]);
  const { id: sessionId } = await client.request("session.create", { projectId: null, harness: "fake", draft: {} });
  await client.request("session.send", { sessionId, input });
  const item = await vi.waitFor(async () => {
    const { view } = await client.request("session.subscribe", { sessionId });
    const item = view.items.find(item => item.kind === "user_message");
    expect(item).toMatchObject({ input });
    return item!;
  });
  expect(await client.request("session.attachment", { sessionId, itemId: item.id, part: 0 })).toMatchObject({ text: "Portable notes." });
});

it.each(["claude", "codex"])("moves an existing %s chat, keeps its project and resumes its native ID in the new folder", async harnessId => {
  const harness = Object.assign(new FakeHarness(harnessId), { nativeLocation: { locate: vi.fn(async () => {}), finish: vi.fn(async () => {}) } });
  const { client } = await start(tempDir("mgr-handoff-server-"), harness);
  const root = tempDir("mgr-handoff-project-");
  const sub = join(root, "app");
  mkdirSync(sub);
  await git(root, ["init", "-q", "-b", "main"]);
  writeFileSync(join(sub, "file.txt"), "base");
  await git(root, ["add", "."]);
  await git(root, ["-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-qm", "base"]);
  const checkout = join(tempDir("mgr-handoff-source-"), "linked");
  await addWorktree(root, checkout, "source");
  const source = join(checkout, "app");
  const project = await client.request("project.add", { path: source });
  const session = await client.request("session.create", { projectId: project.id, harness: harnessId, draft: {}, input: text("before handoff") });
  const id = { sessionId: session.id };
  writeFileSync(join(source, "file.txt"), "edited");
  const preview = await client.request("session.handoffPreview", id);
  const moved = await client.request("session.handoff", { ...id, fingerprint: preview.fingerprint, branch: "handoff", clean: true });
  expect(moved.cwd.endsWith("app")).toBe(true);
  expect(readFileSync(join(source, "file.txt"), "utf8")).toBe("base");
  expect(readFileSync(join(moved.cwd, "file.txt"), "utf8")).toBe("edited");
  const backup = moved.backup!;
  const backupRoot = join(root, ".git", "terret-handoff");
  expect(backup.path).toBe(join(backupRoot, backup.id));
  expect(readFileSync(join(backup.path, "saved-0"), "utf8")).toBe("edited");
  expect((await client.request("session.list")).find(s => s.id === id.sessionId)?.handoffBackups).toEqual([backup]);
  expect(await client.request("session.handoffBackupPath", { ...id, backupId: backup.id })).toEqual({ path: backup.path });
  await expect(client.request("session.handoffBackupPath", { sessionId: randomUUID(), backupId: backup.id })).rejects.toThrow(/unavailable/);
  const sibling = join(backupRoot, randomUUID());
  mkdirSync(sibling);
  writeFileSync(join(sibling, "saved-0"), "another backup");
  await client.request("session.handoffBackupDiscard", { ...id, backupId: backup.id });
  expect((await client.request("session.list")).find(s => s.id === id.sessionId)?.handoffBackups).toEqual([]);
  expect(existsSync(backup.path)).toBe(false);
  expect(readFileSync(join(sibling, "saved-0"), "utf8")).toBe("another backup");
  expect(readFileSync(join(moved.cwd, "file.txt"), "utf8")).toBe("edited");
  expect(await git(source, ["status", "--porcelain"])).toBe("");
  const handle = { cwd: source, harness: harnessId, nativeId: harness.sessions[0]!.nativeId };
  expect(harness.nativeLocation.locate).toHaveBeenCalledWith(handle, moved.cwd);
  await client.request("session.send", { ...id, input: text("continue") });
  expect(harness.resumed).toContainEqual({ ...handle, cwd: moved.cwd });
});

it("rejects handoff when a composer command starts during permission readback", async () => {
  const { client, project, harness } = await checkpointProject();
  Object.assign(harness, { nativeLocation: { locate: vi.fn(async () => {}) } });
  const session = await client.request("session.create", { projectId: project.id, harness: "fake", draft: {}, input: text("hello") });
  const sessionId = session.id;
  const { fingerprint } = await client.request("session.handoffPreview", { sessionId });
  const permission = gate(), read = gate();
  Object.assign(harness.sessions[0]!, { readPermission: async () => { read.resolve(); await permission.promise; return { mode: "ask", label: "Ask" }; } });
  const command = gate();
  const run = vi.spyOn(LocalTerminalProcesses.prototype, "run").mockReturnValueOnce({
    done: command.promise.then(() => ({ output: "", exitCode: 0, stopped: false })), stop: vi.fn(),
  });
  const moving = client.request("session.handoff", { sessionId, fingerprint, branch: "move", clean: true });
  const rejected = expect(moving).rejects.toThrow("Finish or stop the shell command");
  try {
    await Promise.race([read.promise, moving]);
    await client.request("terminal.command.run", { sessionId, command: "working" });
    permission.resolve();
    await rejected;
    expect(await client.request("session.list")).toMatchObject([{ id: sessionId, cwd: session.cwd, worktree: null }]);
  } finally {
    permission.resolve();
    command.resolve();
    run.mockRestore();
  }
});

it.each(["claude", "codex"] as const)("keeps the original %s checkout when its handoff changes permissions", async harnessId => {
  const cwd = await deliveryRepo();
  const harness = Object.assign(new FakeHarness(harnessId), { nativeLocation: { locate: vi.fn(async () => {}) } });
  const { client } = await start(tempDir("mgr-handoff-permissions-"), harness);
  const project = await client.request("project.add", { path: cwd });
  const session = await client.request("session.create", {
    projectId: project.id, harness: harnessId, draft: {}, input: text("Keep the current permissions"),
  });
  const source = harness.sessions[0]!;
  const policy = { mode: harnessId === "claude" ? "default" : "ask", label: "Ask" };
  vi.spyOn(source, "settings").mockReturnValue({ ...source.settings(), permissionReport: policy });
  const resume = harness.resumeSession.bind(harness);
  vi.spyOn(harness, "resumeSession").mockImplementationOnce(async (handle, config) => {
    const destination = await resume(handle, config);
    vi.spyOn(destination, "settings").mockReturnValue({ ...destination.settings(),
      permissionReport: { mode: "full-access", label: "Full access" } });
    return destination;
  });
  writeFileSync(join(cwd, "one.txt"), "uncommitted work");
  const params = { sessionId: session.id };
  const { fingerprint } = await client.request("session.handoffPreview", params);
  await expect(client.request("session.handoff", { ...params, fingerprint, branch: "move", clean: true }))
    .rejects.toThrow("The destination reports different permissions");
  expect(readFileSync(join(cwd, "one.txt"), "utf8")).toBe("uncommitted work");
  expect((await client.request("session.list")).find(row => row.id === session.id)).toMatchObject({ cwd, worktree: null });
  const destination = harness.sessions.at(-1)!;
  expect(destination).not.toBe(source);
  expect(destination.sent).toEqual([]);
  expect(destination.closed).toBe(true);
});

it.each(["pruned source", "missing storage", "replaced directory", "redirected parent"])("reopens a retained handoff after %s", async change => {
  const data = tempDir("mgr-retained-handoff-"), root = await deliveryRepo();
  const source = join(tempDir("mgr-linked-source-"), "linked");
  await addWorktree(root, source, "source");
  const first = await start(data, Object.assign(new FakeHarness(), { nativeLocation: { locate: async () => {} } }));
  const project = await first.client.request("project.add", { path: source });
  const { id: sessionId } = await first.client.request("session.create", { projectId: project.id, harness: "fake", draft: {} });
  writeFileSync(join(source, "one.txt"), "retained original");
  const preview = await first.client.request("session.handoffPreview", { sessionId });
  const moved = await first.client.request("session.handoff", { sessionId, fingerprint: preview.fingerprint, branch: "moved", clean: true });
  const backup = moved.backup!;
  const params = { sessionId, backupId: backup.id };
  await first.stop();
  const parent = dirname(backup.path);
  if (change === "pruned source") await git(root, ["worktree", "remove", source]);
  else if (change === "redirected parent") {
    const redirected = join(dirname(parent), "redirected");
    renameSync(parent, redirected);
    symlinkSync(redirected, parent, process.platform === "win32" ? "junction" : "dir");
  } else {
    renameSync(backup.path, backup.path + "-offline");
    if (change === "replaced directory") {
      mkdirSync(backup.path);
      writeFileSync(join(backup.path, "backup-id"), "foreign marker");
    }
  }
  const second = await start(data);
  const summary = async () => (await second.client.request("session.list")).find(s => s.id === sessionId);
  expect((await summary())?.handoffBackups).toEqual([backup]);
  const { view } = await second.client.request("session.subscribe", { sessionId });
  expect(view.items).toContainEqual(expect.objectContaining({ kind: "notice", id: backup.id, text: expect.stringContaining(backup.path) }));
  if (change === "pruned source") {
    expect(await second.client.request("session.handoffBackupPath", params)).toEqual({ path: backup.path });
    expect(readFileSync(join(backup.path, "saved-0"), "utf8")).toBe("retained original");
    await second.client.request("session.handoffBackupDiscard", params);
    expect((await summary())?.handoffBackups).toEqual([]);
  } else {
    for (const method of ["session.handoffBackupPath", "session.handoffBackupDiscard"] as const) {
      await expect(second.client.request(method, params)).rejects.toMatchObject({ message: expect.stringContaining(backup.path) });
    }
    expect((await summary())?.handoffBackups).toEqual([backup]);
    if (change === "replaced directory") expect(readFileSync(join(backup.path, "backup-id"), "utf8")).toBe("foreign marker");
    if (change === "redirected parent") expect(readFileSync(join(backup.path, "saved-0"), "utf8")).toBe("retained original");
  }
});

it("offers a handoff that keeps the original changes on another volume", async () => {
  const cwd = await deliveryRepo();
  const { client } = await start(tempDir("mgr-handoff-volume-"), Object.assign(new FakeHarness(), { nativeLocation: { locate: async () => {} } }));
  const project = await client.request("project.add", { path: cwd });
  const { id: sessionId } = await client.request("session.create", { projectId: project.id, harness: "fake", draft: {} });
  writeFileSync(join(cwd, "one.txt"), "kept on source volume");
  const volume = vi.spyOn(gitTools, "canRenameHandoffFiles").mockReturnValue(false);
  try {
    const preview = await client.request("session.handoffPreview", { sessionId });
    expect(preview.cleanupBlock).toBe("different-volume");
    const ref = { sessionId, branch: "new-branch", fingerprint: preview.fingerprint };
    await expect(client.request("session.handoff", { ...ref, clean: true })).rejects.toThrow(/different volumes/);
    const moved = await client.request("session.handoff", { ...ref, clean: false });
    expect(moved.backup).toBeUndefined();
    for (const checkout of [cwd, moved.cwd]) expect(readFileSync(join(checkout, "one.txt"), "utf8")).toBe("kept on source volume");
  } finally { volume.mockRestore(); }
});

it("restores a pre-handoff turn only in the new checkout and counts a fork in its subfolder", async () => {
  const harness = Object.assign(new FakeHarness(), { nativeLocation: { locate: vi.fn(async () => {}) } });
  harness.capabilities.rewindFiles = true;
  const dataDir = tempDir("mgr-handoff-history-");
  const { client } = await start(dataDir, harness);
  const root = tempDir("mgr-nested-handoff-"), sub = join(root, "app");
  mkdirSync(sub);
  await git(root, ["init", "-q", "-b", "main"]);
  writeFileSync(join(sub, "out.txt"), "baseline");
  await git(root, ["add", "."]);
  await git(root, ["-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-qm", "initial"]);
  const project = await client.request("project.add", { path: sub });
  const nativeId = "imported-before-handoff";
  harness.native.push(NativeSessionRef.parse({ nativeId, cwd: sub, title: "Imported", createdAt: 1, updatedAt: 100 }));
  const owner = await client.request("nativeSessions.open", { harness: "fake", nativeId, cwd: project.path });
  const id = { sessionId: owner.id }, turn = { ...id, turnId: "t1" };
  await client.request("session.send", { ...id, input: text("write moved edit") });
  await vi.waitFor(async () => expect((await client.request("diff.turn", turn)).files.length).toBeGreaterThan(0), { timeout: 5000 });
  const preview = await client.request("session.handoffPreview", id);
  const moved = await client.request("session.handoff", { ...id, branch: "moved", clean: false, fingerprint: preview.fingerprint });
  expect(await client.request("session.rewindFilesAvailability", turn)).toBe("checkpoint");
  expect(await client.request("session.rewindFilesAvailability", { ...id, turnId: "n1" })).toBeNull();
  writeFileSync(join(sub, "out.txt"), "source sentinel");
  expect(await client.request("session.rewind", { ...turn, choices: { conversation: false, files: true }, fileSource: "checkpoint" }))
    .toMatchObject({ files: { canRewind: true, source: "checkpoint" } });
  expect(readFileSync(join(sub, "out.txt"), "utf8")).toBe("source sentinel");
  expect(readFileSync(join(moved.cwd, "out.txt"), "utf8")).toBe("baseline");
  const fork = await client.request("session.fork", id);
  expect(fork.cwd).toBe(moved.cwd);
  expect((await client.request("session.worktreeRemoval", id))?.users).toBe(1);
  await expect(client.request("session.archive", { ...id, archived: true, removeWorktree: true })).rejects.toThrow(/other session uses/);
  expect(existsSync(fork.cwd)).toBe(true);
});

it.each([false, true])("reconciles handoff after abrupt termination (session bound: %s)", async bound => {
  const data = tempDir("mgr-handoff-crash-"), root = await deliveryRepo();
  const cwd = bound ? join(tempDir("mgr-handoff-crash-source-"), "linked") : root;
  if (bound) await addWorktree(root, cwd, "source");
  const first = await start(data);
  const project = await first.client.request("project.add", { path: cwd });
  const { id: sessionId } = await first.client.request("session.create", { projectId: project.id, harness: "fake", draft: {} });
  await first.stop();
  const owner = randomUUID(), target = join(data, "worktrees", "crash");
  const { gitDir, commonDir, branch } = (await repoInfo(cwd))!;
  const backup = join(realpathSync.native(commonDir), "terret-handoff", owner);
  writeFileSync(join(cwd, "one.txt"), "saved original");
  const expected = (await handoffPreview(cwd)).fingerprint;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { Repos, Store } from ${JSON.stringify(new URL("../../../packages/store/src/index.ts", import.meta.url).href)};
    import { addWorktree, transferChanges } from ${JSON.stringify(new URL("../../../packages/git/src/index.ts", import.meta.url).href)};
    import { HandoffRecovery } from ${JSON.stringify(new URL("../src/handoff-recovery.ts", import.meta.url).href)};
    import { silentLogger } from ${JSON.stringify(new URL("../src/log.ts", import.meta.url).href)};
    const [db, id, sessionId, source, target, gitDir, commonDir, branch, expected, bind] = process.argv.slice(1);
    const repos = new Repos(Store.open(db));
    const recovery = new HandoffRecovery(repos, silentLogger).begin({ id, sessionId, source, destination: target, worktree: target, gitDir }, commonDir, true);
    await addWorktree(source, target, "crash");
    await transferChanges(source, target, expected, recovery.cleanup,
      async () => {}, () => {
        if (bind === "true") repos.sessions.handoffSession(sessionId, target, { path: target, branch: "crash" }, repos.sessions.getSession(sessionId).settings, source);
        process.send("ready to terminate");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      }, { gitDir, branch: branch || null });
  `, join(data, mainFile), owner, sessionId, cwd, target, gitDir, commonDir, branch ?? "", expected, String(bound)], { windowsHide: true, stdio: ["ignore", "ignore", "pipe", "ipc"] });
  const terminated = await new Promise<{ ready: boolean; signal: string | null; stderr: string }>((resolve, reject) => {
    let stderr = "";
    let ready = false;
    const timeout = setTimeout(() => child.kill(), 12_000);
    child.stderr?.on("data", bytes => { stderr += bytes.toString(); });
    child.once("message", value => { ready = value === "ready to terminate"; child.kill("SIGKILL"); });
    child.once("error", error => { clearTimeout(timeout); reject(error); });
    child.once("close", (_code, signal) => { clearTimeout(timeout); resolve({ ready, signal, stderr }); });
  });
  expect(terminated.ready, terminated.stderr).toBe(true);
  expect(terminated.signal, terminated.stderr).toBe("SIGKILL");
  expect(existsSync(join(gitDir, "index.lock"))).toBe(true);
  const second = await start(data);
  expect(existsSync(join(gitDir, "index.lock"))).toBe(false);
  expect(existsSync(join(gitDir, "terret-handoff-" + owner))).toBe(false);
  expect(readFileSync(join(backup, "saved-0"), "utf8")).toBe("saved original");
  expect((await second.client.request("session.list")).find(s => s.id === sessionId)?.cwd).toBe(bound ? target : cwd);
  const { view } = await second.client.request("session.subscribe", { sessionId });
  expect(view.items).toContainEqual(expect.objectContaining({ kind: "notice", id: owner,
    text: expect.stringContaining(backup) }));
  expect(await second.client.request("session.handoffBackupPath", { sessionId, backupId: owner })).toEqual({ path: backup });
  expect(JSON.stringify(view.items)).toContain(bound ? "after moving" : "still in");
});

it.each([false, true])("blocks worktree removal when a nested conversation starts during preparation (alias: %s)", async alias => {
  const cwd = await deliveryRepo();
  const sub = join(cwd, "app");
  mkdirSync(sub);
  writeFileSync(join(sub, "a.txt"), "tracked");
  await git(cwd, ["add", "app"]);
  await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-qm", "app"]);
  const { client, server } = await start(tempDir("mgr-handoff-peer-"), Object.assign(new FakeHarness(), { nativeLocation: { locate: async () => {} } }));
  const project = await client.request("project.add", { path: cwd });
  const { id: sessionId } = await client.request("session.create", { projectId: project.id, harness: "fake", draft: {} });
  const preview = await client.request("session.handoffPreview", { sessionId });
  const moved = await client.request("session.handoff", { sessionId, branch: "moved", clean: false, fingerprint: preview.fingerprint });
  const path = join(moved.cwd, "app");
  const aliasPath = join(tempDir("mgr-worktree-junction-"), "alias");
  if (alias) symlinkSync(path, aliasPath, process.platform === "win32" ? "junction" : "dir");
  const nested = await client.request("project.add", { path: alias ? aliasPath : path });
  const addPeer = () => client.request("session.create", { projectId: nested.id, harness: "fake", draft: {}, input: text("hang") });
  const release = vi.spyOn(server["terminals"], "closeUnder").mockImplementationOnce(async () => { await addPeer(); });
  try {
    expect((await client.request("session.worktreeRemoval", { sessionId }))?.users).toBe(0);
    await expect(client.request("session.archive", { sessionId, archived: true, removeWorktree: true })).resolves.toMatchObject({
      keptFolder: moved.cwd, warning: expect.stringMatching(/uses this worktree/),
    });
    expect((await client.request("session.worktreeRemoval", { sessionId }))?.users).toBe(1);
    await expect(client.request("session.archive", { sessionId, archived: true, removeWorktree: true, confirmedWorktreeUsers: 1 }))
      .rejects.toThrow(/working in this folder/);
    expect(existsSync(moved.cwd)).toBe(true);
  } finally { release.mockRestore(); }
});

it("retains the original session and files if its native handoff cannot be prepared", async () => {
  const locateNativeSession = vi.fn(async () => { throw new Error("Native transcript is locked."); });
  const { client } = await start(tempDir("mgr-handoff-failure-"), Object.assign(new FakeHarness(), { nativeLocation: { locate: locateNativeSession } }));
  const cwd = tempDir("mgr-handoff-failure-repo-");
  await git(cwd, ["init", "-q", "-b", "main"]);
  await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "--allow-empty", "-qm", "base"]);
  writeFileSync(join(cwd, "kept.txt"), "untracked");
  const project = await client.request("project.add", { path: cwd });
  const session = await client.request("session.create", { projectId: project.id, harness: "fake", draft: {}, input: text("before handoff") });
  const params = { sessionId: session.id };
  const preview = await client.request("session.handoffPreview", params);
  await expect(client.request("session.handoff", { ...params, branch: "moved", clean: true, fingerprint: preview.fingerprint }))
    .rejects.toThrow(/conversation is still in .*Inspect the new worktree/);
  expect(await client.request("session.list")).toMatchObject([{ id: session.id, cwd, worktree: null }]);
  expect(readFileSync(join(cwd, "kept.txt"), "utf8")).toBe("untracked");
  expect(locateNativeSession).toHaveBeenCalledOnce();
});

it.each(["checkout", "branch"])("refuses handoff when the source %s changes with identical contents", async change => {
  const cwd = await deliveryRepo();
  const { client } = await start(tempDir("mgr-handoff-binding-"), new FakeHarness("codex"));
  const project = await client.request("project.add", { path: cwd });
  const { id: sessionId } = await client.request("session.create", { projectId: project.id, harness: "codex", draft: {} });
  const id = { sessionId };
  const preview = await client.request("session.handoffPreview", id);
  if (change === "branch") {
    await git(cwd, ["branch", "alternate"]);
    await git(cwd, ["symbolic-ref", "HEAD", "refs/heads/alternate"]);
  } else {
    const checkout = join(tempDir("mgr-handoff-other-"), "linked");
    await addWorktree(cwd, checkout, "alternate", "main");
    await client.request("project.add", { path: checkout, pin: false });
    const { version } = await client.request("session.workspace", id);
    await client.request("session.workspace", { ...id, folders: { cwd: checkout, extraRoots: [], version } });
    expect((await handoffPreview(checkout)).fingerprint).toBe((await handoffPreview(cwd)).fingerprint);
  }
  await expect(client.request("session.handoff", { ...id, branch: "move", clean: true, fingerprint: preview.fingerprint }))
    .rejects.toThrow("The checkout changed");
  expect(await git(cwd, ["branch", "--list", "move"])).toBe("");
});

it("removes a handoff worktree from its own repository after changing projects", async () => {
  const original = await deliveryRepo(), cwd = await deliveryRepo();
  await git(cwd, ["config", "core.autocrlf", "false"]);
  const harness = Object.assign(new FakeHarness("codex"), { nativeLocation: { locate: async () => {} } });
  const { client } = await start(tempDir("mgr-handoff-removal-"), harness);
  const project = await client.request("project.add", { path: original });
  await client.request("project.add", { path: cwd, pin: false });
  const { id: sessionId } = await client.request("session.create", { projectId: project.id, harness: harness.id, draft: {} });
  const params = { sessionId };
  const { version } = await client.request("session.workspace", params);
  await client.request("session.workspace", { ...params, folders: { cwd, extraRoots: [], version } });
  const preview = await client.request("session.handoffPreview", params);
  const moved = await client.request("session.handoff", { ...params, branch: "move", clean: false, fingerprint: preview.fingerprint });
  expect((await client.request("session.list")).find(s => s.id === sessionId)?.projectId).toBe(project.id);
  await expect(client.request("session.archive", { ...params, archived: true, removeWorktree: true })).resolves.toMatchObject({ keptFolder: null });
  expect(existsSync(moved.cwd)).toBe(false);
});

it("moves an empty session after the first commit even if the checkout was previously unborn", async () => {
  const locateNativeSession = vi.fn(async () => { throw new Error("Unused native session has no transcript."); });
  const { client } = await start(tempDir("mgr-empty-handoff-"), Object.assign(new FakeHarness("codex"), { nativeLocation: { locate: locateNativeSession } }));
  const cwd = tempDir("mgr-unborn-handoff-");
  await git(cwd, ["init", "-q", "-b", "main"]);
  const project = await client.request("project.add", { path: cwd });
  const session = await client.request("session.create", { projectId: project.id, harness: "codex", draft: {} });
  const params = { sessionId: session.id };
  await expect(client.request("session.handoffPreview", params)).rejects.toThrow(/repository with a commit/);
  await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "--allow-empty", "-qm", "base"]);
  const preview = await client.request("session.handoffPreview", params);
  const moved = await client.request("session.handoff", { ...params, branch: "moved", clean: false, fingerprint: preview.fingerprint });
  expect(moved.cwd).not.toBe(cwd);
  expect(locateNativeSession).not.toHaveBeenCalled();
});

it("returns partial PR results, retries unreadable history and opens the matching conversation", async () => {
  let locked = true;
  const linkedPr = vi.fn(async (_cwd: string, id: string) => {
    if (id === "locked-thread" && locked) throw new Error("sharing violation");
    return id === "pr-thread" ? { number: 42, url: "https://github.com/Org/Repo/pull/42" } : undefined;
  });
  const harness = Object.assign(new FakeHarness("claude"), { supportsPrLookup: async () => true, linkedPr });
  const { client } = await start(tempDir("mgr-pr-browser-"), harness);
  const project = await client.request("project.add", { path: tempDir("mgr-pr-project-") });
  harness.native.push(...["pr-thread", "plain-thread", "locked-thread"].map(nativeId => NativeSessionRef.parse({
    nativeId, title: nativeId, cwd: project.path, createdAt: 1, updatedAt: 100,
  })));
  expect(await client.request("nativeSessions.prLookup", {})).toBe(true);
  for (const pr of ["42", "https://github.com/org/repo/pull/42/#discussion"]) {
    expect(await client.request("nativeSessions.byPr", { projectId: project.id, pr })).toEqual({ matches: [{ harness: harness.id, ids: ["pr-thread"] }], unreadable: 1 });
  }
  expect(await client.request("nativeSessions.byPr", { projectId: project.id, pr: "https://github.com/other/repo/pull/42" }))
    .toEqual({ matches: [{ harness: harness.id, ids: [] }], unreadable: 1 });
  locked = false;
  expect(await client.request("nativeSessions.byPr", { projectId: project.id, pr: "42" })).toMatchObject({ unreadable: 0 });
  const opened = await client.request("nativeSessions.open", { harness: harness.id, cwd: project.path, nativeId: "pr-thread" });
  await client.request("session.send", { sessionId: opened.id, input: text("continue linked work") });
  expect(harness.resumed).toContainEqual({ harness: harness.id, cwd: project.path, nativeId: "pr-thread" });
});

it("revalidates the PR repository immediately before dispatching a request to post", async () => {
  const cwd = await deliveryRepo();
  const harness = new FakeHarness("claude");
  const catalog = await harness.catalog();
  const repository = "https://github.com/Org/Repo";
  const advertised = vi.spyOn(harness, "catalog").mockResolvedValue({ ...catalog, prReview: { repository, fix: true, comment: false } });
  let repo = "https://github.example.test/Org/Repo";
  const pullRequestRepository = vi.spyOn(gitTools, "pullRequestRepository").mockImplementation(async () => repo);
  cleanups.push(() => pullRequestRepository.mockRestore());
  const { client } = await start(tempDir("mgr-pr-review-"), harness);
  const project = await client.request("project.add", { path: cwd });
  const { id: sessionId } = await client.request("session.create", { projectId: project.id, harness: "claude", draft: {} });
  const live = harness.sessions[0]!;
  const dispatch = vi.fn(async () => ({ turnId: null }));
  Object.assign(live, { review: dispatch });
  const review = { harness: "claude", effort: "low",
    target: { type: "pullRequest", number: 42, repository, fix: false, comment: true } } as const;
  await expect(client.request("session.review", { sessionId, review })).rejects.toThrow(/option is unavailable/);
  expect(pullRequestRepository).not.toHaveBeenCalled();
  advertised.mockResolvedValue({ ...catalog, prReview: { repository, fix: true, comment: true } });
  await expect(client.request("session.review", { sessionId, review })).rejects.toThrow(/repository changed/);
  expect(dispatch).not.toHaveBeenCalled();
  repo = "https://github.com/org/repo";
  await client.request("session.review", { sessionId, review });
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(review, { beforeDispatch: expect.any(Function) });
  expect(pullRequestRepository.mock.calls).toEqual([[cwd], [cwd]]);
});

it("looks up PRs and previews a moved Claude chat in its transcript folder", async () => {
  const cwd = tempDir("mgr-pr-transcript-"), next = tempDir("mgr-pr-workspace-");
  const linkedPr = vi.fn(async (dir: string) => dir === cwd ? { number: 42, url: "https://github.com/Org/Repo/pull/42" } : undefined);
  const { client, harness } = await start(tempDir("mgr-pr-moved-"),
    Object.assign(new FakeHarness("claude"), { supportsPrLookup: async () => true, linkedPr }));
  const project = await client.request("project.add", { path: cwd });
  await client.request("project.add", { path: next, pin: false });
  const session = await client.request("session.create", { projectId: project.id, harness: "claude", draft: {}, input: text("Review PR") });
  const params = { sessionId: session.id };
  const { version } = await client.request("session.workspace", params);
  await client.request("session.workspace", { ...params, folders: { cwd: next, extraRoots: [], version } });
  await expect(client.request("nativeSessions.byPr", { projectId: project.id, pr: "42" })).resolves.toMatchObject({
    matches: [{ harness: "claude", ids: [session.nativeId] }],
  });
  const read = vi.spyOn(harness.history, "read");
  await client.request("nativeSessions.preview", { harness: "claude", nativeId: session.nativeId!, cwd: next });
  expect(read).toHaveBeenCalledWith({ nativeId: session.nativeId, cwd });
});

it.each(["claude", "codex"] as const)("preserves the %s package-manager updater", async id => {
  const cwd = tempDir("mgr-updater-");
  const { sessions, claude, codex } = harnessFixture(cwd);
  const adapter = id === "claude" ? claude : codex;
  const file = join(cwd, id === "claude" ? "winget.exe" : "npm.cmd");
  writeFileSync(file, "");
  expect(trustedFile(file)).toBe(true);
  if (id === "codex") {
    const resolve = vi.spyOn(codexResolver, "resolveCodex").mockReturnValue({ file: process.execPath,
      env: { CODEX_MANAGED_BY_NPM: "1", CODEX_MANAGED_PACKAGE_ROOT: join(cwd, "node_modules", "@openai", "codex") } });
    onTestFinished(() => { resolve.mockRestore(); });
    vi.mocked(codex.probe).mockRestore();
    codex.configureCli({ extraArgs: ["-e", "console.log('codex-cli 0.172.0')", "--"] });
  }
  const probe = id === "claude" ? { ...await claude.probe(), path: join(cwd, "WinGet", "claude.exe") } : await codex.probe();
  const setup = await adapter.setup(probe, async name => ({ git: process.execPath, node: process.execPath, winget: file, npm: file })[name]);
  const args = id === "claude" ? ["upgrade", "Anthropic.ClaudeCode"] : ["install", "-g", "@openai/codex", "--prefix", cwd];
  expect(setup.command).toEqual([file, ...args]);
  const executable = vi.spyOn(adapter, "cliExecutable").mockReturnValue(process.execPath);
  await expect(sessionOpsCli.terminalCommand(sessions, { key: "update:" + id, cwd, command: setup.command, cols: 80, rows: 24 })).resolves.toEqual([file, ...args]);
  expect(executable).not.toHaveBeenCalled();
});

it("keeps failing preview and setup command output out of error messages and logs", async () => {
  const cwd = await deliveryRepo();
  const marker = "fixture-sensitive-output";
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const { client } = await start(tempDir("mgr-delivery-errors-"), Object.assign(new FakeHarness("codex"), { nativeLocation: { locate: async () => {} } }), logger);
  const project = await client.request("project.add", { path: cwd });
  const { id: sessionId } = await client.request("session.create", { projectId: project.id, harness: "codex", draft: {} });
  const preview = await client.request("session.handoffPreview", { sessionId });
  const setup = process.platform === "win32" ? `Write-Output '${marker}'; exit 23` : `printf '${marker}'; exit 23`;
  const result = (promise: Promise<unknown>) => promise.then(() => { throw new Error("Expected failure"); }, err => err);
  const handoff = await result(client.request("session.handoff", { sessionId, branch: "failed-setup", clean: false,
    fingerprint: preview.fingerprint, setup }));
  expect(handoff).toMatchObject({ data: { operation: "worktree.setup", category: "exit", exitCode: 23, output: expect.stringContaining(marker) } });
  const previewGit = vi.spyOn(gitTools, "handoffPreview").mockRejectedValueOnce(new gitTools.GitError(["status"], marker, 9));
  const failedPreview = await result(client.request("session.handoffPreview", { sessionId })).finally(() => previewGit.mockRestore());
  expect(failedPreview).toMatchObject({ data: { operation: "worktree.preview", category: "exit", output: expect.stringContaining(marker) } });
  for (const error of [handoff, failedPreview]) expect(error.message).not.toContain(marker);
  expect(logger.warn).toHaveBeenCalledWith("delivery failed", { operation: "worktree.preview", category: "exit" });
  expect(logger.warn).toHaveBeenCalledWith("delivery failed", { operation: "worktree.setup", category: "exit" });
  expect(JSON.stringify([logger.info.mock.calls, logger.warn.mock.calls, logger.error.mock.calls])).not.toContain(marker);
});

it("broadcasts draft saves and clears to another window and reopens them from SQLite", async () => {
  const root = tempDir("mgr-draft-store-");
  const first = await start(root);
  const second = new TerretClient({ url: "ws://127.0.0.1:" + first.server.port, token: first.server.token,
    client: { kind: "test", name: "other window" } });
  await second.connect();
  cleanups.push(() => second.close());
  const changes = vi.fn();
  second.on("draft.changed", changes);
  const fields = ["text", "attachments", "commandIntent", "launch"] as const;
  const attachment = { id: "image-chip", part: { type: "image" as const, path: "copy.png" } };
  const change = { id: "new", fields: [...fields], attachmentEdits: [{ id: "image-chip", value: attachment }],
    draft: { text: "/plan", mentions: {}, attachments: [{ ...attachment, preview: "blob:temporary" }],
      commandIntent: { source: "literal" as const, prefix: "/plan" }, launch: { projectId: null, harness: "claude", planMode: true } } };
  await first.client.request("draft.save", change);
  await vi.waitFor(() => expect(changes).toHaveBeenCalledOnce());
  expect(JSON.stringify(changes.mock.calls[0])).not.toContain("blob:");
  expect(await second.request("draft.list")).toEqual([changes.mock.calls[0]![0]]);
  await first.client.request("draft.save", { id: "new", draft: null, fields: [...fields],
    attachmentEdits: [{ id: "image-chip", value: null }] });
  await vi.waitFor(() => expect(changes).toHaveBeenLastCalledWith({ id: "new", draft: null }));
  await first.client.request("draft.save", change);
  second.close();
  await first.stop();
  const reopened = await start(root);
  expect(await reopened.client.request("draft.list")).toEqual([changes.mock.calls[0]![0]]);
});

it("merges simultaneous field saves from stale composer snapshots", async () => {
  const { client } = await start(tempDir("mgr-draft-fields-"));
  const draft = { text: "initial", mentions: {}, attachments: [] };
  const attachments = [{ id: "chip-1", part: { type: "image" as const, path: "photo.png" } }];
  await client.request("draft.save", { id: "new", draft, fields: ["text"] });
  await Promise.all([
    client.request("draft.save", { id: "new", draft: { ...draft, text: "edited" }, fields: ["text"] }),
    client.request("draft.save", { id: "new", draft: { ...draft, attachments }, fields: ["attachments"],
      attachmentEdits: [{ id: "chip-1", value: attachments[0]! }] }),
  ]);
  expect(await client.request("draft.list")).toEqual([{ id: "new", draft: { ...draft, text: "edited", attachments } }]);
  await expect(client.request("draft.save", { id: "new", draft: { ...draft, attachments: [] }, fields: ["attachments"] }))
    .rejects.toThrow("Invalid params");
});

it("retains returned editor text through a lost response and restart until the renderer acknowledges it", async () => {
  const root = tempDir("mgr-draft-editor-");
  const first = await start(root);
  let signalStarted!: (file: string) => void, closeEditor!: () => void;
  const started = new Promise<string>(resolve => { signalStarted = resolve; });
  const waitForClose = new Promise<void>(resolve => { closeEditor = resolve; });
  const launch = vi.spyOn(editors, "waitForComposerEditor").mockImplementation(async file => {
    signalStarted(file);
    await waitForClose;
  });
  const change = { id: "new", draft: { text: "Existing @readme", mentions: { readme: "C:/repo/readme" }, attachments: [] } };
  await first.client.request("draft.save", { ...change, fields: ["text", "mentions"] });
  const editing = first.client.request("editors.compose", { id: "new", text: change.draft.text });
  const disconnected = expect(editing).rejects.toThrow();
  try {
    const file = await started;
    const scratch = dirname(dirname(file));
    expect(dirname(scratch)).toBe(realpathSync.native(tmpdir()));
    expect(scratch.startsWith(root)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(change.draft.text);
    first.client.close();
    await disconnected;
    writeFileSync(file, "Changes saved in editor");
    closeEditor();
    const second = new TerretClient({ url: `ws://127.0.0.1:${first.server.port}`, token: first.server.token,
      client: { kind: "test", name: "replacement window" } });
    cleanups.push(() => second.close());
    await second.connect();
    await vi.waitFor(async () => expect(await second.request("editors.composeStatus", { id: "new" })).toMatchObject({ text: "Changes saved in editor" }));
    second.close();
    await first.stop();
    const reopened = await start(root);
    expect(await reopened.client.request("draft.list")).toEqual([change]);
    const receipt = await reopened.client.request("editors.composeStatus", { id: "new" });
    expect(receipt).toMatchObject({ original: change.draft.text, text: "Changes saved in editor" });
    await reopened.client.request("editors.composeResolve", { id: "new", token: receipt!.token });
    expect(await reopened.client.request("editors.composeStatus", { id: "new" })).toBeNull();
    expect(readdirSync(scratch)).toEqual([]);
  } finally {
    first.client.close();
    closeEditor();
    await disconnected;
    launch.mockRestore();
  }
});

it.each(["claude", "codex"] as const)("%s announces a real turn, with no notice at cold start or resume", async harness => {
  const { sessions, project, sdk, rpc, finished } = harnessFixture();
  const { id, nativeId } = await sessionOpsCreation.create(sessions, project.id, harness, draft);
  const idle = () => expect(sessions.listSessions().find(s => s.id === id)?.status).toBe("idle");
  await vi.waitFor(idle);
  expect(finished).toEqual([]);
  await sessionOpsConfig.restartForSettings(sessions, id);
  await vi.waitFor(idle);
  expect(finished).toEqual([]);
  if (harness === "codex") expect(rpc.calls("thread/resume")).toMatchObject([{ threadId: nativeId }]);
  else expect(sdk.last().options.resume).toBe(nativeId);

  const { turnId } = await sessionOpsInput.send(sessions, id, text("work"));
  expect(turnId).toBeTruthy();
  expect(finished).toEqual([]);
  if (harness === "claude") sdk.last().emit(result());
  else rpc.notify("turn/completed", { threadId: nativeId, turn: turn(turnId!, "completed") });
  await vi.waitFor(() => expect(finished).toEqual([{ sessionId: id }]));
});

it("does not announce a stale Codex completion during a warm turn start", async () => {
  const { sessions, project, rpc, finished } = harnessFixture();
  const { id, nativeId } = await sessionOpsCreation.create(sessions, project.id, "codex", draft);
  const { turnId: older } = await sessionOpsInput.send(sessions, id, text("earlier"));
  rpc.notify("turn/completed", { threadId: nativeId, turn: turn(older!, "completed") });
  await vi.waitFor(() => expect(finished).toEqual([{ sessionId: id}]));
  finished.length = 0;

  let accept!: (receipt: { turn: ReturnType<typeof turn> }) => void;
  const receipt = new Promise<{ turn: ReturnType<typeof turn> }>(resolve => { accept = resolve; });
  rpc.on("turn/start", () => receipt);
  const sending = sessionOpsInput.send(sessions, id, text("now"));
  await vi.waitFor(() => expect(rpc.calls("turn/start")).toHaveLength(2));
  rpc.notify("turn/completed", { threadId: nativeId, turn: turn(older!, "completed") });
  rpc.notify("turn/completed", { threadId: "child", turn: turn("current", "completed") });
  accept({ turn: turn("current") });
  await expect(sending).resolves.toEqual({ turnId: "current" });
  expect(sessions.listSessions().find(s => s.id === id)?.status).toBe("working");
  expect(finished).toEqual([]);

  rpc.notify("turn/completed", { threadId: nativeId, turn: turn("current", "completed") });
  await vi.waitFor(() => expect(finished).toEqual([{ sessionId: id}]));
});

it("ignores a refused Codex turn and announces a fast completion before the start receipt", async () => {
  const { sessions, project, rpc, finished } = harnessFixture();
  const { id, nativeId } = await sessionOpsCreation.create(sessions, project.id, "codex", draft);
  rpc.on("turn/start", () => {
    rpc.notify("turn/completed", { threadId: nativeId, turn: turn("older", "completed") });
    throw new Error("Refused");
  });
  await expect(sessionOpsInput.send(sessions, id, text("refused"))).rejects.toThrow(/turn\/start: Refused|queued delivery failed/);
  await vi.waitFor(() => expect(sessions.listSessions().find(s => s.id === id)?.status).toBe("idle"));
  expect(finished).toEqual([]);

  rpc.on("turn/start", () => {
    rpc.notify("turn/completed", { threadId: nativeId, turn: turn("fast", "completed") });
    return { turn: turn("fast") };
  });
  await expect(sessionOpsInput.send(sessions, id, text("fast"))).resolves.toEqual({ turnId: "fast" });
  await vi.waitFor(() => expect(finished).toEqual([{ sessionId: id}]));
});

it.each(["claude", "codex"] as const)("%s announces terminal problems once and omits a person's Stop", async harness => {
  const { sessions, project, sdk, rpc, finished } = harnessFixture();
  const { id, nativeId } = await sessionOpsCreation.create(sessions, project.id, harness, draft);
  const send = async (prompt: string) => (await sessionOpsInput.send(sessions, id, text(prompt))).turnId!;
  const codexEnd = (turnId: string, status: string, message?: string, codexErrorInfo?: string) =>
    rpc.notify("turn/completed", { threadId: nativeId, turn: turn(turnId, status,
      { error: message ? { message, codexErrorInfo } : null }) });
  const failure = await send("Fail");
  if (harness === "claude") sdk.last().emit(result({ subtype: "error_during_execution", is_error: true, errors: ["Connection lost"] }));
  else codexEnd(failure, "failed", "Connection lost");
  await vi.waitFor(() => expect(finished).toEqual([{ sessionId: id, stoppedReason: "Connection lost" }]));
  const cause = () => sessions.entry(id).summary.stopCause;
  expect(cause()).toBe("Turn failed");
  sessions.updateSummary(sessions.entry(id), { stopCause: undefined }, false);

  const external = await send("Interrupted by the harness");
  if (harness === "claude") sdk.last().emit(result({ terminal_reason: "aborted_tools" }));
  else codexEnd(external, "interrupted");
  await vi.waitFor(() => expect(finished.at(-1)).toEqual({ sessionId: id, stoppedReason: "Interrupted" }));

  const stopped = await send("User stops this");
  rpc.on("turn/interrupt", () => ({}));
  await interrupt(sessions, id);
  if (harness === "claude") sdk.last().emit(result());
  else codexEnd(stopped, "interrupted");
  await vi.waitFor(() => expect(sessions.listSessions().find(s => s.id === id)?.status).toBe("idle"));
  expect(finished).toHaveLength(2);
  expect(cause()).toBeUndefined();

  const limit = await send("Reach a usage limit");
  if (harness === "claude") {
    sdk.last().emit(result({ subtype: "error_during_execution", is_error: true, errors: ["Usage limit reached"] }));
  } else {
    codexEnd(limit, "failed", "Usage limit reached", "usageLimitExceeded");
    codexEnd(limit, "failed", "Usage limit reached", "usageLimitExceeded");
  }
  await vi.waitFor(() => expect(finished.at(-1)).toEqual({ sessionId: id, stoppedReason: "Usage limit reached" }));
  expect(cause()).toBe("Usage limit reached");
  expect(finished).toHaveLength(3);
});

it.each(["claude", "codex"] as const)("%s distinguishes lost sign-in from process exit during a turn", async harness => {
  const { sessions, project, sdk, rpc } = harnessFixture();
  const { id, nativeId } = await sessionOpsCreation.create(sessions, project.id, harness, draft);
  const { turnId } = await sessionOpsInput.send(sessions, id, text("Start"));
  if (harness === "claude") sdk.last().emit(assistant("a", [], { error: "authentication_failed" }),
    result({ subtype: "error_during_execution", is_error: true, errors: ["Rejected"] }));
  else rpc.notify("turn/completed", { threadId: nativeId, turn: turn(turnId!, "failed",
    { error: { message: "Rejected", codexErrorInfo: "unauthorized" } }) });
  await vi.waitFor(() => expect(sessions.entry(id).summary.stopCause).toBe("Sign-in required"));
  await sessionOpsInput.send(sessions, id, text("Retry"));
  if (harness === "claude") sdk.last().end();
  else rpc.crash();
  await vi.waitFor(() => expect(sessions.entry(id).summary.stopCause).toBe("CLI exited"));
});

it("flags only active chats on sign-out and keeps an acknowledged stop clear through completion", async () => {
  const { client, harness } = await start(tempDir("mgr-stop-"));
  const create = (prompt: string) => client.request("session.create", { harness: "fake", draft: {}, input: text(prompt) });
  const { id: sessionId } = await create("hang");
  await create("idle");
  const channel = harness.sessions[0]!.channel;
  channel.push({ type: "rateLimits.updated", windows: [{ label: "Daily", usedPercent: 99, resetsAt: null }] });
  const stopped = async () => (await client.request("session.list")).filter(s => s.stopCause);
  expect(await stopped()).toEqual([]);
  const probe = await harness.probe();
  vi.spyOn(harness as Harness, "probe").mockResolvedValue({ ...probe, auth: { ...probe.auth, state: "signed-out" } });
  await client.request("harness.probe", { harness: "fake" });
  expect(await stopped()).toMatchObject([{ id: sessionId, stopCause: "Sign-in required" }]);
  await client.request("session.acknowledgeStop", { sessionId });
  channel.push({ type: "turn.completed", turnId: "t1", outcome: "failed", error: "Rejected", durationMs: null });
  expect(await stopped()).toEqual([]);
});

it.each(["stream", "closed", "error"] as const)("reports an active CLI stopping without a completion (%s)", async reason => {
  const { client, harness } = await start(tempDir("mgr-exit-"));
  await client.request("session.create", { harness: "fake", draft: {}, input: text("hang") });
  const channel = harness.sessions[0]!.channel;
  if (reason === "stream") channel.close();
  else channel.push({ type: "session.status", status: reason });
  const stopCause = reason === "error" ? "Turn failed" : "CLI exited";
  await vi.waitFor(async () => expect(await client.request("session.list")).toMatchObject([{ stopCause }]));
});

it("omits a Codex stop that waits for the new turn ID", async () => {
  const { sessions, project, rpc, finished } = harnessFixture();
  const { id, nativeId } = await sessionOpsCreation.create(sessions, project.id, "codex", draft);
  let accept!: (receipt: { turn: ReturnType<typeof turn> }) => void;
  const receipt = new Promise<{ turn: ReturnType<typeof turn> }>(resolve => { accept = resolve; });
  rpc.on("turn/start", () => receipt);
  rpc.on("turn/interrupt", ({ turnId }) => {
    rpc.notify("turn/completed", { threadId: nativeId, turn: turn(turnId, "interrupted") });
    return {};
  });
  const sending = sessionOpsInput.send(sessions, id, text("Work"));
  await vi.waitFor(() => expect(rpc.calls("turn/start")).toHaveLength(1));
  const stopping = interrupt(sessions, id);
  accept({ turn: turn("new") });
  await stopping;
  await sending;
  await vi.waitFor(() => {
    expect(rpc.calls("turn/interrupt")).toEqual([{ threadId: nativeId, turnId: "new" }]);
    expect(sessions.listSessions().find(s => s.id === id)?.status).toBe("idle");
  });
  expect(finished).toEqual([]);
});

it("broadcasts finishes without subscriptions and deduplicates a replay after reconnect", async () => {
  const { server, client, harness } = await start(tempDir("mgr-finished-"));
  const connectObserver = async (finished: NotificationOf<"session.turnFinished">[]) => {
    const observer = new TerretClient({ url: `ws://127.0.0.1:${server.port}`, token: server.token,
      client: { kind: "test", name: "observer" } });
    observer.on("session.turnFinished", notice => finished.push(notice));
    cleanups.push(() => observer.close());
    await observer.connect();
    return observer;
  };
  const primary: NotificationOf<"session.turnFinished">[] = [], observed: typeof primary = [];
  client.on("session.turnFinished", notice => primary.push(notice));
  const observer = await connectObserver(observed);
  const { id: sessionId } = await client.request("session.create", { projectId: null, harness: "fake", draft: {}, input: text("fast") });
  await vi.waitFor(() => {
    expect(primary).toEqual([{ sessionId}]);
    expect(observed).toEqual(primary);
  });
  observer.close();
  const reconnected: typeof primary = [];
  const next = await connectObserver(reconnected);
  await next.request("session.subscribe", { sessionId });
  const live = harness.sessions[0]!;
  live.channel.push({ type: "turn.started", turnId: "t1" });
  live.channel.push({ type: "turn.completed", turnId: "t1", outcome: "completed", error: null, durationMs: null });
  live.channel.push({ type: "turn.started", turnId: "stopped" });
  live.channel.push({ type: "turn.completed", turnId: "stopped", outcome: "interrupted", error: null, durationMs: null });
  await client.request("session.send", { sessionId, input: text("next") });
  await vi.waitFor(() => {
    expect(reconnected).toEqual([{ sessionId, stoppedReason: "Interrupted" }, { sessionId }]);
    expect(primary).toEqual([{ sessionId}, ...reconnected]);
  });
});

it("saves skill overrides with the displayed version, reloads only affected sessions, and requires install confirmation", async () => {
  const user = tempDir("mgr-ext-user-");
  vi.stubEnv("CLAUDE_CONFIG_DIR", user);
  cleanups.push(() => vi.unstubAllEnvs());
  const changePlugin = vi.fn(async () => "Installed.");
  const fake = Object.assign(new FakeHarness("claude"), {
    extensions: vi.fn(async (_kind: ExtensionKind, project?: string) =>
      scopedSkills({ rows: [{ id: "lint", name: "lint", scope: "user", enabled: true, toggle: true }] }, project)),
    async changeExtension(action: ExtensionAction, project?: string) {
      return action.type === "toggle" && action.kind === "skills"
        ? setSkillPreference(action, await this.extensions("skills", project), project) : changePlugin();
    },
  });
  const { client } = await start(tempDir("mgr-ext-server-"), fake);
  const projects = [];
  for (const n of [1, 2]) {
    const project = await client.request("project.add", { path: tempDir("mgr-ext-" + n) });
    projects.push(project);
    await client.request("session.create", { harness: "claude", projectId: project.id, draft: { mode: "default" } });
  }
  const reloads = fake.sessions.map(s => Object.assign(s, { reloadExtensions: vi.fn(async () => true) }).reloadExtensions);
  const context = { harness: "claude" as const, projectId: projects[0]!.id };
  writeFileSync(join(user, "settings.json"), '{"skillOverrides":{"disabled":"off"},"keep":true}');
  const read = () => client.request("extensions.list", { ...context, kind: "skills" });
  const list = await read();
  expect(list.rows).toMatchObject([{ id: "lint", scope: "local", version: "missing" }, { id: "disabled", enabled: false }]);
  const action = { type: "toggle", kind: "skills", id: "lint", enabled: false, scope: "local", version: "missing" } as const;
  expect(await client.request("extensions.change", { ...context, action })).toMatch(/reloaded/i);
  const file = join(projects[0]!.path, ".claude", "settings.local.json");
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ skillOverrides: { lint: "off" } });
  await expect(client.request("extensions.change", { ...context, action })).rejects.toThrow("changed");
  const version = (await read()).rows[0]!.version!;
  await client.request("extensions.change", { ...context, action: { ...action, enabled: true, version } });
  expect(JSON.parse(readFileSync(file, "utf8")).skillOverrides.lint).toBe("on");
  expect(reloads[0]).toHaveBeenCalledWith("skills");
  expect(reloads[1]).not.toHaveBeenCalled();
  const install = { type: "install", id: "demo@local", name: "demo", sourceFingerprint: "a".repeat(64), confirmed: true } as const;
  await expect(client.request("extensions.change", { ...context, action: { ...install, confirmed: false as true } })).rejects.toThrow();
  expect(changePlugin).not.toHaveBeenCalled();
  await client.request("extensions.change", { harness: "claude", action: install });
  for (const reload of reloads) expect(reload).toHaveBeenCalledWith("plugins");
  reloads[0]!.mockResolvedValue(false);
  expect(await client.request("extensions.change", { harness: "claude", action: install })).toMatch(/next start/i);
});

it.each(["claude", "codex"] as const)("uses the %s worktree for session settings and extensions", async harness => {
  vi.stubEnv("CLAUDE_CONFIG_DIR", tempDir("mgr-cli-user-"));
  cleanups.push(() => vi.unstubAllEnvs());
  const adapter = new FakeHarness(harness);
  const fake = Object.assign(adapter, {
    readDefaultMode: vi.fn(async (_cwd: string) => harness === "claude" ? "acceptEdits" as const : "ask" as const),
    extensions: vi.fn(async (kind: ExtensionKind, cwd?: string, _workingFolder?: string) => {
      const list = { rows: [{ id: "lint", name: "lint", toggle: true, scope: "project" }] };
      return harness === "claude" && kind === "skills" ? scopedSkills(list, cwd) : list;
    }),
    configuration: { layers: vi.fn(async (cwd?: string) => harness === "claude" ? claudeLayers(cwd) : []),
    write: vi.fn(adapter.configuration.write ?? (async () => "Saved.")) },
    changeExtension: vi.fn(async (action: ExtensionAction, project?: string, workingFolder?: string) => {
      return harness === "claude" && action.type === "toggle" && action.kind === "skills"
        ? setSkillPreference(action, await fake.extensions("skills", project, workingFolder), project) : "Imported.";
    }),
  });
  const { client } = await start(tempDir("mgr-cli-server-"), fake);
  const project = await client.request("project.add", { path: tempDir("mgr-cli-project-") });
  await git(project.path, ["init", "-q"]);
  await git(project.path, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "init"]);
  const selected = { harness, projectId: project.id };
  const tree = await client.request("session.create", { ...selected, workspace: "worktree", draft: {} });
  const context = { ...selected, sessionId: tree.id };
  expect(tree.cwd).not.toBe(project.path);
  expect(fake.readDefaultMode).toHaveBeenCalledWith(tree.cwd);
  await client.request("extensions.list", { ...selected, kind: "agents" });
  expect(fake.extensions).toHaveBeenLastCalledWith("agents", project.path, project.path);
  await client.request("extensions.list", { ...context, kind: "agents" });
  expect(fake.extensions).toHaveBeenLastCalledWith("agents", tree.cwd, tree.cwd);
  const layers = await client.request("nativeSettings.read", context);
  if (harness === "codex") {
    expect(fake.configuration.layers).toHaveBeenLastCalledWith(tree.cwd);
    const edit = { scope: "user", key: "model", value: "demo", file: "config.toml", version: "1" } as const;
    await client.request("nativeSettings.write", { ...context, edit });
    expect(fake.configuration.write).toHaveBeenCalledWith(tree.cwd, edit, expect.objectContaining({ readLayers: expect.any(Function) }));
    const action = { type: "import" as const, scope: "project" as const, names: ["demo"] };
    await client.request("extensions.change", { ...context, action });
    expect(fake.changeExtension).toHaveBeenCalledWith(action, tree.cwd, tree.cwd);
    await client.request("nativeSettings.read", selected);
    expect(fake.configuration.layers).toHaveBeenLastCalledWith(project.path);
    return;
  }
  for (const scope of ["project", "local"] as const) {
    const filename = scope === "local" ? "settings.local.json" : "settings.json";
    const file = join(tree.cwd, ".claude", filename);
    const layer = layers.find(l => l.scope === scope)!;
    expect(layer.file).toBe(file);
    await client.request("nativeSettings.write", { ...context, edit: { scope, file, version: layer.version!, key: "model", value: "demo" } });
    expect(JSON.parse(readFileSync(file, "utf8")).model).toBe("demo");
    expect(existsSync(join(project.path, ".claude", filename))).toBe(false);
  }
  const target = { ...context, harness, scope: "project", filename: "demo.md" } as const;
  const text = "---\nname: demo\n---\n";
  await expect(client.request("extensions.agentRead", { ...target, harness: "other" })).rejects.toThrow("unavailable");
  await client.request("extensions.agentSave", { ...target, version: "missing", text });
  expect((await client.request("extensions.agentRead", target)).text).toBe(text);
  expect((await client.request("extensions.agentRead", { ...target, sessionId: undefined })).version).toBe("missing");
  const skills = await client.request("extensions.list", { ...context, kind: "skills" });
  await client.request("extensions.change", { ...context, action: { type: "toggle", kind: "skills", scope: "local",
    id: "lint", enabled: false, version: skills.rows[0]!.version } });
  expect(JSON.parse(readFileSync(join(tree.cwd, ".claude", "settings.local.json"), "utf8")).skillOverrides).toEqual({ lint: "off" });
});

it("writes Claude permission rules to their chosen scope without injecting launch flags", async () => {
  const userDir = tempDir("mgr-settings-user-");
  vi.stubEnv("CLAUDE_CONFIG_DIR", userDir);
  cleanups.push(() => vi.unstubAllEnvs());
  const { client, server } = await start(tempDir("mgr-native-settings-"), new FakeHarness("claude"));
  const projects = [];
  for (const name of ["first", "second"]) {
    const project = await client.request("project.add", { path: tempDir("mgr-" + name) });
    projects.push(project);
    await client.request("session.create", { harness: "claude", projectId: project.id, draft: { mode: "default" } });
  }
  const project = projects[0]!;
  await git(project.path, ["init", "-q"]);
  await git(project.path, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "init"]);
  const tree = await client.request("session.create", { projectId: project.id, workspace: "worktree", harness: "claude", draft: {} });
  expect(tree.cwd).not.toBe(project.path);
  server.teams.stopClock();
  const team = await client.request("team.create", { projectId: project.id, goal: "Test", agents: [{ harness: "claude", displayName: "Mira" }] });
  await client.request("session.mcpStatus", { sessionId: team.members[0]!.sessionId });
  const context = { harness: "claude" as const, projectId: projects[0]!.id };
  const read = () => client.request("nativeSettings.read", context);
  const change = async (scope: "user" | "project" | "local", ruleAction: "add" | "remove") => {
    const layer = (await read()).find(l => l.scope === scope)!;
    return client.request("nativeSettings.write", { ...context, edit: { scope, file: layer.file!, version: layer.version!,
      key: "permissions.deny", value: "Write", ruleAction } });
  };
  expect((await change("project", "add")).message).toMatch(/saved to the selected scope/i);
  expect((await read())[1]?.values["permissions.deny"]).toEqual(["Write"]);
  await change("project", "remove");
  expect((await read())[1]?.values["permissions.deny"]).toEqual([]);
  const rulesFile = (await read())[1]!.file!;
  writeFileSync(rulesFile, '{"permissions":{"deny":["Write", /* keep this note */ "Write "]}, "unknown": 9007199254740999}');
  await client.request("nativeSettings.write", { ...context, edit: { scope: "project", file: rulesFile,
    version: (await read())[1]!.version!, key: "permissions.deny", value: "Write ", ruleAction: "remove" } });
  expect((await read())[1]?.values["permissions.deny"]).toEqual(["Write"]);
  expect(readFileSync(rulesFile, "utf8")).toMatch(/\/\* keep this note \*\/.*9007199254740999/);
  await change("user", "add");
  expect((await read())[0]?.values["permissions.deny"]).toEqual(["Write"]);
  const local = (await read())[2]!;
  const edit = { scope: "local" as const, version: local.version!, file: local.file!, key: "model" as const, value: "haiku" };
  writeFileSync(join(userDir, "settings.json"), '{"model":"sonnet"}');
  await expect(client.request("nativeSettings.write", { ...context, edit: { ...edit, file: join(userDir, "settings.json") } })).rejects.toThrow("scope");
  expect((await client.request("nativeSettings.write", { ...context, edit })).message).toMatch(/next start/i);
  expect((await read())[0]).toMatchObject({ values: { model: "sonnet" }, overridden: { model: "Local" } });
  writeFileSync(local.file!, "{");
  expect((await read())[2]).toMatchObject({ note: expect.stringContaining("Cannot parse") });
  await expect(client.request("nativeSettings.write", { ...context, edit })).rejects.toThrow("Cannot parse");
  expect(readFileSync(local.file!, "utf8")).toBe("{");
});

it("exposes the loaded instructions reported by the fake session", async () => {
  const cwd = tempDir("terret-configuration-project-");
  const path = join(cwd, "AGENTS.override.md");
  writeFileSync(path, "Native override");
  class SourcesHarness extends FakeHarness {
    override async createSession(config: Parameters<FakeHarness["createSession"]>[0]) {
      const live = await super.createSession(config);
      return Object.assign(live, { instructionSources: async () => [{ path }] });
    }
  }
  const { client } = await start(tempDir("terret-configuration-data-"), new SourcesHarness("codex"));
  const project = await client.request("project.add", { path: cwd });
  const { id: sessionId } = await client.request("session.create", { projectId: project.id, harness: "codex", draft: {} });
  const listed = await client.request("instructions.list", { sessionId });
  expect(listed[0]).toMatchObject({ path, loaded: true, id: "project" });
  await expect(client.request("instructions.read", { sessionId, id: "project" })).resolves.toMatchObject({ text: "Native override" });
});

it.each(["claude", "codex"])("edits only %s instruction scopes with versioned atomic replacement", async harness => {
  const cwd = tempDir("terret-project-"), home = tempDir("terret-cli-home-");
  vi.stubEnv(harness === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME", home);
  cleanups.push(() => vi.unstubAllEnvs());
  const { client } = await start(tempDir("terret-data-"), new FakeHarness(harness));
  const project = await client.request("project.add", { path: cwd });
  const { id: sessionId } = await client.request("session.create", { projectId: project.id, harness, draft: {} });
  const files = () => client.request("instructions.list", { sessionId });
  expect((await files()).map(f => f.id)).toEqual(["user", "project"]);
  const name = harness === "claude" ? "CLAUDE.md" : "AGENTS.md";
  const paths = [join(home, name), join(cwd, name)];
  if (harness === "claude") {
    const memory = join(home, "projects", claudeProjectName(cwd), "memory");
    mkdirSync(memory, { recursive: true });
    mkdirSync(join(cwd, ".claude"));
    paths.push(join(cwd, ".claude", name), join(cwd, "CLAUDE.local.md"), join(memory, "topic.md"));
    writeFileSync(join(memory, "ignored.json"), "{}");
  }
  const fresh = await client.request("instructions.read", { sessionId, id: "project" });
  expect(fresh).toEqual({ text: "", version: null });
  expect((await client.request("instructions.save", { sessionId, id: "project", version: null, text: "created" })).saved).toBe(true);
  for (const path of paths) writeFileSync(path, "one\r\ntwo\r\n");
  const listed = await files();
  expect(listed.map(f => f.path)).toEqual(paths);
  for (const { id, path } of listed) {
    const ref = { sessionId, id };
    const read = await client.request("instructions.read", ref);
    expect(read.text).toBe("one\r\ntwo\r\n");
    const inode = statSync(path, { bigint: true }).ino;
    const edit = { ...ref, version: read.version, text: "a\nb\n" };
    const saved = await client.request("instructions.save", edit);
    expect(saved.saved).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("a\r\nb\r\n");
    expect(statSync(path, { bigint: true }).ino).not.toBe(inode);
    writeFileSync(path, "external");
    expect(await client.request("instructions.save", { ...edit, version: saved.revision.version })).toMatchObject({
      saved: false, revision: { text: "external" },
    });
    expect(readFileSync(path, "utf8")).toBe("external");
    expect(readdirSync(dirname(path)).some(n => n.endsWith(".tmp"))).toBe(false);
  }
  const linked = join(cwd, name);
  rmSync(linked);
  const other = join(home, "unrelated.txt");
  writeFileSync(other, "private fixture");
  linkSync(other, linked);
  await expect(client.request("instructions.read", { sessionId, id: "project" })).rejects.toThrow("unlinked");
  await expect(client.request("instructions.save", { sessionId, id: "project", version: null, text: "changed" })).rejects.toThrow("unlinked");
  expect(readFileSync(other, "utf8")).toBe("private fixture");
  if (harness === "claude") {
    const custom = join(home, "custom");
    mkdirSync(custom);
    writeFileSync(join(home, "settings.json"), JSON.stringify({ autoMemoryDirectory: custom }));
    writeFileSync(join(custom, "MEMORY.md"), "custom");
    expect((await files()).filter(f => f.scope === "Project memory").map(f => f.path)).toEqual([join(custom, "MEMORY.md")]);
  }
  await expect(client.request("instructions.read", { sessionId, id: "../outside.md" })).rejects.toThrow("no longer listed");
  expect(await client.request("session.memory", { sessionId, action: { kind: "status" } })).toBeNull();
});

it("serves live reasoning and tool previews, and reopens only their authoritative values", async () => {
  const data = tempDir("mgr-live-detail-");
  const first = await start(data);
  const { id: sessionId } = await first.client.request("session.create", { harness: "fake", draft: { mode: "default" }, input: text("hang") });
  const live = first.harness.sessions[0]!;
  const snapshot = (client = first.client) => client.request("session.subscribe", { sessionId });
  const base = { turnId: "t1", startedAt: 1, completedAt: null, status: "in_progress" } as const;
  const reasoning: Item = { ...base, kind: "reasoning", id: "r", text: "Summary" };
  const tool: Item = { ...base, kind: "tool", id: "c", name: "Bash", tool: "shell", title: "Bash", changes: [],
    exitCode: null, output: null, durationMs: null };
  live.channel.push({ type: "item.started", item: reasoning });
  live.channel.push({ type: "item.started", item: { ...tool, partialInput: "" } });
  live.channel.push({ type: "item.delta", itemId: "r", field: "rawContent", contentIndex: 0, delta: "Live thought" });
  live.channel.push({ type: "item.delta", itemId: "c", field: "partialInput", delta: '{"command":"' });
  await vi.waitFor(async () => expect((await snapshot()).view.items.slice(-2)).toMatchObject([
    { text: "Summary", rawContent: ["Live thought"] }, { partialInput: '{"command":"' },
  ]));
  const final: Item[] = [{ ...reasoning, text: "Final summary", rawContent: ["Final thought"], status: "completed" },
    { ...tool, title: "pwd", input: { command: "pwd" }, status: "completed" }];
  for (const item of final) live.channel.push({ type: "item.completed", item });
  await vi.waitFor(async () => expect((await snapshot()).view.items.slice(-2)).toEqual(final));
  await first.stop();
  const second = await start(data);
  expect((await snapshot(second.client)).view.items.slice(-2)).toEqual(final);
});

it("reads context on each open and returns the dated last breakdown while Claude is working", async () => {
  const { client, harness } = await start(tempDir("mgr-context-"), new FakeHarness("claude"));
  const { id: sessionId } = await client.request("session.create", { harness: "claude", draft: { mode: "default" } });
  const reading = { used: 42, window: 1000, recordedAt: 123, categories: [{ name: "Messages", tokens: 42, deferred: false }] };
  const readContextUsage = vi.fn().mockResolvedValueOnce({ ...reading, recordedAt: 100 }).mockResolvedValue(reading);
  Object.assign(harness.sessions[0]!, { readContextUsage });
  const open = () => client.request("usage.context", { sessionId });
  expect(await open()).toMatchObject({ cached: false, reading: { recordedAt: 100 } });
  expect(await open()).toEqual({ cached: false, reading });
  await client.request("session.send", { sessionId, input: text("hang") });
  await vi.waitFor(async () => expect((await client.request("session.subscribe", { sessionId })).view.status).toBe("working"));
  expect(await open()).toEqual({ cached: true, reading });
  expect(readContextUsage).toHaveBeenCalledTimes(2);
});

it("serves the latest Codex context notification, including partial readings", async () => {
  const { client, harness } = await start(tempDir("mgr-context-"), new FakeHarness("codex"));
  const { id: sessionId } = await client.request("session.create", { harness: "codex", draft: { mode: "ask" } });
  const open = () => client.request("usage.context", { sessionId });
  expect((await open()).reading).toBeNull();
  for (const window of [200_000, null]) {
    harness.sessions[0]!.channel.push({ type: "usage.updated", usage: {
      contextTokens: 321, contextWindow: window, contextReadAt: 123, inputTokens: 50_000, cachedInputTokens: 0,
      outputTokens: 500, reasoningTokens: 0, totalTokens: 50_500,
    } });
    await vi.waitFor(async () => expect(await open()).toEqual({ cached: true, reading: { used: 321, window, recordedAt: 123 } }));
  }
});

it("chooses Claude context by timestamp, invalidates a compacted breakdown and reads a dormant session from disk", async () => {
  const data = tempDir("mgr-context-"), first = await start(data, new FakeHarness("claude"));
  const { id: sessionId } = await first.client.request("session.create", { harness: "claude", draft: { mode: "default" } });
  const open = (client = first.client) => client.request("usage.context", { sessionId });
  const live = first.harness.sessions[0]!;
  const read = vi.fn().mockResolvedValue({ used: 10, window: 100, recordedAt: 10, categories: [] });
  Object.assign(live, { readContextUsage: read });
  expect(await open()).toMatchObject({ cached: false, reading: { recordedAt: 10 } });
  const totals = { used: 30, window: 100, recordedAt: 20 };
  live.channel.push({ type: "usage.updated", usage: { contextTokens: 30, contextWindow: 100, contextReadAt: 20,
    inputTokens: 30, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 30 } });
  await vi.waitFor(async () => expect(await open()).toEqual({ cached: true, reading: totals }));
  read.mockResolvedValueOnce({ used: 40, window: 100, recordedAt: 30, categories: [] });
  expect(await open()).toMatchObject({ cached: false, reading: { recordedAt: 30 } });
  read.mockRejectedValue(new Error("Busy"));
  live.channel.push({ type: "item.completed", item: { id: "compacted", kind: "compaction", turnId: null, startedAt: 1,
    status: "completed", completedAt: 2 } });
  await vi.waitFor(async () => expect(await open()).toEqual({ cached: true, reading: totals }));
  await first.stop();
  const second = await start(data, new FakeHarness("claude"));
  expect(await open(second.client)).toEqual({ cached: true, reading: totals, note: expect.stringContaining("Open the session") });
  expect(second.harness.sessions).toHaveLength(0);
});

it("continues delivering after a rewound child reports again or another child's store write fails", async () => {
  const logger = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
  const { client, harness, server } = await start(tempDir("mgr-child-rewind-"), new FakeHarness("codex"), logger);
  const { id: sessionId } = await client.request("session.create", { harness: "codex", draft: { mode: "ask" }, input: text("first") });
  const live = harness.sessions[0]!, snapshot = () => client.request("session.subscribe", { sessionId });
  const child = { id: "gone", kind: "thread", parentId: live.nativeId, rootTurnId: "t1", parentTurnId: "t1", title: "Inspect",
    status: "in_progress", stopId: "child-turn" } as const;
  live.channel.push({ type: "child.updated", child });
  await vi.waitFor(() => expect(server.sessions.lifecycle.isIdle()).toBe(false));
  await client.request("session.rewind", { sessionId, turnId: "t1", choices: { files: false, conversation: true } });
  const item: Item = { id: "reply", kind: "assistant_message", turnId: "c", status: "completed", startedAt: 1, completedAt: 2, text: "reply" };
  const write = vi.spyOn(server.sessions.repos.items, "saveChildItem").mockImplementationOnce(() => { throw Error("write failed"); });
  try {
    live.channel.push({ type: "child.updated", child });
    for (const childId of ["gone", "new"]) {
      if (childId === "new") live.channel.push({ type: "child.updated", child: { ...child, id: childId, rootTurnId: null } });
      live.channel.push({ type: "child.item", childId, event: { type: "item.completed", item } });
    }
    live.channel.push({ type: "item.completed", item });
    await vi.waitFor(async () => expect((await snapshot()).view).toMatchObject({ children: [{ id: "new", items: [] }], items: [item] }));
    expect(write).toHaveBeenCalledExactlyOnceWith(sessionId, "new", item);
    expect(logger.warn).toHaveBeenCalledWith("could not persist child event", expect.objectContaining({ childId: "new" }));
  } finally { write.mockRestore(); }
});

it.each(["claude", "codex"])("keeps an idle %s CLI with running children during native history reconciliation", async id => {
  const { server, client, harness } = await start(tempDir("mgr-child-idle-"), new FakeHarness(id));
  const project = await client.request("project.add", { path: tempDir("mgr-proj-") });
  const { id: sessionId } = await client.request("session.create", { projectId: project.id, harness: id, draft: { mode: "ask" }, input: text("delegate") });
  const live = harness.sessions[0]!;
  const child = { id: "work", kind: id === "claude" ? "task" : "thread", parentId: live.nativeId, rootTurnId: "t1",
    parentTurnId: "t1", title: "Investigate", status: "in_progress", stopId: "stop" } as const;
  live.channel.push({ type: "child.updated", child });
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(server.sessions, "test", sessionId).view.children).toHaveLength(1));
  harness.history.lookup.mockResolvedValue({ state: "gone" });
  await client.request("settings.set", { integrations: { syncConversations: true } });
  await server.sessions.history.run();
  expect(sessionOpsTranscript.subscribe(server.sessions, "test", sessionId).summary.nativeGone).toBe(true);
  expect(live.closed).toBe(false);
  expect((await client.request("session.list"))[0]!.busy).toBe(true);
  expect(server.sessions.lifecycle.isIdle()).toBe(false);
  live.channel.push({ type: "child.updated", child: { ...child, status: "completed", stopId: undefined } });
  await vi.waitFor(() => expect(server.sessions.lifecycle.isIdle()).toBe(true));
  expect((await client.request("session.list"))[0]!.busy).toBeUndefined();
});

it("groups reported turns by local calendar day across sessions and by session across days", async () => {
  const first = await start(tempDir("mgr-usage-history-"), new FakeHarness("claude"));
  const { client, harness } = first;
  const create = () => client.request("session.create", { harness: "claude", draft: { mode: "ask" } });
  const a = await create(), b = await create();
  const usage = { inputTokens: 900, cachedInputTokens: 100, outputTokens: 200, reasoningTokens: 0,
    totalTokens: 1200, contextTokens: null, contextWindow: null };
  const report = (session: number, turnId: string, inputTokens: number, costUsd?: number) =>
    harness.sessions[session]!.channel.push({ type: "usage.updated", usage, turn: { turnId, inputTokens, costUsd } });
  const clock = vi.spyOn(Date, "now");
  try {
    clock.mockReturnValue(new Date(2026, 0, 1, 23, 59).getTime());
    report(0, "one", 20, 0);
    report(1, "one", 10, 0.25);
    await vi.waitFor(async () => expect((await client.request("usage.history", { harness: "claude" })).days)
      .toMatchObject([{ key: "2026-01-01", turns: 2, inputTokens: 30, costUsd: 0.25 }]));
    clock.mockReturnValue(new Date(2026, 0, 2, 0, 1).getTime());
    report(0, "one", 25, 0);
    report(0, "two", 5);
    await vi.waitFor(async () => expect(await client.request("usage.history", { harness: "claude" })).toMatchObject({
      days: [{ key: "2026-01-02", turns: 1, inputTokens: 5, costUsd: null },
        { key: "2026-01-01", turns: 2, inputTokens: 35, costUsd: 0.25 }],
      sessions: [{ key: a.id, turns: 2, inputTokens: 30, pricedTurns: 1, costUsd: 0 },
        { key: b.id, turns: 1, inputTokens: 10, pricedTurns: 1, costUsd: 0.25 }],
    }));
    expect(await client.request("usage.turns", { sessionId: a.id })).toMatchObject([{ turnId: "two" }, { turnId: "one" }]);
    expect(await client.request("usage.history", { harness: "codex" })).toEqual({ days: [], sessions: [], projects: [], harnesses: [], daily: [] });
    const recent = await client.request("usage.history", { since: new Date(2026, 0, 2).getTime() });
    expect(recent).toMatchObject({ sessions: [{ key: a.id, turns: 1 }], projects: [{ key: a.projectId, turns: 1, inputTokens: 5 }],
      harnesses: [{ key: "claude", turns: 1 }], daily: [{ day: "2026-01-02", harness: "claude" }] });
  } finally { clock.mockRestore(); }
});

it.each(["claude", "codex"])("pages %s turns independently per window and acts on an unloaded prompt", async harnessId => {
  const { client, server, harness } = await start(tempDir("mgr-pages-"), new FakeHarness(harnessId));
  const project = await client.request("project.add", { path: tempDir("mgr-pages-project-") });
  const { id: sessionId } = await client.request("session.create", { projectId: project.id, harness: harnessId, draft: { mode: "ask" } });
  const live = harness.sessions[0]!;
  const row = (id: string, turnId: string) => ({ id, turnId, startedAt: null, completedAt: null, status: "completed" as const });
  const review = { id: "old-comment", paths: ["src/first.ts"] };
  const first: Item = { ...row("prompt", "one"), kind: "user_message", input: [{ type: "text", text: "Original prompt", review }] };
  const old: Item = { ...row("old", "one"), kind: "assistant_message", text: "Original reply" };
  const recent: Item = { ...row("now", "two"), kind: "user_message", input: text("Recent prompt") };
  for (const item of [first, old, recent]) live.channel.push({ type: "item.completed", item });
  for (let i = 0; i < 105; i++) live.channel.push({ type: "item.completed", item: {
    ...row("step-" + i, "two"), kind: "reasoning", text: "step " + i,
  } });
  const subscribe = () => client.request("session.subscribe", { sessionId });
  await vi.waitFor(async () => expect((await subscribe()).view.items.at(-1)?.id).toBe("step-104"), { timeout: 5000 });
  const snap = await subscribe();
  expect(snap.start).toBe(2);
  expect(snap.view.items[0]).toEqual(recent);
  expect(snap.history.turns[0]).toMatchObject({ turnId: "one", prompt: first.input, forkAfter: true });
  expect(snap.history.reviews).toEqual({ prompt: [review] });
  const other = new TerretClient({ url: "ws://127.0.0.1:" + server.port, token: server.token, client: { kind: "test", name: "other" } });
  await other.connect();
  cleanups.push(() => other.close());
  const otherSnap = await other.request("session.subscribe", { sessionId });
  const params = { sessionId, snapshotSeq: otherSnap.seq, target: { kind: "older" as const, before: otherSnap.start } };
  expect((await readHistoryPage(other, params)).items).toEqual([first, old]);
  await expect(other.request("session.loadPage", params)).rejects.toThrow("page has changed");
  const marker = vi.fn(), events = vi.fn(), expanded = vi.fn();
  client.on("session.olderChanged", marker);
  client.on("session.event", events);
  other.on("session.event", expanded);
  const updated = { ...old, text: "Changed old output" };
  live.channel.push({ type: "item.updated", item: updated });
  await vi.waitFor(() => expect(marker).toHaveBeenCalledWith(expect.objectContaining({ sessionId, position: 1 })));
  expect(JSON.stringify(marker.mock.calls)).not.toContain(updated.text);
  expect(JSON.stringify(events.mock.calls)).not.toContain(updated.text);
  await vi.waitFor(() => expect(expanded).toHaveBeenCalledWith(expect.objectContaining({ position: 1, event: { type: "item.updated", item: updated } })));
  live.channel.push({ type: "item.updated", item: { ...updated, turnId: "reassigned" } });
  await vi.waitFor(() => expect(marker.mock.calls.at(-1)?.[0].history.turns).toEqual(expect.arrayContaining([
    expect.objectContaining({ turnId: "reassigned", forkAfter: true }), expect.objectContaining({ turnId: "one", forkAfter: false }),
  ])));
  live.channel.push({ type: "item.updated", item: updated });
  await vi.waitFor(() => expect(marker.mock.calls.at(-1)?.[0].history.removedTurn).toBe("reassigned"));
  expect(JSON.stringify(marker.mock.calls)).not.toContain(updated.text);
  const tail = { ...old, ...row("streaming", "two"), text: "" };
  live.channel.push({ type: "item.started", item: tail });
  live.channel.push({ type: "item.delta", itemId: tail.id, field: "text", delta: "New output" });
  await vi.waitFor(() => expect(events.mock.calls.some(([e]) => e.event.type === "item.delta")).toBe(true));

  Object.assign(live, { fork: async () => ({ harness: harnessId, nativeId: "fork", cwd: live.cwd }) });
  const fork = await client.request("session.fork", { sessionId, point: { turnId: "one", position: "after" } });
  expect((await client.request("session.subscribe", { sessionId: fork.id })).view.items.map(i => i.id)).toEqual([first.id, old.id]);
  const compaction: Item = { ...row("compact", "two"), kind: "compaction" };
  live.channel.push({ type: "item.completed", item: compaction });
  await vi.waitFor(() => expect(events.mock.calls.find(([e]) => e.event.item?.id === "compact")?.[0].history.compacted)
    .toEqual(harnessId === "claude" ? ["one", "two"] : []));
  expect((await subscribe()).history.compacted).toEqual(harnessId === "claude" ? ["one", "two"] : []);
  if (harnessId === "claude") {
    await expect(client.request("session.fork", { sessionId, point: { turnId: "one", position: "before" } })).rejects.toThrow("compaction");
    live.channel.push({ type: "item.updated", item: { ...compaction, status: "failed" } });
    await vi.waitFor(() => expect(events.mock.calls.at(-1)?.[0].history?.compacted).toEqual([]));
  }
  await expect(client.request("session.rewind", { sessionId, turnId: "one", choices: { conversation: true, files: false } }))
    .resolves.toMatchObject({ conversation: true });
  await expect(client.request("session.loadPage", { ...params, snapshotSeq: snap.seq })).rejects.toThrow("conversation has changed");
  expect((await subscribe()).view.items).toEqual([]);
});

it("persists child history independently, validates Stop and creates a normal fork of the child", async () => {
  const data = tempDir("mgr-child-history-");
  const owner = new FakeHarness("codex");
  const first = await start(data, new FakeHarness("claude"), undefined, [owner]);
  const { client, harness } = first;
  const { id: sessionId } = await client.request("session.create", { harness: "claude", draft: { mode: "ask" }, input: text("hang") });
  await client.request("session.create", { harness: "codex", draft: { mode: "ask" } });
  const live = harness.sessions[0]!;
  const fork = vi.fn(async () => ({ harness: "codex", cwd: live.cwd, nativeId: "new-thread" }));
  const stopChild = vi.fn(async () => {});
  const parentStop = vi.fn(), parentFork = vi.fn();
  Object.assign(live, { fork: parentFork, stopChild: parentStop });
  Object.assign(owner.sessions[0]!, { fork, stopChild });
  const child = { id: "child", kind: "thread", title: "Inspect", parentId: live.nativeId, parentTurnId: "t1", rootTurnId: "t1",
    ownerNativeId: owner.sessions[0]!.nativeId, forkId: "child-target", cwd: owner.sessions[0]!.cwd,
    subagent: { harness: "codex", model: "child-model" }, startedAt: 12, agentNickname: "Maple", status: "in_progress", stopId: "c1" } as const;
  const item: Item = { kind: "assistant_message", id: "t1-a", turnId: "c1", status: "completed", text: "Child reply", startedAt: 1, completedAt: 2 };
  const snapshot = (reader = client) => reader.request("session.subscribe", { sessionId });
  await snapshot();
  const childEvents = vi.fn(), childAvailable = vi.fn();
  client.on("session.event", e => { if (e.event.type === "child.item") childEvents(e.event); });
  client.on("session.childHasItems", childAvailable);
  live.channel.push({ type: "child.updated", child });
  live.channel.push({ type: "child.item", childId: child.id, event: { type: "item.completed", item } });
  await vi.waitFor(() => expect(childAvailable).toHaveBeenCalledWith(expect.objectContaining({ childId: child.id })));
  expect(childEvents).not.toHaveBeenCalled();
  await vi.waitFor(async () => expect(await snapshot()).toMatchObject({ childrenWithItems: [child.id], view: { children: [{ items: [] }] } }));
  const expand = async (reader = client) => readHistoryPage(reader, { sessionId, snapshotSeq: (await snapshot(reader)).seq,
    target: { kind: "child", childId: child.id } });
  expect((await expand()).items).toEqual([item]);
  live.channel.push({ type: "child.item", childId: child.id, event: { type: "item.updated", item } });
  await vi.waitFor(() => expect(childEvents).toHaveBeenCalledWith(expect.objectContaining({ event: { type: "item.updated", item } })));
  await expect(client.request("session.stopChild", { sessionId, childId: "child", stopId: "wrong" })).rejects.toThrow();
  await client.request("session.stopChild", { sessionId, childId: "child", stopId: "c1" });
  expect(stopChild).toHaveBeenCalledExactlyOnceWith("child", "c1");
  await expect(client.request("session.fork", { sessionId, childId: live.nativeId })).rejects.toThrow();
  const created = await client.request("session.fork", { sessionId, childId: "child" });
  expect(created).toMatchObject({ nativeId: "new-thread", harness: "codex" });
  expect(fork).toHaveBeenCalledWith(undefined, expect.any(Array), "child-target");
  expect(parentFork).not.toHaveBeenCalled();
  expect(parentStop).not.toHaveBeenCalled();
  expect((await client.request("session.subscribe", { sessionId: created.id })).view.items).toEqual([item]);
  expect((await snapshot()).view).toMatchObject({ activeTurnId: "t1", status: "working" });
  const partial = { ...item, id: "stream", status: "in_progress" as const, text: "", completedAt: null };
  live.channel.push({ type: "child.item", childId: child.id, event: { type: "item.started", item: partial } });
  live.channel.push({ type: "child.item", childId: child.id, event: { type: "item.delta", itemId: partial.id, field: "text", delta: "Still reading" } });
  const finished = vi.fn();
  client.on("session.subagentFinished", finished);
  live.channel.push({ type: "child.updated", child: { ...child, id: "other" } });
  await vi.waitFor(async () => expect((await snapshot()).summary.runningSubagents).toBe(2));
  for (let i = 0; i < 2; i++) live.channel.push({ type: "child.updated", child: { ...child, id: "other", status: "failed", stopId: undefined } });
  await vi.waitFor(() => expect(finished).toHaveBeenCalledExactlyOnceWith({ sessionId, status: "failed", title: child.title }));
  await expect(client.request("session.archive", { sessionId, archived: true })).rejects.toThrow(/running subagents/);
  await expect(client.request("session.delete", { sessionId })).rejects.toThrow(/running subagents/);
  writeFileSync(join(child.cwd, "cited.ts"), "child copy");
  writeFileSync(join(live.cwd, "cited.ts"), "parent copy");
  expect((await client.request("files.read", { sessionId, childId: child.id, path: "cited.ts" })).lines).toEqual(["child copy"]);
  await expect(client.request("files.read", { sessionId, childId: child.id, path: join(live.cwd, "cited.ts") })).rejects.toThrow(/outside/);
  live.channel.push({ type: "child.updated", child: { ...child, id: "fast", status: "completed" } });
  await vi.waitFor(() => expect(finished).toHaveBeenCalledTimes(2));
  await first.stop();
  const recovered = new FakeHarness("codex");
  const second = await start(data, new FakeHarness("claude"), undefined, [recovered]);
  expect(await second.client.request("session.list")).toContainEqual(expect.objectContaining({ id: sessionId, runningSubagents: 0 }));
  expect((await snapshot(second.client)).view.children[0]).toMatchObject({ id: "child", items: [], status: "in_progress",
    detached: true, startedAt: 12, subagent: { harness: "codex", model: "child-model" } });
  expect((await expand(second.client)).items).toEqual([item, { ...partial, text: "Still reading" }]);
  expect((await snapshot(second.client)).view.children?.[0]?.stopId).toBeUndefined();
  const final = { ...partial, text: "Finished offline", status: "completed" as const, completedAt: 100 };
  const readChildHistory = vi.fn(async () => [{ ...child, status: "completed", completedAt: 100, items: [final] }]);
  Object.assign(recovered.history, { readChildren: readChildHistory });
  const offlineAlert = vi.fn();
  second.client.on("session.subagentFinished", offlineAlert);
  expect((await snapshot(second.client)).view.children[0]).toMatchObject({ status: "completed", completedAt: 100 });
  expect(readChildHistory).toHaveBeenCalledOnce();
  expect((await expand(second.client)).items).toEqual([item, final]);
  expect(offlineAlert).not.toHaveBeenCalled();
});

it.each(["claude", "codex"] as const)("validates and routes a %s review to its session", async id => {
  const { client, harness } = await start(tempDir("mgr-code-review-"), new FakeHarness(id));
  const { id: sessionId } = await client.request("session.create", { harness: id, draft: { mode: "ask" } });
  const review = vi.fn(async () => ({ turnId: "r1" }));
  Object.assign(harness.sessions[0]!, { review });
  const claude = { harness: "claude", target: { type: "currentDiff" }, effort: "high" } as const;
  const codex = { harness: "codex", target: { type: "custom", instructions: "Check error handling." } } as const;
  await expect(client.request("session.review", { sessionId, review: id === "claude" ? codex : claude })).rejects.toThrow("unavailable");
  await expect(client.request("session.review", { sessionId, review: { ...claude, target: { type: "path", path: "src --post" } } })).rejects.toThrow("Invalid params");
  const choice = id === "claude" ? claude : codex;
  await client.request("session.review", { sessionId, review: choice });
  expect(review).toHaveBeenCalledExactlyOnceWith(choice, { beforeDispatch: expect.any(Function) });
});

it("checks the Codex review branch against refs in the session repository", async () => {
  const { harness, client } = await start(tempDir("mgr-code-review-"), new FakeHarness("codex"));
  const cwd = tempDir("mgr-review-project-");
  await git(cwd, ["init", "-q", "-b", "main"]);
  await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "init"]);
  const project = await client.request("project.add", { path: cwd });
  const { id: sessionId } = await client.request("session.create", { projectId: project.id, harness: "codex", draft: { mode: "ask" } });
  const review = vi.fn(async () => ({ turnId: "r1" }));
  Object.assign(harness.sessions[0]!, { review });
  const run = (branch: string) => client.request("session.review", { sessionId, review: { harness: "codex", target: { type: "baseBranch", branch } } });
  await expect(run("--all")).rejects.toThrow("Invalid params");
  await expect(run("refs/heads/gone")).rejects.toThrow(/branch no longer exists/);
  expect(review).not.toHaveBeenCalled();
  await run("refs/heads/main");
  expect(review).toHaveBeenCalledOnce();
});

it("deletes a shared Codex copy when its last session is deleted, including after restart", async () => {
  const data = tempDir("mgr-copy-data-"), cwd = tempDir("mgr-copy-project-");
  const first = await start(data, new FakeHarness("codex"));
  const launch = vi.spyOn(first.harness, "createSession");
  const project = await first.client.request("project.add", { path: cwd });
  const create = () => first.client.request("session.create", { projectId: project.id, harness: "codex", draft: { mode: "ask" } });
  const a = await create(), b = await create();
  const source = join(tempDir("mgr-copy-src-"), "shared.md");
  writeFileSync(source, "shared");
  const copy = launch.mock.calls[0]![0].documents!.copies!.copy(source, "shared.md", cwd).path;
  launch.mock.calls[1]![0].documents!.copies!.retain(copy);
  const rollback = launch.mock.calls[0]![0].documents!.copies!.retain(copy);
  rollback!();
  expect(readFileSync(copy, "utf8")).toBe("shared");
  expect(readFileSync(join(cwd, ".terret-attachments", ".gitignore"), "utf8")).toBe("*\n");
  await first.stop();
  const next = await start(data, new FakeHarness("codex"));
  await next.client.request("session.delete", { sessionId: a.id });
  expect(readFileSync(copy, "utf8")).toBe("shared");
  await next.client.request("session.delete", { sessionId: b.id });
  expect(existsSync(copy)).toBe(false);
});

it.each(["claude", "codex"])("retains %s document preview metadata across a server restart", async id => {
  const root = tempDir("mgr-document-preview-");
  const first = await start(root, new FakeHarness(id));
  const input: UserInput = [...text("Read this"), { type: "document", path: join(root, "saved.pdf"),
    name: "Quarterly report.pdf", mediaType: "application/pdf", size: 3141, pages: 3 }];
  const { id: sessionId } = await first.client.request("session.create", { harness: id, draft: { mode: "ask" }, input });
  await vi.waitFor(async () => expect((await first.client.request("session.subscribe", { sessionId })).view.items[0]).toMatchObject({ input }));
  await first.stop();
  const next = await start(root, new FakeHarness(id));
  expect((await next.client.request("session.subscribe", { sessionId })).view.items[0]).toMatchObject({ kind: "user_message", input });
});

describe("durable Codex questions", () => {
  const question: QuestionItem = { id: "question-1", turnId: "t1", kind: "question", delivery: "open", status: "completed",
    requestId: "17", startedAt: null, completedAt: null, questions: [
      { id: "db", header: "", question: "Which database?", options: [], allowOther: true, multiSelect: false, secret: false },
    ] };
  const answers = { db: ["SQLite"] };
  const input = text("Which database?\nSQLite");
  async function open(questionItem = question) {
    const root = tempDir("mgr-question-");
    const running = await start(root, new FakeHarness("codex"));
    const { client, harness } = running;
    const { id: sessionId } = await client.request("session.create", { harness: "codex", draft: { mode: "ask" }, input: text("hang") });
    const live = harness.sessions[0]!;
    live.channel.push({ type: "item.completed", item: questionItem });
    const ref = { sessionId };
    const params = { ...ref, itemId: question.id, answers };
    const item = async (reader = client) => (await reader.request("session.subscribe", ref)).view.items.find(i => i.id === question.id);
    await vi.waitFor(async () => expect(await item()).toEqual(questionItem));
    return { ...running, root, live, ref, params, item };
  }

  it("sends secret answers only to the waiting request and never stores or queues them", async () => {
    const secret = { ...question, questions: question.questions.map(q => ({ ...q, secret: true })) };
    const { client, server, live, params, ref, item } = await open(secret);
    const answerQuestion = vi.fn(async () => false);
    const respond = vi.spyOn(live, "respond");
    Object.assign(live, { answerQuestion });
    const privateAnswers = { db: ["private-value"] };
    await client.request("session.answerQuestion", { ...params, answers: privateAnswers });
    expect(answerQuestion).toHaveBeenCalledOnce();
    expect(await item()).toMatchObject({ delivery: "closed" });
    expect(await client.request("session.queue.list", ref)).toEqual([]);
    live.channel.push({ type: "request.opened", request: { id: "private-request", kind: "question", itemId: null, turnId: "t1",
      defaultToNo: false, reason: null, questions: secret.questions } });
    await vi.waitFor(async () => expect((await client.request("session.subscribe", ref)).view.requests).toHaveLength(1));
    await client.request("session.respond", { ...ref, requestId: "private-request", response: { kind: "answers", answers: privateAnswers } });
    expect(respond).toHaveBeenCalledWith("private-request", { kind: "answers", answers: privateAnswers });
    expect(JSON.stringify(server.sessions.repos.items.listItems(ref.sessionId))).not.toContain("private-value");
    expect(JSON.stringify((await client.request("session.subscribe", ref)).view)).not.toContain("private-value");
  });

  it("refuses a secret answer that has no waiting request", async () => {
    const secret = { ...question, requestId: undefined, questions: question.questions.map(q => ({ ...q, secret: true })) };
    const { client, live, params } = await open(secret);
    const answerQuestion = vi.fn(async () => true);
    Object.assign(live, { answerQuestion });
    await expect(client.request("session.answerQuestion", { ...params, answers: { db: ["private-value"] } }))
      .rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    expect(answerQuestion).not.toHaveBeenCalled();
  });

  it("answers the pending request once and preserves the receipt through a native replay", async () => {
    const { client, live, params, item } = await open();
    const answerQuestion = vi.fn(async () => true);
    Object.assign(live, { answerQuestion });
    await Promise.all([client.request("session.answerQuestion", params), client.request("session.answerQuestion", params)]);
    expect(answerQuestion).toHaveBeenCalledExactlyOnceWith(question, answers, input);
    live.channel.push({ type: "item.completed", item: question });
    expect(await item()).toMatchObject({ delivery: "answered", answers });
    expect(live.sent).toEqual([text("hang")]);
  });

  it("restores an open question after resubscription and server restart, then resumes with the answer", async () => {
    const { client, stop, root, live, params, ref, item } = await open();
    live.reply("t1", "done");
    await client.request("session.unsubscribe", ref);
    expect(await item()).toEqual(question);
    await stop();
    const next = await start(root, new FakeHarness("codex"));
    expect(await item(next.client)).toEqual(question);
    expect(next.harness.sessions).toHaveLength(0);
    await next.client.request("session.answerQuestion", params);
    expect(next.harness.resumed).toMatchObject([{ nativeId: live.nativeId }]);
    expect(next.harness.sessions[0]!.sent).toEqual([input]);
    expect(await item(next.client)).toMatchObject({ delivery: "answered", answers });
  });

  it.each(["send", "fail", "cancel"])("keeps the answer behind earlier input while another turn runs (%s)", async action => {
    const { client, live, params, ref, item } = await open();
    live.reply("t1", "done");
    await client.request("session.send", { ...ref, input: text("hang") });
    await client.request("session.send", { ...ref, input: text("first") });
    await client.request("session.answerQuestion", params);
    const queue = await client.request("session.queue.list", ref);
    expect(queue.map(row => row.input)).toEqual([text("first"), input]);
    expect(await item()).toMatchObject({ delivery: "queued", answers });
    if (action === "cancel") await client.request("session.queue.cancel", { ...ref, id: queue[1]!.id });
    if (action === "fail") {
      const send = live.send.bind(live);
      vi.spyOn(live, "send").mockImplementation(async value => {
        if (JSON.stringify(value) === JSON.stringify(input)) throw new Error("Could not resume");
        return send(value);
      });
    }
    live.reply("t2", "done");
    if (action === "send") {
      await vi.waitFor(async () => expect(await item()).toMatchObject({ delivery: "answered", answers }));
      expect(live.sent.slice(2)).toEqual([text("first"), input]);
    } else {
      const detail = action === "fail" ? "Could not resume" : "The queued answer was removed.";
      await vi.waitFor(async () => expect(await item()).toMatchObject({ delivery: "open", answers, detail }));
      expect(await item()).not.toHaveProperty("queueId");
      const edited = { db: ["Postgres"] };
      await client.request("session.answerQuestion", { ...params, answers: edited });
      expect(await item()).toMatchObject({ delivery: "answered", answers: edited });
      expect(await item()).not.toHaveProperty("detail");
      expect(live.sent.slice(2)).toEqual([text("first"), text("Which database?\nPostgres")]);
    }
  });

  it("retains the answers and the steer error through replay until a retry succeeds", async () => {
    const { client, live, params, item } = await open();
    const answerQuestion = vi.fn().mockRejectedValueOnce(new Error("Could not steer the turn")).mockResolvedValueOnce(true);
    Object.assign(live, { answerQuestion });
    await client.request("session.answerQuestion", params);
    const retry = { delivery: "open", answers, detail: "Could not steer the turn" };
    expect(await item()).toMatchObject(retry);
    live.channel.push({ type: "item.completed", item: question });
    expect(await item()).toMatchObject(retry);
    await client.request("session.answerQuestion", params);
    expect(await item()).toMatchObject({ delivery: "answered", answers });
    expect(await item()).not.toHaveProperty("detail");
    expect(live.sent).toEqual([text("hang")]);
  });

  it("retries an immediate next-turn delivery failure after sign-in", async () => {
    const { client, live, params, item } = await open();
    live.reply("t1", "done");
    vi.spyOn(live, "send").mockRejectedValueOnce(new Error("Sign in to Codex"));
    await client.request("session.answerQuestion", params);
    expect(await item()).toMatchObject({ delivery: "open", detail: "Sign in to Codex", answers });
    await client.request("session.answerQuestion", params);
    expect(await item()).toMatchObject({ delivery: "answered", answers });
    expect(live.sent).toEqual([text("hang"), input]);
  });

  it("retains the answer during archive and sends it once the session is unarchived", async () => {
    const { client, live, harness, ref, params, item } = await open();
    live.reply("t1", "done");
    const close = live.close.bind(live);
    let finish!: () => void;
    const closing = new Promise<void>(resolve => { finish = resolve; });
    const wait = vi.spyOn(live, "close").mockImplementation(async () => { await closing; await close(); });
    const archive = client.request("session.archive", { ...ref, archived: true });
    try {
      await vi.waitFor(() => expect(wait).toHaveBeenCalled());
      await client.request("session.answerQuestion", params);
      expect(await item()).toMatchObject({ delivery: "open", detail: "The session is closing.", answers });
    } finally {
      finish();
      await archive;
    }
    await client.request("session.answerQuestion", params);
    expect(await item()).toMatchObject({ delivery: "open", detail: "Unarchive this session to send the answer.", answers });
    await client.request("session.archive", { ...ref, archived: false });
    await client.request("session.answerQuestion", params);
    expect(await item()).toMatchObject({ delivery: "answered", answers });
    expect(harness.sessions[1]!.sent).toEqual([input]);
  });

  it("restores an unconfirmed submission as an editable answer after restart", async () => {
    const { root, stop, ref, live, params, item } = await open();
    live.reply("t1", "done");
    await stop();
    const store = Store.open(join(root, "state.sqlite3"));
    try {
      new Repos(store).items.upsertItem(ref.sessionId, question.id, question.turnId, { ...question, delivery: "sending", answers });
    } finally { store.close(); }
    const next = await start(root, new FakeHarness("codex"));
    expect(await item(next.client)).toMatchObject({ delivery: "open", answers, detail: expect.stringContaining("restart") });
    expect(next.harness.sessions).toHaveLength(0);
    await next.client.request("session.answerQuestion", params);
    expect(next.harness.sessions[0]!.sent).toEqual([input]);
    expect(await item(next.client)).toMatchObject({ delivery: "answered", answers });
  });

  it("recovers a queued answer with its transcript receipt and never enqueues a retry twice", async () => {
    const { client, root, stop, ref, params, live, item } = await open();
    live.reply("t1", "done");
    await client.request("session.send", { ...ref, input: text("hang") });
    await client.request("session.answerQuestion", params);
    await stop();
    const next = await start(root, new FakeHarness("codex"));
    expect(await item(next.client)).toMatchObject({ delivery: "queued", answers });
    await next.client.request("session.answerQuestion", params);
    expect(await next.client.request("session.queue.list", ref)).toMatchObject([{ held: true, input }]);
    await next.client.request("session.send", { ...ref, input: text("continue") });
    await vi.waitFor(() => expect(next.harness.sessions[0]?.sent).toEqual([input, text("continue")]));
    expect(await item(next.client)).toMatchObject({ delivery: "answered", answers });
  });

  it("keeps the answer from a stale form when Codex withdraws its request", async () => {
    const { client, live, params, item } = await open();
    live.channel.push({ type: "item.updated", item: { ...question, delivery: "closed", detail: "Codex withdrew this question." } });
    await client.request("session.answerQuestion", params);
    expect(await item()).toMatchObject({ delivery: "closed", answers, detail: "Codex withdrew this question." });
    expect(live.sent).toEqual([text("hang")]);
  });

  it("closes the question and removes its queued answer when Codex history is gone", async () => {
    const { client, live, params, ref, item } = await open();
    live.reply("t1", "done");
    await client.request("session.send", { ...ref, input: text("hang") });
    await client.request("session.answerQuestion", params);
    expect(await item()).toMatchObject({ delivery: "queued", answers });
    await client.request("settings.set", { integrations: { syncConversations: true } });
    await vi.waitFor(async () => expect(await item()).toMatchObject({ delivery: "closed", answers, detail: expect.stringContaining("no longer available") }));
    expect(await client.request("session.queue.list", ref)).toEqual([]);
    await client.request("session.answerQuestion", params);
    expect(live.sent).toEqual([text("hang"), text("hang")]);
  });
});

it.each(["claude", "codex"])("validates %s MCP form answers before forwarding an RPC response", async id => {
  const { client, harness } = await start(tempDir("mgr-mcp-form-"), new FakeHarness(id));
  const { id: sessionId } = await client.request("session.create", { harness: id, draft: { mode: "ask" } });
  const live = harness.sessions[0]!;
  const request = { id: "form", kind: "mcp_elicitation", mode: "form", server: "calendar", message: "Choose",
    turnId: null, itemId: null, reason: null, defaultToNo: false } as const;
  const schema = { type: "object", properties: {
    count: { type: "integer", minimum: 0, maximum: 3 }, enabled: { type: "boolean" },
    choice: { type: "string", enum: [""] }, owner: { type: "string", oneOf: [{ const: "me", title: "My account" }] },
    name: { type: "string", minLength: 1, maxLength: 2 }, email: { type: "string", format: "email" },
    uri: { type: "string", format: "uri" }, date: { type: "string", format: "date" }, time: { type: "string", format: "date-time" },
    rate: { type: "number", maximum: 1 },
  }, required: ["count", "enabled", "choice"] };
  live.channel.push({ type: "request.opened", request: { ...request, schema } });
  const respond = (response: RequestResponse) => client.request("session.respond", { sessionId, requestId: request.id, response });
  const requests = async () => (await client.request("session.subscribe", { sessionId })).view.requests;
  expect(await requests()).toEqual([{ ...request, schema }]);
  await expect(respond({ kind: "decision", decision: "allow" })).rejects.toThrow(/Submit the MCP form/);
  await expect(respond({ kind: "elicitation", action: "accept" })).rejects.toThrow(/form answers/);
  const valid = { count: 0, enabled: false, choice: "", owner: "me", name: "🌱🌱", rate: 0.25 };
  const invalid: [Record<string, string | number | boolean>, string][] = [
    [{}, "count"], [{ count: 0, choice: "" }, "enabled"], [{ ...valid, count: "2" }, "count"],
    [{ ...valid, count: 0.5 }, "count"], [{ ...valid, count: -1 }, "count"], [{ ...valid, rate: 1.1 }, "rate"],
    [{ ...valid, enabled: "false" }, "enabled"], [{ ...valid, choice: "0" }, "choice"], [{ ...valid, owner: "My account" }, "owner"],
    [{ ...valid, name: false }, "name"], [{ ...valid, name: "" }, "name"], [{ ...valid, name: "abc" }, "name"],
    [{ ...valid, email: "example.org" }, "email"], [{ ...valid, uri: "relative" }, "uri"], [{ ...valid, date: "2023-02-29" }, "date"],
    [{ ...valid, time: "12:00" }, "time"], [{ ...valid, extra: "unsolicited" }, "extra"],
  ];
  for (const [content, field] of invalid) {
    await expect(respond({ kind: "elicitation", action: "accept", content })).rejects.toMatchObject({
      code: ErrorCode.InvalidParams, message: expect.stringContaining(field),
    });
  }
  expect(live.responses).toEqual([]);
  expect(await requests()).toEqual([{ ...request, schema }]);
  const response = { kind: "elicitation", action: "accept", content: valid } as const;
  await respond(response);
  expect(live.responses).toEqual([{ id: request.id, response }]);
  expect(await requests()).toEqual([]);

  for (const action of ["decline", "cancel"] as const) {
    live.channel.push({ type: "request.opened", request: { ...request, schema: { type: "object", properties: { files: { type: "array" } } } } });
    await expect(respond({ kind: "elicitation", action: "accept", content: {} })).rejects.toThrow(/schema/);
    await respond({ kind: "elicitation", action });
    expect(live.responses.at(-1)?.response).toEqual({ kind: "elicitation", action });
  }
});

it.each(["codex", "claude"])("keeps %s MCP choices scoped to one session across a Terret restart", async harnessId => {
  const data = tempDir("mgr-mcp-"), folder = tempDir("mgr-mcp-project-");
  const configFolder = join(folder, harnessId === "claude" ? ".claude" : ".codex");
  mkdirSync(configFolder);
  const filename = harnessId === "claude" ? "settings.json" : "config.toml";
  const contents = harnessId === "claude" ? "{}\n" : "[mcp_servers.calendar]\ncommand = 'calendar'\n";
  writeFileSync(join(configFolder, filename), contents);
  const first = await start(data, new FakeHarness(harnessId));
  const { client, harness } = first;
  const project = await client.request("project.add", { path: folder });
  const create = () => client.request("session.create", { projectId: project.id, harness: harnessId, draft: { mode: "ask" } });
  const { id: sessionId } = await create(), other = await create();
  const live = harness.sessions[0]!;
  const defaults = new Map([["calendar", true], ["terret", true]]);
  const native = { mcpDefaults: async () => defaults };
  const status = { name: "calendar", status: "connected", enabled: true };
  Object.assign(live, { configuration: { ...native, mcpStatus: async () => [status, { ...status, name: "terret" }] } });
  Object.assign(harness.sessions[1]!, { configuration: { ...native, mcpStatus: async () => [status] } });
  const rows = () => client.request("session.mcpStatus", { sessionId });
  expect((await rows()).find(r => r.name === "terret")?.enabled).toBeUndefined();
  await expect(client.request("session.mcpToggle", { sessionId, name: "terret", enabled: false })).rejects.toThrow("cannot be toggled");
  await client.request("session.mcpToggle", { sessionId, name: "calendar", enabled: false });
  expect(await client.request("session.mcpStatus", { sessionId: other.id })).toMatchObject([{ enabled: true }]);
  expect((await rows())[0]).toMatchObject({ status: "connected", enabled: false, pendingRestart: true });
  await client.request("session.send", { sessionId, input: text("hang") });
  await vi.waitFor(async () => expect((await client.request("session.subscribe", { sessionId })).view.status).toBe("working"));
  const resumeFirst = vi.spyOn(harness, "resumeSession");
  await client.request("session.restartForSettings", { sessionId });
  expect((await rows())[0]).toMatchObject({ restartQueued: true });
  expect(live.closed).toBe(false);
  live.reply("t1", "done");
  await vi.waitFor(() => expect(resumeFirst).toHaveBeenCalledWith(expect.objectContaining({ nativeId: live.nativeId }),
    expect.objectContaining({ mcpChoices: { calendar: false } })));
  Object.assign(harness.sessions.at(-1)!, { configuration: native });
  expect(await rows()).toMatchObject([{ status: "disabled", enabled: false, pendingRestart: false }]);
  vi.spyOn(harness.sessions.at(-1)!, "fork").mockResolvedValueOnce({ harness: harnessId, nativeId: "mcp-fork", cwd: folder });
  await client.request("session.fork", { sessionId });
  expect(resumeFirst.mock.lastCall?.[1].mcpChoices).toEqual({ calendar: false });
  await first.stop();
  const second = await start(data, new FakeHarness(harnessId));
  const resume = vi.spyOn(second.harness, "resumeSession");
  await second.client.request("session.mcpStatus", { sessionId });
  expect(resume.mock.calls[0]?.[1].mcpChoices).toEqual({ calendar: false });
  Object.assign(second.harness.sessions[0]!, { configuration: native });
  await second.client.request("session.mcpToggle", { sessionId, name: "calendar", enabled: true });
  expect(await second.client.request("session.mcpStatus", { sessionId })).toMatchObject([{ status: "disabled", enabled: true, pendingRestart: true }]);
  await second.client.request("session.restartForSettings", { sessionId });
  expect(resume.mock.calls.at(-1)?.[1].mcpChoices).toBeUndefined();
  await second.client.request("session.mcpStatus", { sessionId: other.id });
  expect(resume.mock.calls.at(-1)?.[1].mcpChoices).toBeUndefined();
  expect(readFileSync(join(configFolder, filename), "utf8")).toBe(contents);
  expect(readdirSync(configFolder)).toEqual([filename]);
  expect(existsSync(join(folder, ".mcp.json"))).toBe(false);
});

it("prunes removed Codex servers on resume and returns surviving choices to their native default", async () => {
  const { sessions, project, repos, rpc } = harnessFixture();
  const { id } = await sessionOpsCreation.create(sessions, project.id, "codex", draft);
  const native = { docs: { command: "docs", enabled: false }, terret: { url: "http://localhost" } };
  rpc.on("config/read", () => ({ config: { mcp_servers: native } }));
  rpc.on("mcpServerStatus/list", () => ({ data: [{ name: "docs", runtimeStatus: "connected" }], nextCursor: null }));
  for (const [name, enabled] of [["removed", false], ["terret", false], ["docs", true]] as const)
    repos.sessionSettings.setMcpChoice(id, name, enabled);
  await sessionOpsConfig.restartForSettings(sessions, id);
  expect(rpc.calls("thread/resume").at(-1)?.config).toEqual({ "mcp_servers.docs.enabled": true });
  expect(repos.sessionSettings.mcpChoices(id)).toEqual({ docs: true });

  rpc.on("config/read", () => { throw new Error("Config unavailable"); });
  await sessionOpsConfig.restartForSettings(sessions, id);
  expect(rpc.calls("thread/resume").at(-1)?.config).toBeUndefined();
  expect(repos.sessionSettings.mcpChoices(id)).toEqual({ docs: true });
  rpc.on("config/read", () => ({ config: { mcp_servers: native } }));
  await sessionOpsConfig.restartForSettings(sessions, id);
  expect(rpc.calls("thread/resume").at(-1)?.config).toEqual({ "mcp_servers.docs.enabled": true });
  await sessionOpsConfig.mcpToggle(sessions, id, "docs", false);
  expect(repos.sessionSettings.mcpChoices(id)).toEqual({});
  expect(await sessionOpsConfig.mcpStatus(sessions, id)).toMatchObject([{ enabled: false, pendingRestart: true }]);
});

it("keeps a requested settings restart while a resume is still starting", async () => {
  const data = tempDir("mgr-settings-restart-");
  const first = await start(data, new FakeHarness("codex"));
  const { id } = await first.client.request("session.create", { harness: "codex", draft: {} });
  await first.stop();
  const { server, harness } = await start(data, new FakeHarness("codex"));
  const resume = harness.resumeSession.bind(harness);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const spy = vi.spyOn(harness, "resumeSession").mockImplementationOnce(async (...args) => {
    await gate;
    return resume(...args);
  });
  const opening = sessionOpsConfig.mcpStatus(server.sessions, id);
  await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
  const restarting = sessionOpsConfig.restartForSettings(server.sessions, id);
  release();
  await Promise.all([opening, restarting]);
  expect(spy).toHaveBeenCalledTimes(2);
  expect(harness.sessions.map(s => s.closed)).toEqual([true, false]);
});

it("signs in to the selected MCP server externally and refreshes after the console exits", async () => {
  const harness = Object.assign(new FakeHarness(), { cliExecutable: () => process.execPath,
    terminalCommands: { interactive: ["fake"], login: ["fake", "login"] },
    mcpLoginCommand: (name: string) => ({ args: ["login", name] }) });
  const { client } = await start(tempDir("mgr-mcp-"), harness);
  const { id: sessionId, cwd } = await client.request("session.create", { harness: harness.id, draft: { mode: "ask" } });
  let exit!: () => void;
  const launch = vi.spyOn(nativeConsole, "openNativeConsole").mockReturnValue(new Promise<void>(resolve => { exit = resolve; }));
  onTestFinished(() => { exit(); launch.mockRestore(); });
  const changed = vi.fn(), mcpReconnect = vi.fn(async () => {});
  client.on("harness.changed", changed);
  const status = async () => [{ name: "one", status: "needs-auth", canSignIn: true, reconnect: "all" }];
  Object.assign(harness.sessions[0]!, { configuration: { mcpReconnect, mcpStatus: status } });
  const signIn = client.request("cli.openNative", { purpose: "mcp-login", sessionId, name: "one" });
  await vi.waitFor(() => expect(launch).toHaveBeenCalledWith(cwd, [process.execPath, "login", "one"], undefined));
  expect(await client.request("activeWork.list", {})).toEqual([]);
  expect(changed).not.toHaveBeenCalled();
  expect(mcpReconnect).not.toHaveBeenCalled();
  exit();
  await expect(signIn).resolves.toEqual({ ok: true });
  expect(changed).toHaveBeenCalledWith({ harness: harness.id, cliChanged: true });
  expect(mcpReconnect).toHaveBeenCalledExactlyOnceWith("one");
  expect(await client.request("session.mcpStatus", { sessionId })).toMatchObject([{ status: "needs-auth", reconnect: "all" }]);
});

it("routes a goal edit and reads the goal on reopen without resuming a dormant writer", async () => {
  const root = tempDir("mgr-goals-");
  const first = await start(root, new FakeHarness("codex"));
  const { id: sessionId } = await first.client.request("session.create", { harness: "codex", draft: { mode: "ask" } });
  const live = first.harness.sessions[0]!;
  const goal = { threadId: live.nativeId, objective: "Ship", status: "paused" as const, tokenBudget: null,
    tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 2 };
  const refreshGoal = vi.fn(async () => { live.channel.push({ type: "goal.updated", goal }); });
  const updateGoal = vi.fn(async () => {});
  Object.assign(live, { refreshGoal, updateGoal });
  await first.client.request("session.send", { sessionId, input: text("Start the work") });
  await vi.waitFor(async () => expect((await first.client.request("session.list")).find(s => s.id === sessionId)?.status).toBe("idle"));
  await first.client.request("session.subscribe", { sessionId });
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(first.server.sessions, "test", sessionId).view.goal).toEqual(goal));
  expect(refreshGoal).toHaveBeenCalledOnce();
  await first.client.request("session.updateGoal", { sessionId, patch: { objective: "Deliver" } });
  expect(updateGoal).toHaveBeenCalledWith({ objective: "Deliver" }, { beforeDispatch: expect.any(Function) });
  await first.stop();
  const readNativeGoal = vi.fn(async () => goal);
  const second = await start(root, Object.assign(new FakeHarness("codex"), { readNativeGoal }));
  await second.client.request("session.subscribe", { sessionId });
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(second.server.sessions, "test", sessionId).view.goal).toEqual(goal));
  expect(readNativeGoal).toHaveBeenCalledWith(live.nativeId, live.cwd);
  expect(second.harness.resumed).toEqual([]);
});

it("bars Goal after a shell-only session start and unlocks it after an accepted model prompt", async () => {
  const { client, harness, server } = await start(tempDir("mgr-goal-first-"), new FakeHarness("codex"));
  const { id: sessionId } = await client.request("session.create", { harness: "codex", draft: {} });
  const live = harness.sessions[0]!;
  const updateGoal = vi.fn(async () => {});
  Object.assign(live, { refreshGoal: async () => { live.channel.push({ type: "goal.updated", goal: null }); }, updateGoal });
  // The shell command service writes a tool item but does not send a model prompt.
  sessionOpsTranscript.recordTerminalItem(server.sessions, sessionId, { id: "shell", turnId: null, kind: "tool", tool: "shell", name: "Your shell",
    title: "echo hi", status: "completed", startedAt: 1, completedAt: 2, durationMs: 1, input: null, output: "hi", changes: [], exitCode: 0 });
  await client.request("session.subscribe", { sessionId });
  await expect(client.request("session.updateGoal", { sessionId, patch: { objective: "Too early" } })).rejects.toThrow("unavailable");
  expect(updateGoal).not.toHaveBeenCalled();
  vi.spyOn(live, "send").mockRejectedValueOnce(new Error("The model refused the turn"));
  await expect(client.request("session.send", { sessionId, input: text("Refused") })).rejects.toThrow("The model refused the turn");
  await expect(client.request("session.updateGoal", { sessionId, patch: { objective: "Still early" } })).rejects.toThrow("unavailable");
  await client.request("session.send", { sessionId, input: text("Start the work") });
  await vi.waitFor(async () => expect((await client.request("session.subscribe", { sessionId })).view.goal).toBeNull());
  await client.request("session.updateGoal", { sessionId, patch: { objective: "Go" } });
  expect(updateGoal).toHaveBeenCalledWith({ objective: "Go" }, { beforeDispatch: expect.any(Function) });
});

it("returns the saved Claude transcript while native goal status is pending", async () => {
  const root = tempDir("mgr-deferred-goal-");
  const first = await start(root, new FakeHarness("claude"));
  const { id: sessionId, nativeId } = await first.client.request("session.create", { harness: "claude", draft: {}, input: text("Saved input") });
  await first.stop();
  const goal = { source: "claude" as const, objective: "Ship", checks: 0, status: "active" as const };
  let finish!: (g: typeof goal) => void;
  const pending = new Promise<typeof goal>(resolve => { finish = resolve; });
  const readNativeGoal = vi.fn(() => pending);
  const host = await start(root, Object.assign(new FakeHarness("claude"), { readNativeGoal }));
  const updates = vi.fn();
  host.client.on("session.event", updates);
  const painted = vi.fn();
  const opening = host.client.request("session.subscribe", { sessionId }).then(snap => painted(snap));
  try {
    await vi.waitFor(() => expect(readNativeGoal).toHaveBeenCalledWith(nativeId, expect.any(String)));
    await vi.waitFor(() => expect(painted).toHaveBeenCalledWith(expect.objectContaining({ view: expect.objectContaining({
      items: expect.arrayContaining([expect.objectContaining({ kind: "user_message" })]),
    }) })));
  } finally { finish(goal); await opening; }
  await vi.waitFor(() => expect(updates).toHaveBeenCalledWith(expect.objectContaining({ sessionId, event: { type: "goal.updated", goal } })));
});

it("allows the Claude goal adapter to set and clear a goal before an ordinary prompt", async () => {
  const { client, harness } = await start(tempDir("mgr-claude-goal-"), Object.assign(new FakeHarness("claude"), { goalPolicy: {} as const }));
  const { id: sessionId } = await client.request("session.create", { harness: "claude", draft: {} });
  const live = harness.sessions[0]!;
  const updateGoal = vi.fn(async (patch: { objective?: string } | null) => {
    live.channel.push({ type: "goal.updated", goal: patch ? { source: "condition", status: "active", objective: patch.objective!, checks: 0 } : null });
  });
  Object.assign(live, { updateGoal });
  await client.request("session.updateGoal", { sessionId, patch: { objective: "Reply OK" } });
  await vi.waitFor(async () => expect((await client.request("session.subscribe", { sessionId })).view.goal).toMatchObject({ source: "condition", objective: "Reply OK" }));
  await client.request("session.updateGoal", { sessionId, patch: null });
  await vi.waitFor(async () => expect((await client.request("session.subscribe", { sessionId })).view.goal).toBeNull());
  expect(updateGoal.mock.calls).toEqual([
    [{ objective: "Reply OK" }, { beforeDispatch: expect.any(Function) }], [null, { beforeDispatch: expect.any(Function) }],
  ]);
});

it("uses the adapter's archive and Goal capabilities for a new harness", async () => {
  const root = tempDir("mgr-adapter-policy-"), cwd = tempDir("mgr-adapter-project-");
  const nativeId = "adapter-thread";
  const goal = { threadId: nativeId, objective: "Ship", status: "paused" as const, tokenBudget: null,
    tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 2 };
  const h = Object.assign(new FakeHarness("other-cli"), {
    archiveOwner: "native" as const,
    readNativeGoal: vi.fn(async () => goal),
    updateDormantEffort: vi.fn(() => ({ resetPending: true as const })),
  });
  h.native.push(NativeSessionRef.parse({ nativeId, cwd, title: "Adapter thread", createdAt: 1, updatedAt: 2 }));
  const { client } = await start(root, h);
  await client.request("project.add", { path: cwd, pin: false });
  const { id: sessionId } = await client.request("nativeSessions.open", { harness: h.id, nativeId, cwd });
  await client.request("session.updateSettings", { sessionId, patch: { effort: null } });
  expect(h.updateDormantEffort).toHaveBeenCalledOnce();
  h.native[0]!.archived = true;
  const rows = (await client.request("nativeSessions.browse", {})).rows;
  expect(rows.find(row => row.nativeId === nativeId)?.archived).toBe(true);
  await vi.waitFor(async () => expect((await client.request("session.subscribe", { sessionId })).view.goal).toEqual(goal));
});

it("hydrates authoritative Claude and imported Codex completions after restarting without a native read", async () => {
  const root = tempDir("mgr-completions-"), cwd = tempDir("mgr-completions-project-");
  const claude = new FakeHarness("claude");
  const first = await start(root, claude);
  const { id: sessionId } = await first.client.request("session.create", { harness: "claude", draft: {}, input: text("hang") });
  const live = claude.sessions[0]!;
  const { turnId } = (await first.client.request("session.subscribe", { sessionId })).view.items[0]!;
  const stopped = { outcome: "interrupted" as const, durationMs: 2140 };
  live.channel.push({ type: "turn.completed", turnId: turnId!, ...stopped, error: null });
  await vi.waitFor(async () => expect((await first.client.request("session.subscribe", { sessionId })).view.turnCompletions?.[turnId!]).toEqual(stopped));
  await first.stop();

  const restartedClaude = await start(root, new FakeHarness("claude"));
  expect((await restartedClaude.client.request("session.subscribe", { sessionId })).view.turnCompletions?.[turnId!]).toEqual(stopped);
  expect(restartedClaude.harness.resumed).toEqual([]);
  await restartedClaude.stop();

  const codexRoot = tempDir("mgr-completions-codex-");
  const codex = new FakeHarness("codex");
  const nativeId = "completed-codex";
  codex.native.push(NativeSessionRef.parse({ nativeId, cwd, title: "Completed Codex", createdAt: 1, updatedAt: 2 }));
  const failed = { outcome: "failed" as const, durationMs: 3760 };
  const read = codex.history.read.bind(codex);
  const readNativeHistory = vi.fn(async (ref: { nativeId: string; cwd: string }) => ({ ...await read(ref), turnCompletions: { n1: failed } }));
  const second = await start(codexRoot, Object.assign(codex, { history: { ...codex.history, read: readNativeHistory } }));
  await second.client.request("project.add", { path: cwd, pin: false });
  const opened = await second.client.request("nativeSessions.open", { harness: "codex", nativeId, cwd });
  expect((await second.client.request("session.subscribe", { sessionId: opened.id })).view.turnCompletions?.n1).toEqual(failed);
  await second.stop();

  readNativeHistory.mockClear();
  const third = await start(codexRoot, codex);
  expect((await third.client.request("session.subscribe", { sessionId: opened.id })).view.turnCompletions?.n1).toEqual(failed);
  expect(readNativeHistory).not.toHaveBeenCalled();
});

it.each(["claude", "codex", "third"] as const)("validates, applies and restores %s CLI settings", async id => {
  const root = tempDir("mgr-cli-");
  const { client, harness, server, stop } = await start(root, new FakeHarness(id));
  const other = id === "claude" ? "codex" : "claude";
  await client.request("settings.set", { agents: { [other]: { extraArgs: "--other" } } });
  expect(harness.configureCli).not.toHaveBeenCalled();
  for (const executable of [root, join(root, "absent")]) {
    await expect(client.request("settings.set", { agents: { [id]: { executable } } })).rejects.toThrow("existing executable file");
  }
  for (const extension of ["cmd", "BAT", "ps1"]) {
    const executable = join(root, id + "." + extension);
    writeFileSync(executable, "");
    await expect(client.request("settings.set", { agents: { [id]: { executable } } })).rejects.toThrow("executable found behind this shim");
  }
  await expect(client.request("settings.set", { agents: { [id]: { extraArgs: "'unfinished" } } })).rejects.toThrow("unmatched quote");
  expect((await client.request("hello", { protocolVersion: PROTOCOL_VERSION, token: server.token, client: { kind: "test", name: "t" } })).settings.agents[id]).toBeUndefined();
  await client.request("settings.set", { agents: { [id]: { executable: process.execPath } } });
  await client.request("settings.set", { agents: { [id]: { extraArgs: '--profile "test account"' } } });
  const expected = { executable: process.execPath, extraArgs: ["--profile", "test account"] };
  expect(harness.configureCli).toHaveBeenLastCalledWith(expected);
  await stop();
  const next = await start(root, new FakeHarness(id));
  expect(next.harness.configureCli).toHaveBeenCalledWith(expected);
  const settings = await next.client.request("settings.set", { agents: { [id]: { executable: "", extraArgs: "" } } });
  expect(settings.agents[other]?.extraArgs).toBe("--other");
  expect(next.harness.configureCli).toHaveBeenLastCalledWith({ executable: null, extraArgs: [] });
});

it.each([
  ["claude", "2.1.99", "below-minimum"], ["claude", "2.1.332-rc.1", "below-minimum"],
  ["claude", "2.1.332", "tested"], ["claude", "2.1.333-rc.1", "tested"], ["claude", "2.1.333", "tested"],
  ["codex", "0.99.0", "below-minimum"], ["codex", "v0.172.0+build.1", "tested"], ["codex", "0.200.0", "newer-than-tested"],
  ["codex", "unknown", undefined],
] as const)("checks %s %s against the adapter's tested versions", async (id, version, versionStatus) => {
  const testedVersions = id === "claude" ? { minimum: "2.1.332", latest: "2.1.333" } : { minimum: "0.172.0", latest: "0.172.0" };
  const harness = Object.assign(new FakeHarness(id), { testedVersions });
  const probe = await harness.probe();
  vi.spyOn(harness, "probe").mockResolvedValue({ ...probe, version });
  const { client } = await start(tempDir("mgr-tested-"), harness);
  const result = await client.request("harness.probe", { harness: id });
  expect(result.testedVersions).toEqual(testedVersions);
  expect(result.versionStatus).toBe(versionStatus);
});

it("shares concurrent desktop checks and invalidates the adapter catalog on a version change", async () => {
  const invalidate = vi.fn(), setup = vi.fn(async () => ({}));
  const harness = Object.assign(new FakeHarness("codex"), { invalidate, setup });
  const { client } = await start(tempDir("mgr-installation-"), harness);
  const status = await harness.probe();
  const probe = vi.spyOn(harness, "probe").mockResolvedValue(status);
  const check = () => client.request("harness.probe", { harness: "codex" });
  await Promise.all([check(), check()]);
  expect(probe).toHaveBeenCalledTimes(1);
  expect(setup).toHaveBeenCalledTimes(1);
  expect(invalidate).not.toHaveBeenCalled();
  probe.mockResolvedValue({ ...status, version: "2.0" });
  await check();
  expect(invalidate).toHaveBeenCalledTimes(1);
});

describe("solo session defaults", () => {
  it.each([
    ["starts in Auto when nothing names a mode", undefined, "auto", undefined],
    ["follows the CLI's own default mode", "ask", "ask", true],
  ] as const)("%s", async (_, configured, mode, inherit) => {
    const harness = new FakeHarness("codex");
    const catalog = await harness.catalog();
    vi.spyOn(harness, "catalog").mockResolvedValue({ ...catalog, defaultMode: configured });
    const { client } = await start(tempDir("mgr-auto-default-"), harness);
    const launch = vi.spyOn(harness, "createSession");
    const cwd = tempDir("mgr-auto-default-project-");
    const project = await client.request("project.add", { path: cwd });
    await client.request("session.create", { projectId: project.id, harness: "codex", draft: {} });
    const options = launch.mock.calls[0]![0].options;
    expect(launch.mock.calls[0]![0]).toMatchObject({ mode });
    expect(options?.inheritPermissionMode).toBe(inherit);
  });

  it.each(["claude", "codex"] as const)("applies each %s scope at creation and keeps team launches separate", async id => {
    const root = tempDir("mgr-defaults-");
    const first = await start(root, new FakeHarness(id));
    const cwd = tempDir("mgr-defaults-project-");
    await git(cwd, ["init", "-q", "-b", "main"]);
    await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "init"]);
    const project = await first.client.request("project.add", { path: cwd });
    const launch = vi.spyOn(first.harness, "createSession");
    await first.client.request("session.create", { projectId: project.id, harness: id, draft: {} });
    expect(launch.mock.calls[0]![0]).toMatchObject({ options: { inheritPermissionMode: true }, model: null, effort: null });

    const global = id === "claude" ? { harness: id, set: { model: "base", mode: "acceptEdits", effort: "low",
      adapterOptions: { fastMode: true, ultracode: true, outputStyle: "Learning" }, workspace: "worktree" } } as const
      : { harness: id, set: { model: "base", mode: "read-only", effort: "low",
        adapterOptions: { serviceTier: "priority", reasoningSummary: "detailed" }, workspace: "worktree" } } as const;
    const local = id === "claude" ? { harness: id, set: { model: "project", mode: "auto", effort: "max",
      adapterOptions: { ultracode: false, outputStyle: "Missing" } } } as const
      : { harness: id, set: { model: "project", effort: "ultra", adapterOptions: { serviceTier: "removed", reasoningSummary: "concise" } } } as const;
    await first.client.request("settings.set", { defaults: global });
    await first.client.request("project.setDefaults", { projectId: project.id, edit: local });
    await first.stop();

    const fallback = new FakeHarness(id);
    const { client, harness, server } = await start(root, id === "claude" ? Object.assign(fallback, { normalizePermission: normalizeClaudePermission }) : fallback);
    const catalog = await harness.catalog();
    catalog.models = ["base", "project", "chosen"].map(name => ModelOption.parse({ ...catalog.models[0],
      id: name, label: name, ...(id === "claude" && { eligibleModes: ["default", "acceptEdits", "dontAsk", "plan", "bypassPermissions"] }), supportsFastMode: name === "base", efforts: [
        { id: "low", label: "Low" }, { id: "ultra", label: "Ultra" },
      ] }));
    const lookup = vi.spyOn(harness, "catalog").mockResolvedValue(catalog);
    const create = vi.spyOn(harness, "createSession");
    const inherited = await client.request("session.create", { projectId: project.id, harness: id, draft: {} });
    expect(inherited.worktree?.path).toBe(inherited.cwd);
    expect(lookup).toHaveBeenLastCalledWith(cwd);
    const config = create.mock.calls.at(-1)![0];
    expect(config).toMatchObject(id === "claude"
      ? { model: "project", effort: "low", mode: "acceptEdits", options: { adapterOptions: { ultracode: false }, launchOutputStyles: ["Missing", "Learning"] } }
      : { model: "project", effort: "ultra", mode: "read-only", options: { adapterOptions: { serviceTier: "priority", reasoningSummary: "concise" } } });
    expect(config.options?.adapterOptions?.fastMode).toBeUndefined();

    const override = await client.request("session.create", { projectId: project.id, harness: id, workspace: "local",
      draft: { model: "chosen", effort: "low", mode: id === "claude" ? "plan" : "ask",
        adapterOptions: { ultracode: true, serviceTier: null, reasoningSummary: "none", outputStyle: "Concise" } } });
    expect(override.worktree).toBeNull();
    const explicit = create.mock.calls.at(-1)![0];
    await client.request("session.create", { projectId: project.id, harness: id, workspace: "local", draft: { model: null } });
    expect(create.mock.calls.at(-1)![0].model).toBeNull();
    expect(explicit).toMatchObject(id === "claude"
      ? { model: "chosen", mode: "acceptEdits", planMode: true, options: { adapterOptions: { ultracode: true }, launchOutputStyles: ["Concise", "Missing", "Learning"] } }
      : { model: "chosen", mode: "ask", effort: "low", options: { adapterOptions: { serviceTier: null, reasoningSummary: "none" } } });
    expect(id === "claude" ? explicit.options?.adapterOptions?.reasoningSummary : explicit.options?.launchOutputStyles).toBeUndefined();
    expect(id === "claude" ? explicit.options?.adapterOptions?.serviceTier : explicit.options?.adapterOptions?.ultracode).toBeUndefined();

    // Clearing one field leaves other project choices in place.
    await client.request("project.setDefaults", { projectId: project.id, edit: { harness: id, set: {}, clear: "model" } });
    await client.request("session.create", { projectId: project.id, harness: id, draft: { useCliEffort: true }, workspace: "local" });
    expect(create.mock.calls.at(-1)![0]).toMatchObject({ model: "base", effort: null });
    const chat = await client.request("session.create", { harness: id, draft: {} });
    expect(chat.worktree).toBeNull();
    expect(lookup).toHaveBeenLastCalledWith(dirname(chat.cwd));
    expect(create.mock.calls.at(-1)![0]).toMatchObject({ model: "base", effort: "low", mode: global.set.mode });

    lookup.mockRejectedValueOnce(new Error("Catalog timed out"));
    const choice = id === "claude" ? { model: "chosen", effort: "max", adapterOptions: { fastMode: true }, mode: "auto" } as const
      : { model: "chosen", effort: "ultra", adapterOptions: { serviceTier: null } } as const;
    await client.request("session.create", { projectId: project.id, harness: id, workspace: "local", draft: choice });
    expect(create.mock.calls.at(-1)![0].options).toMatchObject(choice);

    server.teams.stopClock();
    const team = await client.request("team.create", { projectId: project.id, goal: "Discuss work",
      agents: ["Mira", "Theo"].map(displayName => ({ harness: id, displayName, model: "team-model", mode: "ask" })) });
    const members = (await client.request("session.list")).filter(s => team.members.some(m => m.sessionId === s.id));
    expect(members).toHaveLength(2);
    for (const m of members) {
      expect(m).toMatchObject({ cwd, worktree: null, settings: { model: "team-model", mode: "ask" } });
      for (const key of ["adapterOptions", "launchOutputStyles", "inheritPermissionMode"])
        expect(m.settings).not.toHaveProperty(key);
    }
  });
});

it("keeps a Claude draft's underlying permission mode when the project defaults to Plan and while dormant", async () => {
  const root = tempDir("mgr-plan-draft-");
  const createHarness = () => Object.assign(new FakeHarness("claude"), { normalizePermission: normalizeClaudePermission });
  const first = await start(root, createHarness());
  const project = await first.client.request("project.add", { path: tempDir("mgr-plan-project-") });
  await first.client.request("settings.set", { defaults: { harness: "claude", set: { mode: "acceptEdits" } } });
  await first.client.request("project.setDefaults", { projectId: project.id, edit: { harness: "claude", set: { mode: "plan" } } });
  const make = (planMode?: boolean) => first.client.request("session.create", { projectId: project.id, harness: "claude", draft: { planMode } });
  const session = await make();
  expect(session.settings).toMatchObject({ mode: "acceptEdits", planMode: true });
  expect((await make(false)).settings).toMatchObject({ mode: "acceptEdits", planMode: false });
  await first.stop();
  const second = await start(root, createHarness());
  expect(await second.client.request("session.updateSettings", { sessionId: session.id, patch: { planMode: false } }))
    .toMatchObject({ mode: "acceptEdits", planMode: false });
});

it.each(["claude", "codex"])("bars Plan and Goal by %s membership with integrations off, including a saved Plan at launch", async id => {
  const data = tempDir("mgr-team-plan-");
  const harness = () => Object.assign(new FakeHarness(id), id === "claude" ? { normalizePermission: normalizeClaudePermission } : {});
  const first = await start(data, harness());
  const project = await first.client.request("project.add", { path: tempDir("mgr-team-plan-project-") });
  const team = await first.client.request("team.create", { projectId: project.id, goal: "Discuss the project",
    agents: ["Mira", "Theo"].map(displayName => ({ harness: id, displayName, mode: "ask" })) });
  const sessionId = team.members[0]!.sessionId;
  await first.client.request("settings.set", { integrations: { enabled: true, agentTeams: false } });
  await expect(first.client.request("session.updateSettings", { sessionId, patch: { planMode: true } })).rejects.toThrow("team members");
  await expect(first.client.request("session.updateGoal", { sessionId, patch: { objective: "Barred" } })).rejects.toThrow("unavailable");
  await first.client.request("session.send", { sessionId, input: text("First team member message") });
  await vi.waitFor(async () => {
    const snapshot = await first.client.request("session.subscribe", { sessionId });
    expect(snapshot.summary.nativeId).toBeTruthy();
    expect(snapshot.view.activeTurnId).toBeNull();
  });
  const { summary } = await first.client.request("session.subscribe", { sessionId });
  await first.stop();
  const persisted = Store.open(join(data, "state.sqlite3"));
  new Repos(persisted).sessions.updateSession(sessionId, { settings: { ...summary.settings, planMode: true, mode: id === "claude" ? "plan" : "ask" } });
  persisted.close();
  const second = await start(data, harness());
  const launch = vi.spyOn(second.harness, "resumeSession");
  await second.client.request("session.send", { sessionId, input: text("Run outside Plan") });
  expect(launch.mock.calls[0]?.[1]).toMatchObject({ planMode: false, role: "inactiveTeamMember" });
  expect(launch.mock.calls[0]?.[1]?.mode).not.toBe("plan");
  const inactive = (await second.client.request("session.subscribe", { sessionId })).summary;
  expect(inactive.teamMember).toBe(true);
  expect(inactive.team).toBeUndefined();
});

it.each(["claude", "codex"])("rejects Plan in busy and archived %s sessions", async id => {
  const { client, harness } = await start(tempDir("mgr-plan-guards-"), new FakeHarness(id));
  const active = await client.request("session.create", { harness: id, draft: {}, input: text("hang") });
  await vi.waitFor(async () => expect((await client.request("session.subscribe", { sessionId: active.id })).view.activeTurnId).toBeTruthy());
  await expect(client.request("session.updateSettings", { sessionId: active.id, patch: { planMode: true } })).rejects.toThrow(/busy/i);
  harness.sessions[0]!.reply("t1", "Finished");
  const archived = await client.request("session.create", { harness: id, draft: {} });
  await client.request("session.archive", { sessionId: archived.id, archived: true });
  await expect(client.request("session.updateSettings", { sessionId: archived.id, patch: { planMode: true } })).rejects.toThrow("archived");
});

it("advertises and preserves a literal slash prefix on creation and existing session sends", async () => {
  const { client, harness } = await start(tempDir("mgr-literal-command-"), new FakeHarness("claude"));
  const input: UserInput = [{ type: "text", text: "/plan", literalSlash: true }];
  const session = await client.request("session.create", { harness: "claude", draft: {}, input });
  await vi.waitFor(() => expect(harness.sessions[0]?.sent).toEqual([input]));
  await client.request("session.send", { sessionId: session.id, input });
  await vi.waitFor(() => expect(harness.sessions[0]?.sent).toEqual([input, input]));
});

it.each(["claude", "codex"])("carries %s provider settings through create, restart and a dormant update", async harnessId => {
  const root = tempDir("mgr-provider-");
  const first = await start(root, new FakeHarness(harnessId));
  const speed = { adapterOptions: harnessId === "claude" ? { fastMode: true, ultracode: true } : { serviceTier: "priority" } };
  const standard = { adapterOptions: harnessId === "claude" ? { fastMode: false, ultracode: false } : { serviceTier: null } };
  const mode = harnessId === "claude" ? "acceptEdits" : "ask";
  const { id: sessionId } = await first.client.request("session.create", { harness: harnessId, draft: { mode, ...speed }, input: text("first") });
  expect(first.harness.sessions[0]!.settings()).toMatchObject({ mode, ...speed });
  if (harnessId === "codex") {
    await expect(first.client.request("session.updateSettings", { sessionId, patch: { adapterOptions: { ultracode: true } } })).rejects.toThrow("unavailable for this session");
  }
  await first.stop();
  const second = await start(root, new FakeHarness(harnessId));
  expect((await second.client.request("session.list"))[0]?.settings).toMatchObject({ mode, ...speed });
  expect(await second.client.request("session.updateSettings", { sessionId, patch: standard })).toMatchObject(standard);
  expect(second.harness.sessions).toHaveLength(0);
  await second.client.request("session.send", { sessionId, input: text("second") });
  expect(second.harness.sessions[0]!.settings()).toMatchObject({ mode, ...standard });
});

it("resolves, validates and updates novel adapter-introduced sessionOptions through adapterOptions", async () => {
  const customHarness = new FakeHarness("third");
  Object.assign(customHarness, {
    sessionOptions: {
      verbosity: {
        label: "Verbosity",
        persistence: "session",
        validate(value: unknown) {
          if (value !== "quiet" && value !== "loud") throw new Error("Choose quiet or loud.");
        },
        supportsDefault: (value: unknown) => value === "quiet" || value === "loud",
      },
    },
  });
  const { client, harness } = await start(tempDir("mgr-custom-option-"), customHarness);
  const project = await client.request("project.add", { path: tempDir("mgr-custom-proj-") });
  await client.request("project.setDefaults", { projectId: project.id, edit: { harness: "third", set: { adapterOptions: { verbosity: "quiet" } } } });
  const create = vi.spyOn(harness, "createSession");
  const session = await client.request("session.create", { projectId: project.id, harness: "third", draft: {} });
  expect(create.mock.calls.at(-1)![0].options?.adapterOptions).toEqual({ verbosity: "quiet" });
  expect(session.settings.adapterOptions).toEqual({ verbosity: "quiet" });
  await expect(client.request("session.updateSettings", { sessionId: session.id, patch: { adapterOptions: { verbosity: "invalid" } } })).rejects.toThrow("Choose quiet or loud.");
  await expect(client.request("session.updateSettings", { sessionId: session.id, patch: { adapterOptions: { verbosity: "loud" } } })).resolves.toMatchObject({ adapterOptions: { verbosity: "loud" } });
});

it("keeps a dormant Codex effort reset private through restart", async () => {
  const root = tempDir("mgr-effort-");
  const first = await start(root, new FakeHarness("codex"));
  const launch = vi.spyOn(first.harness, "createSession");
  const { id: sessionId } = await first.client.request("session.create", { harness: "codex", draft: { mode: "ask" } });
  const live = first.harness.sessions[0]!;
  const inherited = { model: "fake-1", value: "max", configured: null };
  const settings = { ...live.settings(), effort: "low" };
  launch.mock.calls[0]![0].effortState!.save({ inherited }, settings);
  await first.stop();

  const second = await start(root, new FakeHarness("codex"));
  expect((await second.client.request("session.list"))[0]?.settings).toMatchObject(settings);
  const reset = await second.client.request("session.updateSettings", { sessionId, patch: { effort: null } });
  expect(reset).toEqual({ ...settings, effort: null });
  expect(second.harness.sessions).toHaveLength(0);
  await second.stop();

  const third = await start(root, new FakeHarness("codex"));
  const resume = vi.spyOn(third.harness, "resumeSession");
  await third.client.request("session.send", { sessionId, input: text("Use the default") });
  const config = resume.mock.calls[0]![1];
  expect(config.effort).toBeNull();
  expect(config.effortState?.read()).toEqual({ inherited, resetPending: true });
});

it.each(["claude", "codex"])("routes output style actions for a dormant %s session", async harnessId => {
  const root = tempDir("mgr-output-style-");
  const first = await start(root, new FakeHarness(harnessId));
  const { id: sessionId } = await first.client.request("session.create", { harness: harnessId, draft: { mode: "ask" }, input: text("first") });
  await first.stop();
  const adapter = new FakeHarness(harnessId);
  if (harnessId === "codex") {
    const resume = adapter.resumeSession.bind(adapter);
    vi.spyOn(adapter, "resumeSession").mockImplementation(async (...args) => {
      const live = await resume(...args);
      Object.defineProperty(live, "reloadOutputStyles", { value: undefined });
      return live;
    });
  }
  const { harness, client } = await start(root, adapter);
  const update = () => client.request("session.updateSettings", { sessionId, patch: { adapterOptions: { outputStyle: "Custom" } } });
  const reload = () => client.request("session.reloadOutputStyles", { sessionId });
  if (harnessId === "codex") {
    await expect(update()).rejects.toThrow("unavailable for this session");
    expect(harness.sessions).toHaveLength(0);
    await expect(reload()).rejects.toThrow("Output styles are unavailable");
  } else {
    expect(await update()).toMatchObject({ adapterOptions: { outputStyle: "Custom" } });
    expect(harness.sessions[0]?.settings().adapterOptions?.outputStyle).toBe("Custom");
    expect(await reload()).toMatchObject({ adapterOptions: { outputStyle: "Custom" }, availableOutputStyles: ["default", "Custom"] });
  }
});

it.each(["codex", "claude"])("publishes %s CLI ownership and imports its new reply on terminal exit", async adapter => {
  const { client, harness } = await start(tempDir("mgr-cli-resume-"), Object.assign(new FakeHarness(adapter), {
    resumeCommand: () => ({ executable: process.execPath, argv: [adapter, "-e", "process.stdin.resume()"], differences: [] }),
  }));
  const session = await client.request("session.create", { harness: harness.id, draft: { mode: "ask" }, input: text("first") });
  const live = harness.sessions[0]!;
  const ref = { sessionId: session.id, nativeId: live.nativeId };
  const { policyVersion, cwd } = await client.request("session.cliResumeCommand", ref);
  const params = { key: "resume:" + session.id, cwd, cols: 90, rows: 24 };
  const goal = { threadId: ref.nativeId, objective: "Ship", status: "active" as const,
    tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 2 };
  const readNativeGoal = vi.fn(async () => ({ ...goal, objective: "Updated in CLI" }));
  if (adapter === "codex") {
    Object.assign(harness, { readNativeGoal });
    live.channel.push({ type: "goal.updated", goal });
  }
  const close = live.close.bind(live);
  vi.spyOn(live, "close").mockImplementation(async () => {
    live.channel.push({ type: "goal.updated" });
    await close();
  });
  const metadata = vi.fn(), replacements = vi.fn();
  client.on("session.metadata", metadata);
  client.on("session.snapshot", replacements);
  await client.request("session.subscribe", { sessionId: session.id });
  const { terminalId } = await client.request("terminal.open", { ...params, launch: { purpose: "conversation", owner: { sessionId: ref.sessionId }, nativeId: ref.nativeId, policyVersion } });
  expect(metadata).toHaveBeenCalledWith(expect.objectContaining({ cliAttached: true }));
  expect(replacements).not.toHaveBeenCalled();
  expect(live.closed).toBe(true);
  expect((await client.request("session.subscribe", { sessionId: session.id })).view).toMatchObject({ ...(adapter === "codex" && { goal }), cliAttached: true });
  await expect(client.request("session.send", { sessionId: session.id, input: text("while attached") })).rejects.toThrow("Close the CLI");
  await expect(client.request("session.updateGoal", { sessionId: session.id, patch: null })).rejects.toThrow("Close the CLI");
  expect(harness.resumed).toEqual([]);
  expect(readNativeGoal).not.toHaveBeenCalled();
  const goalEvents = vi.fn();
  client.on("session.event", ({ event }) => { if (event.type === "goal.updated") goalEvents(event.goal); });
  const reply: Item = { id: "cli-reply", turnId: "cli-turn", kind: "assistant_message", text: "from CLI", status: "completed", startedAt: 1, completedAt: 2 };
  vi.spyOn(harness.history, "read").mockResolvedValue({ items: [reply] });
  await client.request("terminal.close", { terminalId });
  if (adapter === "codex") {
    await vi.waitFor(() => expect(goalEvents).toHaveBeenCalledWith({ ...goal, objective: "Updated in CLI" }));
    expect(readNativeGoal).toHaveBeenCalledWith(ref.nativeId, session.cwd);
  }
  const snapshot = () => client.request("session.subscribe", { sessionId: session.id });
  await vi.waitFor(async () => expect((await snapshot()).view.items).toContainEqual(reply));
  expect((await snapshot()).view.cliAttached).toBeUndefined();
  await client.request("session.send", { sessionId: session.id, input: text("continue") });
  expect(harness.resumed).toMatchObject([{ nativeId: ref.nativeId, cwd: session.cwd }]);
  expect((await snapshot()).view.items.filter(i => i.id === reply.id)).toHaveLength(1);
});

it.each(["login", "setup"] as const)("opens %s outside the terminal worker and invalidates readiness on exit", async purpose => {
  const cwd = tempDir("mgr-native-cli-");
  const harness = Object.assign(new FakeHarness(), { cliExecutable: () => process.execPath,
    terminalCommands: { interactive: ["fake"], login: ["fake", "login"] } });
  const { client } = await start(cwd, harness);
  const launch = vi.spyOn(nativeConsole, "openNativeConsole").mockResolvedValue();
  onTestFinished(() => launch.mockRestore());
  const changed = vi.fn();
  client.on("harness.changed", changed);
  const command = [...harness.terminalCommands.interactive, ...(purpose === "login" ? ["login"] : [])];
  await expect(client.request("cli.openNative", { purpose, owner: { harness: harness.id }, cwd, command })).resolves.toEqual({ ok: true });
  expect(launch).toHaveBeenCalledWith(cwd, [process.execPath, ...command.slice(1)], undefined);
  expect(changed).toHaveBeenCalledWith({ harness: harness.id, cliChanged: true });
  expect(await client.request("activeWork.list", {})).toEqual([]);
});

it("refreshes the typed maintenance owner when the terminal exits with the panel detached", async () => {
  const key = "an-opaque-tab-key", id = "third";
  const cwd = tempDir("mgr-cli-setup-");
  const { client } = await start(cwd, new FakeHarness(id));
  const changed = vi.fn();
  client.on("harness.changed", changed);
  const { terminalId } = await client.request("terminal.open", { key, cwd, cols: 90, rows: 24,
    launch: { purpose: "maintenance", owner: { harness: id } }, command: [process.execPath, "-e", "process.stdin.resume()"] });
  await client.request("terminal.detach", { key });
  await client.request("terminal.close", { terminalId });
  await vi.waitFor(() => expect(changed).toHaveBeenCalledWith({ harness: id, cliChanged: true }));
});

it.each([["allow", true], ["allow", false], ["deny", false]] as const)(
  "answers a native Codex plan with %s and follows the adapter receipt (%s)", async (decision, followUp) => {
  const { client, harness } = await start(tempDir("mgr-plan-"), new FakeHarness("codex"));
  const { id: sessionId } = await client.request("session.create", { harness: harness.id, draft: { mode: "ask", planMode: true }, input: text("hang") });
  const live = harness.sessions[0]!;
  const plan = "# Steps\n\n1. Keep the Markdown";
  const respond = live.respond.bind(live);
  vi.spyOn(live, "respond").mockImplementation(async (id, response) => {
    await respond(id, response);
    if (followUp) return { followUp: [{ type: "text", text: plan, planAction: "implement" }] };
  });
  live.channel.push({ type: "request.opened", request: { kind: "plan_approval", id: "plan1", plan, turnId: "t1", itemId: null, defaultToNo: false, reason: null } });
  await vi.waitFor(async () => expect((await client.request("session.subscribe", { sessionId })).view.requests).toHaveLength(1));
  await client.request("session.respond", { sessionId, requestId: "plan1", response: { kind: "decision", decision } });
  expect(live.responses).toEqual([{ id: "plan1", response: { kind: "decision", decision } }]);
  expect(live.sent.slice(1)).toEqual(followUp ? [[{ type: "text", text: plan, planAction: "implement" }]] : []);
});

it("consumes a guardian retry by its opaque action ID regardless of the notice item ID", async () => {
  const { client, harness } = await start(tempDir("mgr-guardian-retry-"), new FakeHarness("codex"));
  const { id: sessionId } = await client.request("session.create", { harness: "codex", draft: { mode: "ask" } });
  const live = harness.sessions[0]!;
  const retryGuardianDenial = vi.fn(async (_actionId: string, consume: () => void) => consume());
  Object.assign(live, { retryGuardianDenial });
  const item = { id: "display-id", kind: "notice", status: "completed", turnId: null, text: "Denied", level: "warning",
    startedAt: 1, completedAt: 2, guardianRetry: { actionId: "opaque-action", state: "available", cwd: live.cwd } } as const;
  live.channel.push({ type: "item.completed", item });
  const getItems = async () => (await client.request("session.subscribe", { sessionId })).view.items;
  await vi.waitFor(async () => expect(await getItems()).toContainEqual(expect.objectContaining({ id: item.id })));
  const target = { sessionId, actionId: "opaque-action" };
  await expect(client.request("session.retryGuardianDenial", { sessionId, actionId: "other" })).rejects.toThrow();
  await expect(client.request("session.retryGuardianDenial", target)).resolves.toEqual({ ok: true });
  live.channel.push({ type: "item.completed", item: { ...item, id: "new-display-id" } });
  await expect(client.request("session.retryGuardianDenial", target)).rejects.toThrow();
  expect(await getItems()).toMatchObject([{ id: item.id, guardianRetry: { actionId: "opaque-action", state: "used", cwd: live.cwd } }]);
  expect(retryGuardianDenial).toHaveBeenCalledOnce();
});

it("finds a renamed saved-only Claude conversation by its opening words", async () => {
  const { client } = await start(tempDir("mgr-saved-only-"), new FakeHarness("claude"));
  const { id: projectId } = await client.request("project.add", { path: tempDir("mgr-folder-") });
  const { id: sessionId } = await client.request("session.create", { projectId, harness: "claude", draft: {}, input: text("Winter road closures") });
  await client.request("session.rename", { sessionId, title: "Travel notes" });
  expect((await client.request("nativeSessions.browse", { projectId })).rows).toMatchObject([
    { title: "Travel notes", firstPrompt: "Winter road closures", action: "Open" },
  ]);
});

it("browses without registering folders, pins by path, opens once and brings back a deleted folder's conversation", async () => {
  const { client, harness, server } = await start(tempDir("mgr-browser-"));
  const cwd = tempDir("mgr-folder-"), other = tempDir("mgr-other-");
  await git(cwd, ["init", "-q"]);
  const ref = (nativeId: string, folder: string) => NativeSessionRef.parse({ nativeId, title: nativeId,
    firstPrompt: "First prompt", cwd: folder, createdAt: 1, updatedAt: 2 });
  harness.native = [ref("one", cwd), ref("two", other)];
  const browse = async () => (await client.request("nativeSessions.browse", {})).rows;
  expect(await browse()).toMatchObject([{ cwd, action: "Import", firstPrompt: "First prompt" }, { cwd: other }]);
  expect(await client.request("project.list")).toEqual([]);
  const project = await client.request("project.add", { path: cwd, pin: true });
  expect(project.pinned).toBe(true);
  const read = vi.spyOn(harness.history, "read");
  const identity = { nativeId: "one", harness: harness.id };
  const open = () => client.request("nativeSessions.open", { ...identity, cwd });
  const saved = await open();
  expect(await browse()).toContainEqual(expect.objectContaining({ ...identity, action: "Open" }));
  expect((await open()).id).toBe(saved.id);
  expect(read).toHaveBeenCalledTimes(1);
  await client.request("project.delete", { projectId: project.id, confirmedTeamIds: [] });
  expect((await browse()).filter(r => r.action === "Bring back")).toMatchObject([identity]);
  await expect(open()).rejects.toThrow("Bring this conversation back");
  await expect(client.request("nativeSessions.bringBack", identity)).rejects.toThrow("Trust and add");
  await client.request("project.add", { path: cwd, pin: false });
  await client.request("nativeSessions.bringBack", identity);
  expect(server.sessions.repos.native.list(undefined, true)).toMatchObject([{ ...identity, removedAt: null }]);
  expect(await browse()).toContainEqual(expect.objectContaining({ ...identity, action: "Open" }));
  expect(await client.request("session.list")).toMatchObject([identity]);
});

it.each([false, true])("brings back an unlisted project session with sync=%s", async sync => {
  const { client, harness, server } = await start(tempDir("mgr-bring-back-"));
  await client.request("settings.set", { integrations: { syncConversations: sync } });
  await server.sessions.history.run();
  const projectId = (await client.request("project.add", { path: tempDir("mgr-folder-") })).id;
  const session = await client.request("session.create", { projectId, harness: harness.id, draft: { mode: "ask" }, input: text("remember me") });
  const identity = { harness: session.harness, nativeId: session.nativeId! };
  const items = sessionOpsTranscript.subscribe(server.sessions, "test", session.id).view.items;
  expect(items).toContainEqual(expect.objectContaining({ kind: "assistant_message", text: "echo: remember me" }));
  await client.request("session.delete", { sessionId: session.id });
  expect((await client.request("nativeSessions.browse", {})).rows).toMatchObject([{ ...identity, action: "Bring back" }]);
  const list = vi.spyOn(harness.history, "list");
  const read = vi.spyOn(harness.history, "read").mockResolvedValue({ items }).mockRejectedValueOnce(new Error("File is locked"));
  const restore = () => client.request("nativeSessions.bringBack", identity);
  await expect(restore()).rejects.toThrow("File is locked");
  expect(server.sessions.repos.native.list(undefined, true)).toMatchObject([{ ...identity, removedAt: expect.any(Number) }]);
  expect(await client.request("session.list")).toEqual([]);
  await Promise.all([restore(), restore()]);
  expect(list).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledWith(expect.objectContaining({ nativeId: identity.nativeId, cwd: session.cwd }));
  const [back] = await client.request("session.list");
  expect(back).toMatchObject({ ...identity, projectId: session.projectId, title: session.title });
  expect(sessionOpsTranscript.subscribe(server.sessions, "test", back!.id).view.items).toEqual(items);
  if (sync) expect((await client.request("nativeSessions.open", identity)).id).toBe(back!.id);
  expect(server.sessions.repos.native.list(undefined, true)).toMatchObject([{ removedAt: null, sessionId: back!.id }]);
  expect((await client.request("nativeSessions.browse", {})).rows).toMatchObject([{ ...identity, action: "Open" }]);
});

it("reports a saved reply and permits native deletion only after a nonempty reply has been stored", async () => {
  const { client, harness } = await start(tempDir("mgr-delete-reply-"));
  const session = await client.request("session.create", { harness: harness.id, draft: { mode: "ask" }, input: text("hang") });
  const params = { sessionId: session.id };
  expect(session.nativeId).toBeTruthy();
  expect(await client.request("session.hasReply", params)).toBe(false);
  expect(await client.request("session.canDeleteNative", params)).toBe(false);
  harness.sessions[0]!.reply("t1", "First reply");
  await vi.waitFor(async () => expect(await client.request("session.canDeleteNative", params)).toBe(true));
  expect(await client.request("session.hasReply", params)).toBe(true);
});

it("opens a synced record after Trust and add even when the next CLI listing is unavailable", async () => {
  const { client, harness, server } = await start(tempDir("mgr-browser-sync-"));
  const cwd = process.cwd(), identity = { nativeId: "cached", harness: harness.id };
  harness.native = [NativeSessionRef.parse({ ...identity, cwd, title: "Cached title", createdAt: 1, updatedAt: 2 })];
  await client.request("settings.set", { integrations: { syncConversations: true } });
  await server.sessions.history.run();
  vi.spyOn(harness.history, "list").mockImplementation(async function* () { throw new Error("Offline"); });
  expect(await client.request("nativeSessions.browse", {})).toMatchObject({
    rows: [{ ...identity, action: "Open", title: "Cached title", needsTrust: true }], unavailable: [harness.displayName],
  });
  const read = vi.spyOn(harness.history, "read");
  const open = () => client.request("nativeSessions.open", { ...identity, cwd });
  const [discovered] = await client.request("project.list");
  expect(discovered).toMatchObject({ discovered: true });
  await expect(open()).rejects.toThrow("Trust and add");
  await expect(client.request("nativeSessions.open", identity)).rejects.toThrow("Trust and add");
  await expect(client.request("project.pin", { projectId: discovered!.id, pinned: true })).rejects.toThrow("Trust and add");
  expect(read).not.toHaveBeenCalled();
  expect(await client.request("project.add", { path: cwd, pin: false })).toMatchObject({ id: discovered!.id });
  expect(await client.request("project.folderNeedsTrust", { path: cwd })).toBe(false);
  expect((await open()).id).toBe((await open()).id);
  expect(read).toHaveBeenCalledTimes(1);
});

it.each(["claude", "codex"] as const)("guards %s project settings before calling the CLI", async id => {
  const cwd = process.cwd();
  const extensions = vi.fn(async () => ({ rows: [] }));
  const readConfigLayers = vi.fn(async () => []);
  const mcpConfig = vi.fn(async () => ({ rows: [], scopes: [] }));
  const adapter = Object.assign(new FakeHarness(id), { extensions, configuration: { layers: readConfigLayers, mcpConfig } });
  const { client, server } = await start(tempDir("mgr-settings-data-"), adapter);
  adapter.native = [NativeSessionRef.parse({ nativeId: "settings-history", cwd, title: "Settings history", createdAt: 1, updatedAt: 2 })];
  await client.request("settings.set", { integrations: { syncConversations: true } });
  await server.sessions.history.run();
  const [project] = await client.request("project.list");
  expect(project?.discovered).toBe(true);
  const context = { harness: id, projectId: project!.id };
  const list = () => client.request("extensions.list", { ...context, kind: "agents" });
  const read = () => client.request("nativeSettings.read", context);
  const mcp = () => client.request("mcp.config", context);
  await expect(list()).rejects.toThrow("Trust and add");
  await expect(read()).rejects.toThrow("Trust and add");
  await expect(mcp()).rejects.toThrow("Trust and add");
  await expect(client.request("terminal.open", { key: "an-opaque-key", cwd, command: [id], cols: 80, rows: 24,
    launch: { purpose: "configuration", owner: { harness: id } } }))
    .rejects.toThrow("Trust and add");
  expect(extensions).not.toHaveBeenCalled();
  expect(readConfigLayers).not.toHaveBeenCalled();
  expect(mcpConfig).not.toHaveBeenCalled();
  await client.request("project.add", { path: cwd, pin: false });
  await list();
  await read();
  await mcp();
  expect(extensions).toHaveBeenCalledWith("agents", cwd, cwd);
  expect(readConfigLayers).toHaveBeenCalledWith(cwd);
  expect(mcpConfig).toHaveBeenCalledWith(cwd, cwd);
});

it.each(["main", "linked"] as const)("reuses trust from the %s checkout for the other Git worktree", async added => {
  const main = await deliveryRepo(), linked = join(tempDir("mgr-linked-"), "external worktree");
  await git(main, ["worktree", "add", "-qb", "external", linked]);
  const linkedChild = join(linked, "child");
  mkdirSync(linkedChild);
  const registered = added === "main" ? main : linked;
  const cwd = added === "main" ? linkedChild : main;
  const data = tempDir("mgr-linked-data-");
  const { client, harness } = await start(data);
  const identity = { nativeId: "linked-history", harness: harness.id, cwd };
  harness.native = [NativeSessionRef.parse({ ...identity, title: "Linked history", createdAt: 1, updatedAt: 2 })];
  await client.request("project.add", { path: registered });
  const nestedClone = join(registered, "vendor");
  await git(registered, ["init", "-q", nestedClone]);
  const unrelated = join(data, "worktrees", "unrelated");
  mkdirSync(unrelated, { recursive: true });
  expect(await client.request("project.folderNeedsTrust", { path: nestedClone })).toBe(false);
  expect(await client.request("project.folderNeedsTrust", { path: unrelated })).toBe(true);
  expect(await client.request("project.folderNeedsTrust", { path: cwd })).toBe(false);
  expect(await client.request("nativeSessions.open", identity)).toMatchObject({ cwd, nativeId: identity.nativeId });
});

it("asks for trust before opening a copy of a linked checkout", async () => {
  const main = await deliveryRepo(), linked = join(tempDir("mgr-linked-"), "worktree");
  await git(main, ["worktree", "add", "-qb", "external", linked]);
  const cwd = tempDir("mgr-linked-copy-");
  writeFileSync(join(cwd, ".git"), readFileSync(join(linked, ".git")));
  const commonDir = (path: string) => git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  expect(await commonDir(cwd)).toBe(await commonDir(main));
  const { client, harness } = await start(tempDir("mgr-linked-data-"));
  const identity = { nativeId: "copied-history", harness: harness.id, cwd };
  harness.native = [NativeSessionRef.parse({ ...identity, title: "Copied history", createdAt: 1, updatedAt: 2 })];
  await client.request("project.add", { path: main });
  expect(await client.request("project.folderNeedsTrust", { path: linked })).toBe(false);
  expect(await client.request("project.folderNeedsTrust", { path: cwd })).toBe(true);
  await expect(client.request("nativeSessions.open", identity)).rejects.toThrow("Trust and add");
});

it("does not extend private Chats trust to the repository containing server data", async () => {
  const cwd = await deliveryRepo();
  const { client, harness } = await start(join(cwd, "server"));
  const chat = await client.request("session.create", { harness: harness.id, draft: {} });
  expect(await client.request("project.folderNeedsTrust", { path: chat.cwd })).toBe(false);
  expect(await client.request("project.folderNeedsTrust", { path: cwd })).toBe(true);
});

it("opens history from a submodule inside an added repository's linked worktree", async () => {
  const main = await deliveryRepo(), linked = join(tempDir("mgr-linked-"), "worktree"), module = await deliveryRepo();
  await git(main, ["worktree", "add", "-qb", "external", linked]);
  await git(linked, ["-c", "protocol.file.allow=always", "submodule", "add", "--", module, "vendor"]);
  const cwd = join(linked, "vendor");
  const { client, harness } = await start(tempDir("mgr-linked-data-"));
  const identity = { nativeId: "submodule-history", harness: harness.id, cwd };
  harness.native = [NativeSessionRef.parse({ ...identity, title: "Submodule history", createdAt: 1, updatedAt: 2 })];
  await client.request("project.add", { path: main });
  expect(await client.request("project.folderNeedsTrust", { path: cwd })).toBe(false);
  expect(await client.request("nativeSessions.open", identity)).toMatchObject({ cwd, nativeId: identity.nativeId });
});

it.each(["claude", "codex"] as const)("opens and resumes a saved %s conversation in a discovered project", async id => {
  const cwd = tempDir("mgr-saved-folder-"), data = tempDir("mgr-saved-data-");
  const extensions = vi.fn(async () => ({ rows: [] }));
  const { client, harness } = await start(data, Object.assign(new FakeHarness(id), { extensions }));
  const project = await client.request("project.add", { path: cwd });
  const identity = { harness: id, nativeId: "saved-history", cwd };
  harness.native = [NativeSessionRef.parse({ ...identity, title: "Saved history", createdAt: 1, updatedAt: 2 })];
  const saved = await client.request("nativeSessions.open", identity);
  const store = Store.open(join(data, mainFile));
  try { store.db.prepare("UPDATE projects SET sync_only = 1 WHERE id = ?").run(project.id); }
  finally { store.close(); }
  expect(await client.request("project.folderNeedsTrust", { path: cwd })).toBe(true);
  expect(await client.request("nativeSessions.open", identity)).toMatchObject({ id: saved.id });
  await client.request("extensions.list", { harness: id, sessionId: saved.id, kind: "agents" });
  expect(extensions).toHaveBeenCalledWith("agents", cwd, cwd);
  await client.request("session.send", { sessionId: saved.id, input: text("Continue") });
  expect(harness.resumed.at(-1)?.nativeId).toBe(identity.nativeId);
});

it("reports recovery reasons and keeps deleted private chats out while restoring a project worktree", async () => {
  const { client, cwd, dataDir, harness, project, repos } = await checkpointProject();
  const transient = tempDir("mgr-browser-temp-");
  const missing = join(transient, "missing");
  const working = join(dataDir, "worktrees", "saved");
  await git(cwd, ["worktree", "add", "--detach", working]);
  const ref = (nativeId: string, folder: string, archived = false) =>
    NativeSessionRef.parse({ nativeId, cwd: folder, title: nativeId, createdAt: 1, updatedAt: 2, archived });
  const privateChat = await client.request("session.create", { projectId: null, harness: harness.id, draft: { mode: "ask" }, input: text("private") });
  await client.request("session.delete", { sessionId: privateChat.id });
  harness.native.push(ref("visible", process.cwd()), ref("temp", transient), ref("missing", missing), ref("archived", cwd, true),
    ref("worktree", working), ref("gone-worktree", join(working, "missing")));
  for (const nativeId of ["worktree", "gone-worktree"]) {
    const native = harness.native.find(n => n.nativeId === nativeId)!;
    repos.native.save({ ...native, cwd: native.cwd!, harness: harness.id, projectId: project.id, removedAt: Date.now() });
  }
  const browse = async () => (await client.request("nativeSessions.browse", {})).rows;
  const rows = await browse();
  expect(rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ nativeId: "visible", action: "Import" }),
    expect.objectContaining({ nativeId: "temp", action: "Import", otherReason: "tempFolder" }),
    expect.objectContaining({ nativeId: "missing", otherReason: "missingFolder" }),
    expect.objectContaining({ nativeId: "archived", archived: true }),
    expect.objectContaining({ nativeId: "worktree", otherReason: "removed", folderMissing: false }),
    expect.objectContaining({ nativeId: "gone-worktree", otherReason: "removed", folderMissing: true }),
  ]));
  expect(rows.find(r => r.nativeId === "visible")?.otherReason).toBeUndefined();
  expect(rows.some(r => r.nativeId === privateChat.nativeId)).toBe(false);
  await client.request("nativeSessions.bringBack", { harness: harness.id, nativeId: "worktree" });
  expect(await client.request("session.list")).toContainEqual(expect.objectContaining({
    nativeId: "worktree", cwd: working, projectId: project.id,
  }));
});

it("locates a removed Codex row with a missing folder and preserves the choice across restart and sync", async () => {
  const dataDir = tempDir("mgr-location-"), previousCwd = tempDir("mgr-location-old-"), target = tempDir("mgr-location-new-");
  const nativeId = "relocated";
  const h = Object.assign(new FakeHarness("codex"), { nativeLocation: { locate: vi.fn(async () => {}) } });
  h.native.push(NativeSessionRef.parse({ nativeId, cwd: previousCwd, title: "Relocated", createdAt: 1, updatedAt: 2 }));
  const first = await start(dataDir, h);
  const identity = { harness: h.id, nativeId };
  await first.client.request("project.add", { path: previousCwd, pin: false });
  const session = await first.client.request("nativeSessions.open", { ...identity, cwd: previousCwd });
  await first.client.request("session.delete", { sessionId: session.id });
  renameSync(previousCwd, join(dataDir, "previous"));
  const locate = (cwd: string) => first.client.request("nativeSessions.locate", { ...identity, previousCwd, cwd });
  await expect(locate(join(target, "missing"))).rejects.toThrow("existing, readable folder");
  expect(h.nativeLocation.locate).not.toHaveBeenCalled();
  expect((await first.client.request("nativeSessions.browse", {})).rows).toMatchObject([
    { ...identity, otherReason: "removed", folderMissing: true, canLocate: true },
  ]);
  await expect(locate(target)).rejects.toThrow("Trust and add");
  await first.client.request("project.add", { path: target, pin: false });
  await locate(target);
  await first.client.request("nativeSessions.bringBack", { ...identity });
  const [restored] = await first.client.request("session.list");
  expect(restored).toMatchObject({ ...identity, cwd: target });
  await first.stop();

  mkdirSync(previousCwd);
  const second = await start(dataDir, h);
  await second.client.request("session.send", { sessionId: restored!.id, input: text("resume here") });
  expect(h.resumed.at(-1)).toMatchObject({ nativeId, cwd: target });
  await second.client.request("settings.set", { integrations: { syncConversations: true } });
  await second.server.sessions.history.run();
  expect((await second.client.request("nativeSessions.synced")).find(n => n.nativeId === nativeId)).toMatchObject({
    cwd: target, projectId: restored!.projectId,
  });
  expect((await second.client.request("nativeSessions.browse", {})).rows).toMatchObject([
    { ...identity, cwd: target, action: "Open" },
  ]);
});

it("locates a moved conversation from its transcript folder and commits the destination for native writes", async () => {
  const source = tempDir("mgr-transcript-source-"), workspace = tempDir("mgr-transcript-workspace-"), target = tempDir("mgr-transcript-target-");
  const harness = Object.assign(new FakeHarness(), {
    nativeLocation: { locate: vi.fn(async () => {}), finish: vi.fn(async () => {}), },
  });
  const { server, client } = await start(tempDir("mgr-transcript-data-"), harness);
  const project = await client.request("project.add", { path: source });
  const { id, nativeId } = await client.request("session.create", { projectId: project.id, harness: harness.id, draft: {}, input: text("hello") });
  const entry = server.sessions.entry(id);
  server.sessions.updateSummary(entry, { cwd: workspace, settings: { ...entry.summary.settings, transcriptCwd: source } }, false);
  await client.request("project.add", { path: target });
  await client.request("nativeSessions.locate", { harness: harness.id, nativeId: nativeId!, previousCwd: workspace, cwd: target });
  const handle = { harness: harness.id, nativeId, cwd: source };
  expect(harness.nativeLocation.locate).toHaveBeenCalledWith(handle, target);
  expect(harness.nativeLocation.finish).toHaveBeenCalledWith(handle, target);
  expect(server.sessions.repos.sessions.getSession(id)).toMatchObject({ cwd: target });
  expect(server.sessions.publicSummary(entry).settings.transcriptCwd).toBeUndefined();
  await client.request("session.rename", { sessionId: id, title: "Moved" });
  expect(harness.history.rename).toHaveBeenLastCalledWith({ ...handle, cwd: target }, "Moved");
});

it("rejects an open Workspace sheet after browser relocation", async () => {
  const cwd = tempDir("mgr-location-source-"), target = tempDir("mgr-location-target-");
  const harness = Object.assign(new FakeHarness("codex"), { nativeLocation: { locate: vi.fn(async () => {}) } });
  const { client } = await start(tempDir("mgr-location-version-"), harness);
  const project = await client.request("project.add", { path: cwd });
  await client.request("project.add", { path: target, pin: false });
  const session = await client.request("session.create", { projectId: project.id, harness: harness.id, draft: {} });
  const params = { sessionId: session.id };
  const { version } = await client.request("session.workspace", params);
  await client.request("nativeSessions.locate", { harness: harness.id, nativeId: session.nativeId!, previousCwd: cwd, cwd: target });
  await expect(client.request("session.workspace", { ...params, folders: { cwd, extraRoots: [], version } }))
    .rejects.toThrow("Workspace folders changed");
  await expect(client.request("session.workspace", params)).resolves.toMatchObject({ cwd: target, version: expect.not.stringMatching(version) });
});

it("recovers a copied Claude conversation and child history after the association transaction fails", async () => {
  const dataDir = tempDir("mgr-location-"), previousCwd = tempDir("mgr-location-old-"), target = tempDir("mgr-location-new-");
  const config = tempDir("mgr-location-claude-");
  vi.stubEnv("CLAUDE_CONFIG_DIR", config);
  cleanups.push(() => vi.unstubAllEnvs());
  const transcriptDir = (cwd: string) => join(config, "projects", claudeProjectName(cwd));
  const nativeId = "selected", other = "neighbor";
  const file = (cwd: string, id = nativeId) => join(transcriptDir(cwd), id + ".jsonl");
  const child = (cwd: string) => join(transcriptDir(cwd), nativeId, "subagents", "agent-test.jsonl");
  mkdirSync(dirname(child(previousCwd)), { recursive: true });
  writeFileSync(file(previousCwd), '{"type":"user"}\n');
  writeFileSync(file(previousCwd, other), '{"type":"assistant"}\n');
  writeFileSync(child(previousCwd), "child data");
  const claude = new ClaudeHarness({ log() {} }, {
    getSessionInfo: async (id, options) => options?.dir && existsSync(file(options.dir, id))
      ? { sessionId: id, cwd: previousCwd, summary: "Selected", lastModified: 2 } : undefined,
  });
  const h = Object.assign(new FakeHarness("claude"), {
    nativeLocation: { locate: claude.nativeLocation.locate.bind(claude), finish: claude.nativeLocation.finish.bind(claude), },
  });
  for (const id of [nativeId, other]) h.native.push(NativeSessionRef.parse({ nativeId: id, cwd: previousCwd, title: id, createdAt: 1, updatedAt: 2 }));
  const first = await start(dataDir, h);
  const identity = { harness: h.id, nativeId };
  await first.client.request("project.add", { path: previousCwd, pin: false });
  await first.client.request("project.add", { path: target, pin: false });
  const saved = await first.client.request("nativeSessions.open", { ...identity, cwd: previousCwd });
  renameSync(previousCwd, join(dataDir, "previous"));
  const store = Store.open(join(dataDir, "state.sqlite3")), repos = new Repos(store);
  cleanups.push(() => store.close());
  const write = vi.spyOn(Object.getPrototypeOf(repos.native) as typeof repos.native, "commitLocation")
    .mockImplementationOnce(() => { throw new Error("Association write interrupted"); });
  cleanups.push(() => { write.mockRestore(); });
  await expect(first.client.request("nativeSessions.locate", { ...identity, previousCwd, cwd: target })).rejects.toThrow("Association write interrupted");
  expect(readFileSync(file(target), "utf8")).toBe(readFileSync(file(previousCwd), "utf8"));
  expect(Math.abs(statSync(file(target)).mtimeMs - statSync(file(previousCwd)).mtimeMs)).toBeLessThan(1);
  expect(readFileSync(child(target), "utf8")).toBe("child data");
  expect(repos.sessions.getSession(saved.id)?.cwd).toBe(previousCwd);
  expect(repos.native.pendingLocations()).toHaveLength(1);
  await first.stop();

  const second = await start(dataDir, h);
  expect(repos.native.pendingLocations()).toEqual([]);
  expect(repos.native.get(h.id, nativeId)).toMatchObject({ cwd: target });
  expect(repos.sessions.getSession(saved.id)?.cwd).toBe(target);
  expect(existsSync(file(previousCwd))).toBe(false);
  expect(existsSync(child(previousCwd))).toBe(false);
  expect(readFileSync(file(previousCwd, other), "utf8")).toBe('{"type":"assistant"}\n');
  expect(existsSync(file(target, other))).toBe(false);
  await second.client.request("session.send", { sessionId: saved.id, input: text("resume here") });
  expect(h.resumed.at(-1)).toMatchObject({ nativeId, cwd: target });
  await second.client.request("settings.set", { integrations: { syncConversations: true } });
  await second.server.sessions.history.run();
  expect(repos.native.get(h.id, nativeId)?.cwd).toBe(target);
});

it.each(["vanished", "conflicting"])("replaces an uncommitted Claude Locate after its destination %s and a restart", async problem => {
  const dataDir = tempDir("mgr-replace-location-"), previousCwd = tempDir("mgr-replace-old-");
  const rejected = tempDir("mgr-replace-rejected-"), target = tempDir("mgr-replace-target-"), config = tempDir("mgr-replace-config-");
  vi.stubEnv("CLAUDE_CONFIG_DIR", config);
  cleanups.push(() => vi.unstubAllEnvs());
  const nativeId = "selected", identity = { harness: "claude", nativeId, previousCwd };
  const file = (cwd: string) => join(config, "projects", claudeProjectName(cwd), nativeId + ".jsonl");
  const write = (cwd: string, body: string) => {
    mkdirSync(dirname(file(cwd)), { recursive: true });
    writeFileSync(file(cwd), body);
  };
  const source = '{"type":"user"}\n', conflict = '{"type":"assistant"}\n';
  write(previousCwd, source);
  if (problem === "conflicting") write(rejected, conflict);
  const claude = new ClaudeHarness({ log() {} }, {
    getSessionInfo: async (id, opts) => opts?.dir && existsSync(file(opts.dir))
      ? { sessionId: id, cwd: opts.dir, summary: "Selected", lastModified: 2 } : undefined,
  });
  const h = Object.assign(new FakeHarness("claude"), {
    nativeLocation: { locate: claude.nativeLocation.locate.bind(claude), finish: claude.nativeLocation.finish.bind(claude), verify: claude.nativeLocation.verify.bind(claude), },
  });
  h.native.push(NativeSessionRef.parse({ nativeId, cwd: previousCwd, title: "Selected", createdAt: 1, updatedAt: 2 }));
  const first = await start(dataDir, h);
  for (const path of [previousCwd, rejected, target]) await first.client.request("project.add", { path, pin: false });
  const saved = await first.client.request("nativeSessions.open", { ...identity, cwd: previousCwd });
  if (problem === "vanished") {
    const store = Store.open(join(dataDir, "state.sqlite3")), repos = new Repos(store);
    const commit = vi.spyOn(repos.native.constructor.prototype, "commitLocation")
      .mockImplementationOnce(() => { throw new Error("Interrupted before association commit"); });
    cleanups.push(() => { commit.mockRestore(); store.close(); });
  }
  await expect(first.client.request("nativeSessions.locate", { ...identity, cwd: rejected })).rejects.toThrow(
    problem === "vanished" ? "Interrupted before association commit" : "differs at the destination");
  if (problem === "vanished") renameSync(rejected, join(dataDir, "vanished"));
  await first.stop();

  const second = await start(dataDir, h);
  const backup = file(previousCwd) + ".bak";
  renameSync(file(previousCwd), backup);
  await expect(second.client.request("nativeSessions.locate", { ...identity, cwd: target })).rejects.toThrow();
  renameSync(backup, file(previousCwd));
  await second.client.request("nativeSessions.locate", { ...identity, cwd: target });
  expect((await second.client.request("session.list")).find(row => row.id === saved.id)?.cwd).toBe(target);
  expect(readFileSync(file(target), "utf8")).toBe(source);
  expect(existsSync(file(previousCwd))).toBe(false);
  if (problem === "conflicting") expect(readFileSync(file(rejected), "utf8")).toBe(conflict);
});

it("serves the opt-in catalog over RPC on focus, an open-window timer and restart", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  cleanups.push(() => vi.useRealTimers());
  const root = tempDir("mgr-native-sync-"), h = new FakeHarness();
  const native = (nativeId: string) => NativeSessionRef.parse({
    nativeId, title: nativeId, cwd: process.cwd(), createdAt: 1, updatedAt: 2,
  });
  const list = vi.spyOn(h.history, "list");
  h.native = [native("opened")];
  const first = await start(root, h);
  await first.client.request("nativeSessions.sync");
  expect(list).not.toHaveBeenCalled();
  await first.client.request("settings.set", { integrations: { syncConversations: true } });
  await first.server.sessions.history.run();
  const catalog = await first.client.request("nativeSessions.synced");
  expect(catalog).toMatchObject([{ nativeId: "opened", sessionId: null }]);
  await first.client.request("project.add", { path: process.cwd(), pin: false });
  const { id } = await first.client.request("nativeSessions.open", { harness: h.id, nativeId: "opened" });
  list.mockClear();
  h.native.push(native("timed"));
  vi.advanceTimersByTime(3 * 60_000);
  expect(list).toHaveBeenCalled();
  await first.server.sessions.history.run();
  expect((await first.client.request("nativeSessions.synced")).filter(row => row.projectId === catalog[0]!.projectId)).toHaveLength(2);
  h.native = [];
  await first.client.request("nativeSessions.sync");
  await first.server.sessions.history.run();
  expect((await first.client.request("session.subscribe", { sessionId: id })).summary.nativeGone).toBe(true);
  await expect(first.client.request("session.send", { sessionId: id, input: text("continue") })).rejects.toThrow("No longer in Fake");
  await first.stop();
  h.native = [native("on startup")];
  h.history.lookup.mockResolvedValue({ state: "unknown" });
  const second = await start(root, h);
  await second.server.sessions.history.run();
  expect(await second.client.request("nativeSessions.synced")).toMatchObject([{ nativeId: "on startup" }]);
  expect((await second.client.request("session.subscribe", { sessionId: id })).summary.nativeGone).toBe(true);
  await second.client.request("settings.set", { integrations: { syncConversations: false } });
  expect(await second.client.request("nativeSessions.synced")).toEqual([]);
});

it("lists and changes queued messages over RPC and sends a promoted row next on a harness without steering", async () => {
  const { client, harness } = await start(tempDir("mgr-queue-"));
  const project = await client.request("project.add", { path: tempDir("mgr-proj-") });
  const { id: sessionId } = await client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" }, input: text("hang") });
  const changed = vi.fn();
  client.on("session.queue.changed", changed);
  const attachment: UserInput = [{ type: "text", text: "look here" }, { type: "image", path: "image.png" }, { type: "file", path: "a.ts" }];
  for (const input of [attachment, text("cancel me"), text("first"), text("send next")]) {
    expect(await client.request("session.send", { sessionId, input })).toEqual({ turnId: null });
  }
  const list = () => client.request("session.queue.list", { sessionId });
  const rows = await list();
  expect(rows.map(r => r.input)).toEqual([attachment, text("cancel me"), text("first"), text("send next")]);
  expect(rows.every(row => row.held === false)).toBe(true);
  expect(changed).toHaveBeenCalledWith({ sessionId });
  const edit = { sessionId, id: rows[0]!.id }, cancel = { sessionId, id: rows[1]!.id }, next = { sessionId, id: rows[3]!.id };
  expect(await client.request("session.queue.edit", edit)).toEqual({ status: "removed", input: attachment });
  expect(await client.request("session.queue.cancel", cancel)).toEqual({ status: "removed" });
  expect(await client.request("session.queue.edit", cancel)).toEqual({ status: "notQueued" });
  expect(await client.request("session.queue.sendNow", next)).toEqual({ status: "accepted" });
  expect((await list()).map(r => r.input)).toEqual([text("send next"), text("first")]);
  const live = harness.sessions[0]!;
  expect(live.sent).toEqual([text("hang")]);
  changed.mockClear();
  live.reply("t1", "done");
  await vi.waitFor(() => expect(live.sent).toEqual(["hang", "send next", "first"].map(text)));
  expect(await list()).toEqual([]);
  expect(changed).toHaveBeenCalledWith({ sessionId });
  for (const method of ["session.queue.edit", "session.queue.cancel", "session.queue.sendNow"] as const) {
    expect(await client.request(method, next)).toEqual({ status: "alreadySent" });
  }
});

describe("solo restart recovery", () => {
  const chat = (input: string) => ({ harness: "fake", draft: { mode: "ask" as const }, input: text(input) });
  function nativeHistoryOf(before: FakeHarness, after = new FakeHarness()) {
    vi.spyOn(after.history, "read").mockImplementation(async ({ nativeId }) => ({ items: [],
      turnIds: new Set(before.sessions.find(s => s.nativeId === nativeId)?.sent.map((_, i) => `t${i + 1}`)),
    }));
    return after;
  }

  it("preserves output chips across restart without attaching them to recovery, earlier inputs or another window's stale send", async () => {
    const dataDir = tempDir("mgr-shell-draft-"), first = await start(dataDir);
    const { id: sessionId } = await first.client.request("session.create", chat("hang"));
    const ref = { sessionId };
    await first.client.request("session.send", { ...ref, input: text("already queued") });
    async function run(command: string) {
      await first.client.request("terminal.command.run", { ...ref, command });
      return vi.waitFor(async () => {
        const chip = (await first.client.request("terminal.command.state", ref)).pending.find(p => p.command === command);
        expect(chip).toBeDefined();
        return chip!;
      }, { timeout: 10_000 });
    }
    const share = await run("echo share"), privateOutput = await run("echo private");
    await first.client.request("terminal.command.discard", { ...ref, id: privateOutput.id });
    await first.client.request("settings.set", { server: { continueAfterRestart: true } });
    await first.stop();

    const next = await start(dataDir, nativeHistoryOf(first.harness));
    await vi.waitFor(() => expect(next.harness.sessions[0]?.sent).toEqual(
      ["Continue where you left off. The app restarted.", "already queued"].map(text)));
    await next.client.request("session.send", { ...ref, input: text("earlier input"), mode: "interrupt-and-send" });
    expect(next.harness.sessions[0]!.sent.at(-1)).toEqual(text("earlier input"));
    await expect(next.client.request("session.send", { ...ref, input: text("stale"), commandOutputIds: [share.id, privateOutput.id] }))
      .rejects.toThrow("Shell output changed");
    expect(await next.client.request("terminal.command.state", ref)).toEqual({ running: null, pending: [share] });
    await next.client.request("session.send", { ...ref, input: [], commandOutputIds: [share.id] });
    expect(next.harness.sessions[0]!.sent.at(-1)).toEqual(text(share.text));
    expect((await next.client.request("terminal.command.state", ref)).pending).toEqual([]);
  });

  it("holds queued messages by default and releases them on an opted-in restart with no interrupted turn", async () => {
    const dataDir = tempDir("mgr-restart-"), first = await start(dataDir);
    expect(first.hello.settings.server.continueAfterRestart).toBe(false);
    const { id: sessionId } = await first.client.request("session.create", chat("hang"));
    for (const value of ["one", "two"]) await first.client.request("session.send", { sessionId, input: text(value) });
    await first.stop();
    const second = await start(dataDir, nativeHistoryOf(first.harness));
    expect(await second.client.request("session.queue.list", { sessionId })).toMatchObject([
      { input: text("one"), held: true }, { input: text("two"), held: true },
    ]);
    expect(second.harness.sessions).toHaveLength(0);
    await second.client.request("settings.set", { server: { continueAfterRestart: true } });
    await second.stop();
    const third = await start(dataDir);
    await vi.waitFor(() => expect(third.harness.sessions[0]?.sent).toEqual(["one", "two"].map(text)));
  });

  it("skips finished, archived, deleted and no-longer-in-CLI sessions while resuming the interrupted native session", async () => {
    const dataDir = tempDir("mgr-restart-"), first = await start(dataDir);
    const active = await first.client.request("session.create", chat("hang"));
    const archived = await first.client.request("session.create", chat("hang"));
    const deleted = await first.client.request("session.create", chat("hang"));
    const gone = await first.client.request("session.create", chat("hang"));
    await first.client.request("session.create", chat("already finished"));
    for (const { id: sessionId } of [archived, deleted, gone]) {
      await first.client.request("session.send", { sessionId, input: text("queued") });
    }
    await first.client.request("session.delete", { sessionId: deleted.id });
    await first.client.request("settings.set", { server: { continueAfterRestart: true } });
    await first.stop();
    // The stored recovery flags are authoritative even if an interrupted marker is still present.
    const store = Store.open(join(dataDir, "state.sqlite3"));
    try {
      const repos = new Repos(store);
      repos.sessions.updateSession(archived.id, { archived: true });
      repos.sessions.updateSession(gone.id, { nativeGone: true });
    } finally { store.close(); }
    const second = await start(dataDir, nativeHistoryOf(first.harness));
    await vi.waitFor(() => expect(second.harness.sessions[0]?.sent).toEqual([text("Continue where you left off. The app restarted.")]));
    expect(second.harness.resumed).toEqual([{ harness: "fake", nativeId: active.nativeId, cwd: active.cwd }]);
    for (const { id: sessionId } of [archived, gone]) {
      expect(await second.client.request("session.queue.list", { sessionId })).toMatchObject([{ input: text("queued"), held: true }]);
    }
    expect(await second.client.request("session.list", { includeArchived: true })).toHaveLength(4);
  });

  it.each(["signed-out", "unknown"] as const)("holds the queue and skips the interrupted turn when sign-in is %s", async state => {
    const dataDir = tempDir("mgr-restart-"), first = await start(dataDir);
    const { id: sessionId } = await first.client.request("session.create", chat("hang"));
    await first.client.request("session.send", { sessionId, input: text("queued") });
    first.server.sessions.turnQueue.record(sessionId, { limitDeferred: true, origin: "private", input: text("deferred") });
    await first.client.request("settings.set", { server: { continueAfterRestart: true } });
    await first.stop();
    const harness = nativeHistoryOf(first.harness), probe = await harness.probe();
    vi.spyOn(harness as Harness, "probe").mockResolvedValue({ ...probe, auth: { ...probe.auth, state } });
    const second = await start(dataDir, harness);
    expect(await second.client.request("session.queue.list", { sessionId })).toMatchObject([{ input: text("queued"), held: true }, { input: text("deferred"), held: true }]);
    expect(harness.sessions).toHaveLength(0);
    await second.stop();
    const third = await start(dataDir);
    await vi.waitFor(() => expect(third.harness.sessions[0]?.sent).toEqual(["queued", "deferred"].map(text)));
  });
});

it("keeps a literal team context block in a solo prompt and its history marker", async () => {
  const f = await start(tempDir("mgr-literal-context-"));
  const project = await f.client.request("project.add", { path: tempDir("mgr-literal-context-project-") });
  const input = text("[Team context]\n> example\n\n");
  const { id: sessionId } = await f.client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" }, input });
  await vi.waitFor(async () => {
    const snapshot = await f.client.request("session.subscribe", { sessionId });
    expect(snapshot.view.items).toContainEqual(expect.objectContaining({ kind: "user_message", input }));
    expect(snapshot.history.turns).toContainEqual(expect.objectContaining({ prompt: input, promptActions: true }));
  });
});

describe("usage limit recovery", () => {
  it("persists a solo session's manual reset notice across downtime and consumes Resume only once", async () => {
    const dataDir = tempDir("mgr-limit-");
    const first = await start(dataDir);
    const project = await first.client.request("project.add", { path: tempDir("mgr-proj-") });
    const { id: sessionId } = await first.client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" }, input: text("hang") });
    await first.client.request("session.setAutoResume", { sessionId, autoResume: false });
    const resetAt = Date.now() + 60_000;
    const live = first.harness.sessions[0]!;
    live.channel.push({ type: "turn.completed", turnId: "t1", outcome: "failed", error: "Usage limit reached", durationMs: 5, rateLimitResetAt: resetAt });
    live.channel.push({ type: "session.status", status: "idle" });
    const snapshot = () => sessionOpsTranscript.subscribe(first.server.sessions, "test", sessionId).summary;
    await vi.waitFor(() => expect(snapshot()).toMatchObject({ autoResume: false, rateLimitResetAt: resetAt }));
    await first.client.request("session.resumeAfterLimit", { sessionId, resetAt });
    expect(live.sent).toEqual([text("hang")]);
    await first.stop();

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(resetAt + 1);
      const second = await start(dataDir);
      await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(second.server.sessions, "test", sessionId).summary)
        .toMatchObject({ autoResume: false, rateLimitResetAt: 0, limitResumeAt: resetAt }));
      expect(second.harness.sessions).toHaveLength(0);
      await second.stop();
      const third = await start(dataDir);
      const params = { sessionId, resetAt };
      expect((await third.client.request("session.subscribe", { sessionId })).summary.limitResumeAt).toBe(resetAt);
      await Promise.all([third.client.request("session.resumeAfterLimit", params), third.client.request("session.resumeAfterLimit", params)]);
      await vi.waitFor(() => expect(third.harness.sessions[0]?.sent).toEqual([text("Continue where you left off.")]));
      expect((await third.client.request("session.subscribe", { sessionId })).summary.limitResumeAt).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("keeps native follow-ups visible without a confirmed input echo", async () => {
    const f = await start(tempDir("mgr-followup-"));
    f.server.teams.stopClock();
    const project = await f.client.request("project.add", { path: tempDir("mgr-followup-project-") });
    const team = await f.client.request("team.create", { projectId: project.id, goal: "Count files", agents: [{ harness: "fake", displayName: "Theo" }] });
    const sessionId = team.members[0]!.sessionId;
    const view = () => sessionOpsTranscript.subscribe(f.server.sessions, "test", sessionId).view;
    f.server.teams.advance(2000);
    await vi.waitFor(() => expect(view().turnCompletions?.t1).toMatchObject({ kind: "fabric" }));
    const live = f.harness.sessions[0]!;
    const followUp = async (turnId: string) => {
      live.channel.push({ type: "turn.started", turnId, kind: "other" });
      live.reply(turnId, "Native closing text", { kind: "other" });
      await vi.waitFor(() => expect(view().turnCompletions?.[turnId]?.outcome).toBe("completed"));
      return view().items.find(i => i.id === turnId + "-a");
    };
    expect(await followUp("late")).not.toHaveProperty("teamReply");
    await f.client.request("session.send", { sessionId, input: text("A direct question") });
    await vi.waitFor(() => expect(view().turnCompletions?.t2?.outcome).toBe("completed"));
    expect(await followUp("direct")).not.toHaveProperty("teamReply");
  });

  it("supplies the team rulebook through adapter configuration and leaves private input unchanged", async () => {
    const f = await start(tempDir("mgr-rules-"));
    f.server.teams.stopClock();
    const launch = vi.spyOn(f.harness, "createSession");
    const project = await f.client.request("project.add", { path: tempDir("mgr-rules-project-") });
    const team = await f.client.request("team.create", { projectId: project.id, goal: "Count files", agents: [{ harness: "fake", displayName: "Mira" }] });
    const sessionId = team.members[0]!.sessionId;
    const input = text("First private question");
    await f.client.request("session.send", { sessionId, input });
    expect(launch.mock.calls[0]?.[0].teamInstructions).toEqual(expect.arrayContaining([
      expect.stringContaining("Work goes through tasks, even a one-line change."),
    ]));
    const view = () => sessionOpsTranscript.subscribe(f.server.sessions, "test", sessionId).view;
    await vi.waitFor(() => expect(view().items).toContainEqual(expect.objectContaining({ kind: "user_message", origin: "you", input })));
    expect(f.harness.sessions[0]!.sent[0]).toEqual(input);
  });

  it("enforces the team adapter contract on probe and steer admission", async () => {
    const harness = new FakeHarness();
    Object.assign(harness, { teamContract: { } });
    const f = await start(tempDir("mgr-contract-"), harness);
    f.server.teams.stopClock();
    const project = await f.client.request("project.add", { path: tempDir("mgr-contract-project-") });
    const team = await f.client.request("team.create", { projectId: project.id, goal: "Finish", agents: [{ harness: "fake", displayName: "Mira" }] });
    const sessionId = team.members[0]!.sessionId;
    await f.client.request("session.send", { sessionId, input: text("hang") });
    const live = harness.sessions[0]!;
    const steer = vi.fn(async () => "steer-1");
    Object.assign(live, { steer });
    await f.client.request("session.steer", { sessionId, input: text("follow up") });
    expect(steer).not.toHaveBeenCalled();
    expect(f.server.sessions.turnQueue.listMessages(sessionId).map(m => m.input)).toEqual([text("follow up")]);
    live.reply("t1", "done");
    await vi.waitFor(() => expect(live.sent).toEqual([text("hang"), text("follow up")]));

    const missingContract = new FakeHarness("no-team");
    Object.assign(missingContract, { teamContract: undefined });
    const f2 = await start(tempDir("mgr-contract-none-"), missingContract);
    await expect(f2.client.request("harness.probe", { harness: "no-team" })).resolves.toMatchObject({
      team: { capable: false, reason: expect.stringContaining("team delivery receipts and native instructions") },
    });
  });

  it("retires a session's turn-queue lane when the session is deleted", async () => {
    const { server, client } = await start(tempDir("mgr-retire-"));
    const project = await client.request("project.add", { path: tempDir("mgr-retire-proj-") });
    const { id: sessionId } = await client.request("session.create", { projectId: project.id, harness: "fake", draft: {}, input: text("hi") });
    expect(server.sessions.turnQueue.tracks(sessionId)).toBe(true);
    await client.request("session.delete", { sessionId });
    expect(server.sessions.turnQueue.tracks(sessionId)).toBe(false);
  });

  it("resets an account per member, keeps dismissed members Held, and drains their work on Resume", async () => {
    const f = await start(tempDir("mgr-limit-"));
    f.server.teams.stopClock();
    const project = await f.client.request("project.add", { path: tempDir("mgr-proj-") });
    const team = await f.client.request("team.create", { projectId: project.id, goal: "Check the answer", agents: [
      { harness: "fake", displayName: "Mira", autoResume: false }, { harness: "fake", displayName: "Theo" },
    ] });
    const sessionId = team.members[0]!.sessionId, automatic = team.members[1]!.sessionId;
    expect(team.members.map(m => m.autoResume)).toEqual([false, true]);
    await f.client.request("session.send", { sessionId: automatic, input: text("hang") });
    const live = f.harness.sessions[0]!;
    const resetAt = Date.now() + 60_000;
    live.channel.push({ type: "turn.completed", turnId: "t1", outcome: "failed", error: "Quota exhausted", rateLimitResetAt: resetAt, durationMs: 1 });
    live.channel.push({ type: "session.status", status: "idle" });
    const state = (id: string) => sessionOpsTranscript.subscribe(f.server.sessions, "test", id).summary;
    await vi.waitFor(() => expect([state(sessionId).presence, state(automatic).presence]).toEqual(["blocked", "blocked"]));
    await f.client.request("session.send", { sessionId, input: text("waiting for Mira") });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(resetAt + 1);
      live.channel.push({ type: "rateLimits.updated", windows: [] });
      await vi.waitFor(() => expect(state(sessionId)).toMatchObject({ presence: "held", limitResumeAt: resetAt }));
      await vi.waitFor(() => expect(live.sent.filter(input => input.some(p => p.type === "text" && p.text === "Continue where you left off."))).toHaveLength(1));
      await vi.waitFor(() => expect(state(automatic).presence).toBe("idle"));
      const needs = () => f.client.request("needsYou.list", { teamId: team.id });
      const [card] = await needs();
      expect(card).toMatchObject({ kind: "usage_limit_reset", summary: "Mira's usage limit has reset", sessionId });
      expect(f.harness.sessions).toHaveLength(1);
      await f.client.request("needsYou.resolve", { id: card!.id, action: "dismiss" });
      expect(await needs()).toEqual([]);
      expect(state(sessionId).presence).toBe("held");
      await f.client.request("team.resume", { sessionId });
      await vi.waitFor(() => expect(f.harness.sessions[1]?.sent[0]?.at(-1)).toEqual(text("waiting for Mira")[0]));
      expect(state(sessionId)).toMatchObject({ presence: "idle", limitResumeAt: null });
    } finally { vi.useRealTimers(); }
  });

  it("resumes a held member's cut-off turn from its reset card", async () => {
    const f = await start(tempDir("mgr-limit-"));
    f.server.teams.stopClock();
    const project = await f.client.request("project.add", { path: tempDir("mgr-proj-") });
    const team = await f.client.request("team.create", { projectId: project.id, goal: "Review the change", agents: [{ harness: "fake", displayName: "Mira" }] });
    const sessionId = team.members[0]!.sessionId;
    await f.client.request("session.setAutoResume", { sessionId, autoResume: false });
    expect((await f.client.request("team.get", { teamId: team.id })).members[0]?.autoResume).toBe(false);
    const { turnId } = await f.client.request("session.send", { sessionId, input: text("hang") });
    const live = f.harness.sessions[0]!;
    const resetAt = Date.now() + 60_000;
    live.channel.push({ type: "turn.completed", turnId: turnId!, outcome: "failed", error: "Usage limit reached", durationMs: 1, rateLimitResetAt: resetAt });
    live.channel.push({ type: "session.status", status: "idle" });
    await vi.waitFor(() => expect(memberPresence(f.server.sessions, sessionId)).toBe("blocked"));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(resetAt + 1);
      live.channel.push({ type: "rateLimits.updated", windows: [] });
      const needs = () => f.client.request("needsYou.list", { teamId: team.id });
      await vi.waitFor(() => expect(memberPresence(f.server.sessions, sessionId)).toBe("held"));
      const card = (await needs()).find(c => c.kind === "usage_limit_reset")!;
      const continuations = () => live.sent.filter(input => input.some(p => p.type === "text" && p.text === "Continue where you left off."));
      expect(continuations()).toHaveLength(0);
      await f.client.request("session.resumeAfterLimit", { sessionId, resetAt: card.createdAt });
      await vi.waitFor(() => expect(continuations()).toHaveLength(1));
      expect((await needs()).some(c => c.id === card.id)).toBe(false);
    } finally { vi.useRealTimers(); }
  });
});

async function checkpointProject() {
  const dataDir = tempDir("mgr-data-");
  const cwd = tempDir("mgr-proj-");
  await git(cwd, ["init", "-q", "-b", "main"]);
  await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "init"]);
  const running = await start(dataDir);
  const project = await running.client.request("project.add", { path: cwd });
  const store = Store.open(join(dataDir, "state.sqlite3"));
  cleanups.push(() => { if (store.db.isOpen) store.close(); });
  const repos = new Repos(store);
  const refs = async (prefix = "refs/terret/") =>
    (await git(cwd, ["for-each-ref", "--format=%(refname)", prefix])).trim().split(/\r?\n/).filter(Boolean);
  return { ...running, project, cwd, dataDir, repos, refs, store };
}

describe("Folders and chats", () => {
  it("rolls back a worktree whose selected base lacks the project subfolder", async () => {
    const { client, cwd } = await checkpointProject();
    const nested = join(cwd, "untracked");
    mkdirSync(nested);
    const project = await client.request("project.add", { path: nested });
    await expect(client.request("session.create", { projectId: project.id, harness: "fake", draft: {},
      workspace: "worktree", worktree: { branchName: "missing-subfolder" } })).rejects.toThrow("conversation folder is missing");
    expect(await client.request("session.list")).toEqual([]);
    expect((await git(cwd, ["branch", "--list", "missing-subfolder"])).trim()).toBe("");
  });

  it("removes an archived worktree even when the native archive write fails", async () => {
    const { client, project, harness } = await checkpointProject();
    const session = await client.request("session.create", { projectId: project.id, harness: "fake", workspace: "worktree",
      draft: {}, input: text("hello") });
    harness.history.archive.mockRejectedValueOnce(new Error("CLI write failed"));
    await expect(client.request("session.archive", { sessionId: session.id, archived: true, removeWorktree: true }))
      .resolves.toMatchObject({ keptFolder: null, warning: expect.stringContaining("CLI write failed") });
    expect(existsSync(session.worktree!.path)).toBe(false);
  });

  it("keeps project removal hidden and resumes from its receipt on restart", async () => {
    const { server, client, project, cwd, dataDir, stop, refs } = await checkpointProject();
    const { id } = await client.request("session.create", { projectId: project.id, harness: "fake", draft: {} });
    await git(cwd, ["update-ref", `refs/terret/${id}/turn/before`, "HEAD"]);
    vi.spyOn(server.sessions.repos.projects, "deleteProject").mockImplementationOnce(() => { throw new Error("DB write failed"); });
    await expect(client.request("project.delete", { projectId: project.id, confirmedTeamIds: [] })).rejects.toThrow("DB write failed");
    expect(server.sessions.repos.projects.getProject(project.id)).toBeDefined();
    expect(await refs()).toEqual([]);
    expect(await client.request("project.list", {})).toEqual([]);
    expect(await client.request("session.list", { includeArchived: true })).toEqual([]);
    await stop();
    const next = await start(dataDir);
    expect(next.server.sessions.repos.projects.getProject(project.id)).toBeUndefined();
    expect(next.server.sessions.repos.sessions.getSession(id)).toBeUndefined();
  });

  it("reserves the first fork launch before checkpoint inheritance finishes", async () => {
    const { server, client, project, harness } = await checkpointProject();
    const parent = await client.request("session.create", { projectId: project.id, harness: "fake", draft: {}, input: text("parent") });
    vi.spyOn(harness.sessions[0]!, "fork").mockResolvedValueOnce({ harness: "fake", nativeId: "forked", cwd: parent.cwd });
    const waiting = gate(), release = gate();
    const inherit = server.sessions.checkpoints.inherit.bind(server.sessions.checkpoints);
    vi.spyOn(server.sessions.checkpoints, "inherit").mockImplementationOnce(async (...args) => {
      waiting.resolve();
      await release.promise;
      return inherit(...args);
    });
    const fork = client.request("session.fork", { sessionId: parent.id });
    await Promise.race([waiting.promise, fork]);
    try {
      const child = (await client.request("session.list")).find(s => s.id !== parent.id)!;
      const entry = server.sessions.entry(child.id);
      expect(entry.starting).toBeTruthy();
      expect(harness.resumed).toEqual([]);
    } finally {
      release.resolve();
      await fork;
    }
    expect(harness.resumed).toHaveLength(1);
  });

  it("reveals the repository hiding a visible linked worktree in Ctrl+K", async () => {
    const { client, cwd, project, harness } = await checkpointProject();
    const outer = mkdtempSync(join(process.cwd(), ".mgr-hidden-root-"));
    cleanups.push(() => rmSync(outer, { recursive: true, force: true }));
    const linked = join(outer, "linked");
    await git(cwd, ["worktree", "add", "--detach", linked]);
    const worktree = await client.request("project.add", { path: linked });
    harness.native.push(NativeSessionRef.parse({ nativeId: "linked", cwd: linked, title: "Linked session", createdAt: 1, updatedAt: 2 }));
    await client.request("project.hide", { projectId: project.id });
    const browse = async () => (await client.request("nativeSessions.browse", {})).rows;
    expect(await browse()).toMatchObject([{ nativeId: "linked", otherReason: "hiddenFolder", projectToRevealId: project.id }]);
    await client.request("nativeSessions.reveal", { projectId: project.id });
    expect(await client.request("project.list")).toContainEqual(expect.objectContaining({ id: project.id, hidden: false }));
    expect((await browse())[0]?.otherReason).toBeUndefined();
  });

  it("reports missing folders and the main checkout of linked worktrees without changing stored projects", async () => {
    const { client, cwd, project } = await checkpointProject();
    const root = tempDir("mgr-sidebar-");
    const linked = join(root, "linked");
    await git(cwd, ["worktree", "add", "--detach", linked]);
    const subdir = join(linked, "src");
    mkdirSync(subdir);
    const worktree = await client.request("project.add", { path: subdir });
    const absent = join(root, "gone");
    mkdirSync(absent);
    const missing = await client.request("project.add", { path: absent });
    renameSync(absent, join(root, "moved"));
    expect(await client.request("project.sidebarFolders")).toEqual({
      missing: [missing.id], repositories: { [worktree.id]: project.path },
    });
    expect(await client.request("project.list")).toContainEqual(missing);
  });

  it("keeps sessions, teams, their databases and checkpoint refs through Unpin, Hide and Remove from the sidebar", async () => {
    const { client, server, harness, repos, refs, project, dataDir, cwd } = await checkpointProject();
    const projectId = project.id;
    expect(await client.request("project.pin", { projectId, pinned: false })).toMatchObject({ pinned: false, hidden: false });
    const pinned = await client.request("project.add", { path: tempDir("zzz-pin-") });
    expect((await client.request("project.list")).map(p => p.id)).toEqual([pinned.id, projectId]);
    const { id } = await client.request("session.create", { projectId, harness: "fake", workspace: "worktree", draft: { mode: "ask" }, input: text("write hello") });
    const team = await client.request("team.create", { projectId, name: "Research", goal: "Read", agents: [{ harness: "fake", displayName: "Mira" }] });
    await server.sessions.checkpoints.settled(id);
    const originalRefs = await refs(), items = repos.items.listItems(id);
    expect(originalRefs.some(ref => ref.startsWith(`refs/terret/${id}/`))).toBe(true);
    expect(items.length).toBeGreaterThan(0);
    await client.request("project.pin", { projectId, pinned: true });
    for (const action of ["project.pin", "project.hide"] as const) {
      if (action === "project.pin") await client.request(action, { projectId, pinned: false });
      else await client.request(action, { projectId });
      expect((await client.request("project.list")).find(p => p.id === projectId)).toMatchObject({ pinned: false, hidden: action !== "project.pin" });
      expect(repos.items.listItems(id)).toEqual(items);
      expect(harness.sessions[0]!.closed).toBe(false);
      expect(repos.sessions.getSession(id)?.worktree).toBeTruthy();
      expect(repos.checkpoints.getCheckpoint(id, "t1")?.after).toBeTruthy();
      expect((await client.request("team.get", { teamId: team.id })).name).toBe("Research");
      expect(existsSync(join(dataDir, "teams", team.id + ".sqlite"))).toBe(true);
      expect(await refs()).toEqual(originalRefs);
      if (action === "project.hide") expect(await client.request("project.add", { path: cwd, pin: false })).toMatchObject({ id: projectId, hidden: false });
    }
    expect(await client.request("project.add", { path: cwd })).toMatchObject({ id: projectId, pinned: true, hidden: false });
  });

  it("isolates each chat and fork, including when portable data is inside a repository", async () => {
    const dataDir = tempDir("mgr-chats-");
    await git(dataDir, ["init", "-qb", "main"]);
    await git(dataDir, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "seed"]);
    const { server, client, harness } = await start(dataDir);
    const create = { harness: "fake", draft: { mode: "ask" } } as const;
    const first = await client.request("session.create", { ...create, input: text("write my file") });
    const second = await client.request("session.create", { ...create, projectId: null });
    const fork = await client.request("session.fork", { sessionId: first.id });
    expect(new Set([first.cwd, second.cwd, fork.cwd]).size).toBe(3);
    for (const chat of [first, second, fork]) {
      expect(chat).toMatchObject({ projectId: CHATS_PROJECT_ID, cwd: join(dataDir, "chats", chat.id), worktree: null });
    }
    expect(readFileSync(join(first.cwd, "out.txt"), "utf8")).toBe("my file\n");
    expect(readdirSync(second.cwd)).toEqual([]);
    expect(readdirSync(fork.cwd)).toEqual([]);
    expect(harness.resumed.at(-1)?.cwd).toBe(fork.cwd);
    expect(await client.request("project.list")).toEqual([]);
    expect(await client.request("project.git", { projectId: first.projectId })).toEqual({ isRepo: false, branch: null, hasCommits: false });
    await server.sessions.checkpoints.settled(first.id);
    expect((await client.request("session.subscribe", { sessionId: first.id })).view.turnChanges).toEqual({});
    expect(await git(dataDir, ["for-each-ref", "refs/terret/"])).toBe("");
    expect((await client.request("diff.workingTree", { sessionId: first.id, target: { kind: "uncommitted" } })).files).toEqual([]);
    await expect(client.request("session.create", { ...create, workspace: "worktree" })).rejects.toThrow("project folder");
    await expect(client.request("session.rewind", { sessionId: first.id, turnId: "t1", choices: { conversation: false, files: true } })).rejects.toThrow("checkpoints");
    const agents = [{ harness: "fake", displayName: "Mira" }];
    await expect(client.request("team.create", { projectId: first.projectId, goal: "Shared", agents })).rejects.toThrow("project folder");
    await expect(client.request("team.fromSession", { sessionId: first.id, displayName: "Theo", agents })).rejects.toThrow("project folder");
    expect(await client.request("team.list")).toEqual([]);
  });

});

async function callMemberTool(tools: MemberTools, ...args: Parameters<MemberTools["call"]>) {
  let result = await tools.call(...args);
  // An unread-items refusal shows the member what changed before they retry.
  if (result.isError && result.content.startsWith("unread_items:")) result = await tools.call(...args);
  expect(result.isError, result.content).toBe(false);
  return JSON.parse(result.content);
}

describe("Team controls", () => {
  it("repairs both kinds of worktree after the data folder moves and retries a checkpointed removal on startup", async () => {
    const cwd = tempDir("mgr-move-proj-"), parent = tempDir("mgr-move-");
    const claudeConfig = join(parent, "claude");
    vi.stubEnv("CLAUDE_CONFIG_DIR", claudeConfig);
    cleanups.push(() => vi.unstubAllEnvs());
    const transcripts = (folder: string) => join(claudeConfig, "projects", claudeProjectName(folder));
    const original = join(parent, "old"), moved = join(parent, "new");
    const fixtureAdapter = () => Object.assign(new FakeHarness(), { nativeLocation: { relocateTranscripts: moveClaudeTranscripts } });
    await git(cwd, ["init", "-qb", "main"]);
    writeFileSync(join(cwd, "one"), "original");
    await git(cwd, ["add", "."]);
    await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "seed"]);
    const first = await start(original, fixtureAdapter());
    first.server.teams.stopClock();
    const project = await first.client.request("project.add", { path: cwd });
    const solo = await first.client.request("session.create", { projectId: project.id, harness: "fake", workspace: "worktree", draft: { mode: "ask" } });
    await first.client.request("session.send", { sessionId: solo.id, input: text("Review this checkout") });
    const fork = await first.client.request("session.fork", { sessionId: solo.id });
    const edit = await first.client.request("session.fork", { sessionId: solo.id, point: { position: "before", turnId: "t1" } });
    for (const child of [fork, edit]) expect(child).toMatchObject({ cwd: solo.cwd, worktree: null, sharedWorktree: solo.worktree });
    const chat = await first.client.request("session.create", { harness: "fake", draft: { mode: "ask" }, input: text("write chat files") });
    for (const s of [solo, chat]) {
      mkdirSync(transcripts(s.cwd), { recursive: true });
      writeFileSync(join(transcripts(s.cwd), "conversation.jsonl"), s.id);
    }
    const team = await first.client.request("team.create", { projectId: project.id, agents: [{ harness: "fake", displayName: "Owner" }], goal: "Repair", defaultWorkspace: "worktree" });
    const owner = team.members[0]!.sessionId, teamId = team.id;
    const tools = first.server.teams.toolsFor(owner)!;
    const { tasks: [taskId] } = await callMemberTool(tools, "raise", { kind: "new_task", body: { title: "Move", acceptanceCriteria: ["Works"] } });
    await first.client.request("team.workAction", { teamId, action: { type: "assign", kind: "task", id: taskId, agent: owner, expectedOwner: null } });
    const folder = (await first.client.request("team.get", { teamId })).tasks[0]!.worktree!.folder;
    writeFileSync(join(folder, "one"), "reviewed");
    const sub = await callMemberTool(tools, "submit", { kind: "task", id: taskId, files: ["one"] });
    expect(await first.client.request("team.workAction", { teamId, action: { type: "claimReview", id: taskId, submissionId: sub.id } })).toEqual({ ok: true });
    const board = await first.client.request("team.get", { teamId });
    const review = board.tasks.find(t => t.id === taskId)!.reviews.find(r => r.submissionId === sub.id && r.reviewer === null && r.state === "claimed")!;
    await first.client.request("team.workAction", { teamId, action: { type: "submitReview", id: review.id,
      criteria: [{ criterion: "Works", passed: true, evidence: "Checked" }] } });
    const accepted = await vi.waitFor(async () => {
      const revision = (await first.client.request("team.get", { teamId })).tasks.find(t => t.id === taskId)?.acceptedRevision;
      expect(revision).toBeTruthy();
      return revision!;
    }, { timeout: 8000 });
    const merge = { teamId, taskId, revision: accepted };
    const { target } = await first.client.request("team.previewMerge", merge);
    await first.client.request("team.mergeAcceptedRevision", { ...merge, target });
    await first.stop();
    renameSync(original, moved);
    const second = await start(moved, fixtureAdapter());
    second.server.teams.stopClock();
    const repaired = (await second.client.request("team.get", { teamId })).tasks[0]!.worktree!.folder;
    const repairedSolo = second.server.sessions.listSessions().find(s => s.id === solo.id)!;
    expect(repairedSolo.cwd).toBe(solo.cwd.replace(original, moved));
    expect(repairedSolo.worktree!.path).toBe(repairedSolo.cwd);
    for (const child of [fork, edit]) {
      const { summary } = await second.client.request("session.subscribe", { sessionId: child.id });
      expect(summary).toMatchObject({ cwd: repairedSolo.cwd, worktree: null, sharedWorktree: repairedSolo.worktree });
    }
    const repairedChat = second.server.sessions.listSessions().find(s => s.id === chat.id)!;
    expect(repairedChat.cwd).toBe(chat.cwd.replace(original, moved));
    expect(readFileSync(join(repairedChat.cwd, "out.txt"), "utf8")).toBe("chat files\n");
    for (const [before, after] of [[solo, repairedSolo], [chat, repairedChat]] as const) {
      expect(existsSync(transcripts(before.cwd))).toBe(false);
      expect(readFileSync(join(transcripts(after.cwd), "conversation.jsonl"), "utf8")).toBe(after.id);
    }
    await second.client.request("session.send", { sessionId: chat.id, input: text("continue") });
    expect(second.harness.resumed).toContainEqual({ harness: "fake", nativeId: chat.nativeId, cwd: repairedChat.cwd });
    expect(repaired).toBe(folder.replace(original, moved));
    const list = await git(cwd, ["worktree", "list", "--porcelain"]);
    for (const path of [repaired, repairedSolo.cwd]) expect(list).toContain(path.replaceAll("\\", "/"));
    expect(list).not.toContain(original.replaceAll("\\", "/"));
    writeFileSync(join(repaired, "late"), "keep me");
    vi.spyOn(sessionTeam, "releaseTaskFolder").mockRejectedValueOnce(new Error("folder in use"));
    expect(await second.client.request("team.removeWorktree", { teamId, taskId })).toMatchObject({ state: "removing" });
    await second.stop();
    // Git may unlink the checkout and some files before hitting an open Windows handle.
    rmSync(join(repaired, ".git"));
    rmSync(join(repaired, "one"));
    writeFileSync(join(repaired, "late"), "kept after unlink");
    const third = await start(moved, fixtureAdapter());
    const after = (await third.client.request("team.get", { teamId })).tasks[0]!.worktree!;
    expect(after.state).toBe("removed");
    expect(existsSync(repaired)).toBe(false);
    expect(await git(cwd, ["show", after.finalCheckpoint + ":late"])).toBe("kept after unlink");
    expect(await git(cwd, ["show", after.finalCheckpoint + ":one"])).toBe("reviewed");
    expect(existsSync(repairedSolo.cwd)).toBe(true);
  });

  it("keeps a Planning turn's changes across rewind and restart, including overlap with an ordinary session", async () => {
    const { client, server, project, cwd, repos, stop, dataDir } = await checkpointProject();
    server.teams.stopClock();
    writeFileSync(join(cwd, "out.txt"), "tracked\n");
    await git(cwd, ["add", "out.txt"]);
    const solo = await client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" }, input: text("hang") });
    const team = await client.request("team.create", { projectId: project.id, goal: "Design a change", agents: [{ harness: "fake", displayName: "Mira" }] });
    const teamId = team.id, sessionId = team.members[0]!.sessionId;
    await client.request("team.setPlanning", { teamId, scope: "team", on: true });
    const { turnId } = await client.request("session.send", { sessionId, input: text("write prototype") });
    await vi.waitFor(() => expect(repos.checkpoints.getCheckpoint(sessionId, turnId!)?.after).toBeTruthy(), { timeout: 5000 });
    expect(repos.checkpoints.getCheckpoint(solo.id, "t1")?.planning).toBeNull();
    const [card] = await client.request("needsYou.list", { teamId });
    expect(card).toMatchObject({ sessionId, planning: { files: ["out.txt"], concurrent: true } });
    await client.request("session.rewind", { sessionId, turnId: turnId!, choices: { conversation: true, files: false } });
    await stop();
    const second = await start(dataDir);
    second.server.teams.stopClock();
    expect(await second.client.request("needsYou.list", { teamId })).toEqual([card]);
    const target = { sessionId, turnId: turnId! };
    expect(await second.client.request("diff.turn", target)).toEqual({ files: [], truncated: false });
    expect(await second.client.request("diff.turn", { ...target, planningOnly: true })).toMatchObject({
      concurrent: true, files: [{ path: join(cwd, "out.txt"), diff: expect.stringContaining("+prototype") }],
    });
    await second.client.request("needsYou.resolve", { id: card!.id, action: "dismiss" });
    expect(await second.client.request("needsYou.list")).toEqual([]);
  });

  it("keeps a plan, an assigned text-only submission and its review card across reopening the team", async () => {
    const { server, client } = await start(tempDir("mgr-work-"));
    server.teams.stopClock();
    const project = await client.request("project.add", { path: tempDir("mgr-text-") });
    const team = await client.request("team.create", { projectId: project.id, goal: "Document dates", agents: [{ harness: "fake", displayName: "Mira" }] });
    const teamId = team.id, agent = team.members[0]!.sessionId;
    await client.request("session.send", { sessionId: agent, input: text("hang") });
    const tools = server.teams.toolsFor(agent)!;
    const { id: decisionId } = await callMemberTool(tools, "raise", { kind: "plan", body: { tasks: [{ title: "Date format", acceptanceCriteria: ["Includes a date"] }] } });
    const plan = await client.request("team.rule", { teamId, decisionId, approve: true });
    const id = plan.tasks![0]!;
    await client.request("team.workAction", { teamId, action: { type: "assign", kind: "task", id, agent, expectedOwner: null } });
    await callMemberTool(tools, "submit", { kind: "task", id, text: "Use YYYY-MM-DD, for example 2026-01-01." });
    await server.teams.closeTeam(teamId);
    const [task] = (await client.request("team.get", { teamId })).tasks;
    expect(task?.submission).toMatchObject({ tree: null, revisionId: null, text: expect.stringContaining("YYYY-MM-DD") });
    expect(await client.request("needsYou.list", { teamId })).toMatchObject([{ work: { kind: "review_needed", taskId: id, submissionId: task?.submission?.id } }]);
  });

  it("projects each pending request into the roster while an agent remains blocked", async () => {
    const { server, client, harness } = await start(tempDir("mgr-review-"));
    server.teams.stopClock();
    const project = await client.request("project.add", { path: tempDir("mgr-folder-") });
    const team = await client.request("team.create", { projectId: project.id, goal: "Review the change", agents: [{ harness: "fake", displayName: "Mira" }] });
    const teamId = team.id, sessionId = team.members[0]!.sessionId;
    await client.request("session.send", { sessionId, input: text("ask") });
    const notices: string[] = [];
    client.on("team.updated", n => notices.push(n.teamId));
    harness.sessions[0]!.channel.push({ type: "request.opened", request: { id: "r2", turnId: "t1", itemId: null,
      reason: null, defaultToNo: false, kind: "tool", name: "Read", title: "Read notes", input: {}, choices: [{ id: "allow", label: "Allow once" }, { id: "deny", label: "Deny" }] } });
    await vi.waitFor(() => expect(notices).toContain(teamId));
    const member = (await client.request("team.get", { teamId })).members[0]!;
    expect(member.requests).toEqual([
      { id: "r1", title: "Run a command", kind: "command", command: "rm -rf build", defaultToNo: false, outsideFolders: false, allowDeny: true, asksAccess: false, reason: null, mainCopy: false },
      { id: "r2", title: "Use a tool", kind: "tool", name: "Read", hasDetails: true, defaultToNo: false, outsideFolders: false, allowDeny: true, asksAccess: false, reason: null, mainCopy: false },
    ]);
    expect(member.activity).toBe("Waiting for your input");
    await client.request("settings.set", { integrations: { enabled: false } });
    expect((await client.request("team.get", { teamId })).members[0]!.requests).toEqual([
      { id: "r1", title: "Run a command", kind: "summary" }, { id: "r2", title: "Use a tool", kind: "summary" },
    ]);
  });

  it("keeps team inline answers one-time and sends amendment-only approvals to chat", async () => {
    const { server, client, harness } = await start(tempDir("mgr-review-"));
    server.teams.stopClock();
    const project = await client.request("project.add", { path: tempDir("mgr-folder-") });
    const team = await client.request("team.create", { projectId: project.id, goal: "Review a change", agents: [{ harness: "fake", displayName: "Mira" }] });
    const sessionId = team.members[0]!.sessionId;
    await client.request("session.send", { sessionId, input: text("hang") });
    const live = harness.sessions[0]!;
    const command = { kind: "command", turnId: "t1", itemId: null, command: "git status", cwd: null, reason: null, defaultToNo: false } as const;
    const amendment = { id: "amendment-0", label: "Accept and allow commands starting with git status" };
    live.channel.push({ type: "request.opened", request: { ...command, id: "scoped",
      choices: [{ id: "allow", label: "Allow once" }, amendment, { id: "deny", label: "Deny" }] } });
    live.channel.push({ type: "request.opened", request: { ...command, id: "amend", choices: [amendment] } });
    await vi.waitFor(async () => expect((await client.request("team.get", { teamId: team.id })).members[0]!.requests).toMatchObject([
      { id: "scoped", allowDeny: true }, { id: "amend", allowDeny: false },
    ]));
    const view = (await client.request("session.subscribe", { sessionId })).view;
    expect(view.requests[1]).toMatchObject({ id: "amend", choices: [amendment] });
    await client.request("session.respond", { sessionId, requestId: "scoped", response: { kind: "decision", decision: "allow" } });
    await client.request("session.respond", { sessionId, requestId: "amend", response: { kind: "approval_choice", id: amendment.id } });
    expect(live.responses).toEqual([
      { id: "scoped", response: { kind: "decision", decision: "allow" } },
      { id: "amend", response: { kind: "approval_choice", id: amendment.id } },
    ]);
  });

  it("holds idle and working members and interrupts the running private turn", async () => {
    const { server, client, harness } = await start(tempDir("mgr-stop-"));
    server.teams.stopClock();
    const project = await client.request("project.add", { path: tempDir("mgr-folder-") });
    const team = await client.request("team.create", { projectId: project.id, goal: "Discuss the work",
      agents: ["Mira", "Theo"].map(displayName => ({ harness: "fake", displayName })) });
    const sessionId = team.members[0]!.sessionId;
    await client.request("session.send", { sessionId, input: text("hang") });
    const interrupt = vi.spyOn(harness.sessions[0]!, "interrupt");
    await client.request("team.stop", { teamId: team.id });
    expect(interrupt).toHaveBeenCalledTimes(1);
    expect((await client.request("team.get", { teamId: team.id })).members.map(m => m.held)).toEqual([true, true]);
    await client.request("team.resume", { sessionId });
    expect((await client.request("team.get", { teamId: team.id })).members.map(m => m.held)).toEqual([false, true]);
  });
});

describe("checkpoint cleanup", () => {
  it("keeps completed team edit evidence through rewind and clear, excluding failed and solo edits", async () => {
    const { client, server, repos, harness, project, cwd } = await checkpointProject();
    repos.teams.insertTeam({ id: "team", projectId: project.id, name: "Team", createdAt: 1 });
    const settings = { mode: "ask", model: null, effort: null, planMode: false } as const;
    const { id } = await sessionOpsCreation.create(server.sessions, project.id, "fake", settings, { input: text("write one"), workspace: "local", member: { teamId: "team", displayName: "Mira" } });
    const sendEdit = (s: FakeSession, id: string, status: "completed" | "failed" = "completed") => s.channel.push({ type: "item.completed", item: {
      kind: "tool", tool: "edit", id, name: "edit", title: "edit", input: {}, turnId: "t1", startedAt: 1, completedAt: 2, status,
      output: null, exitCode: null, durationMs: null, changes: [{ path: id, movePath: null, kind: "update", diff: "" }],
    } });
    sendEdit(harness.sessions[0]!, "mine");
    sendEdit(harness.sessions[0]!, "denied", "failed");
    await vi.waitFor(() => expect(repos.checkpoints.getCheckpoint(id, "t1")?.after).toBeTruthy(), { timeout: 5000 });
    await client.request("session.rewind", { sessionId: id, turnId: "t1", choices: { conversation: true, files: false } });
    const expected = [{ sessionId: id, turnId: "t1", path: join(cwd, "mine"), at: 2 }];
    expect(repos.checkpoints.editsInFolder(cwd, 0)).toEqual(expected);
    expect(repos.items.listItems(id)).toEqual([]);
    await client.request("session.send", { sessionId: id, input: text("again") });
    await client.request("session.subscribe", { sessionId: id });
    const cleared = new Promise<void>(resolve => client.on("session.snapshot", s => { if (!s.view.items.length) resolve(); }));
    harness.sessions[0]!.channel.push({ type: "history.reset", reason: "clear" });
    await cleared;
    await sessionOpsCreation.create(server.sessions, project.id, "fake", settings, { input: text("solo") });
    sendEdit(harness.sessions.at(-1)!, "solo");
    await client.request("settings.set", { integrations: { enabled: false } });
    const off = await sessionOpsCreation.create(server.sessions, project.id, "fake", settings, { input: text("off"), workspace: "local", member: { teamId: "team", displayName: "Off" } });
    sendEdit(harness.sessions.at(-1)!, "off");
    await vi.waitFor(() => expect(repos.items.listItems(off.id)).toContainEqual(expect.objectContaining({ id: "off" })));
    expect(repos.checkpoints.editsInFolder(cwd, 0)).toEqual(expected);
  });

  it("restores selected or all changed files from before, including untracked additions and both ends of renames", async () => {
    const { client, project, cwd, repos, harness } = await checkpointProject();
    const put = (name: string, body: string) => writeFileSync(join(cwd, name), body + "\n");
    const read = (name: string) => readFileSync(join(cwd, name), "utf8").trim();
    put("changed.txt", "before");
    put("removed.txt", "restore deletion");
    put("old.txt", "rename");
    put("unrelated.txt", "at claim");
    const { id: sessionId } = await client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" }, input: text("hang") });
    const target = { sessionId, turnId: "t1" };
    put("changed.txt", "after");
    put("new[1].txt", "new file");
    rmSync(join(cwd, "removed.txt"));
    renameSync(join(cwd, "old.txt"), join(cwd, "moved.txt"));
    harness.sessions[0]!.reply("t1", "finished");
    await vi.waitFor(() => expect(repos.checkpoints.getCheckpoint(sessionId, "t1")?.after).toBeTruthy(), { timeout: 5000 });
    expect(await client.request("session.checkpointPaths", target)).toEqual(["changed.txt", "moved.txt", "new[1].txt", "old.txt", "removed.txt"]);
    put("unrelated.txt", "later staged work");
    await git(cwd, ["add", "--", "unrelated.txt"]);
    const staging = readFileSync(join(cwd, ".git", "index"));
    const outside = tempDir("mgr-outside-");
    symlinkSync(outside, join(cwd, "shortcut"), "junction");
    for (const path of ["../outside.txt", join(outside, "file"), "shortcut/file", ".git/config", "."]) {
      await expect(client.request("session.restoreFromCheckpoint", { ...target, paths: ["changed.txt", path] })).rejects.toThrow();
      expect(read("changed.txt")).toBe("after");
    }
    const paths = ["changed.txt", "new[1].txt"];
    expect(await client.request("session.restoreFromCheckpoint", { ...target, paths })).toEqual({ ok: true, filesChanged: paths });
    expect(read("changed.txt")).toBe("before");
    expect(existsSync(join(cwd, "new[1].txt"))).toBe(false);
    expect(existsSync(join(cwd, "removed.txt"))).toBe(false);
    await client.request("session.restoreFromCheckpoint", target);
    expect(read("removed.txt")).toBe("restore deletion");
    expect(read("old.txt")).toBe("rename");
    expect(existsSync(join(cwd, "moved.txt"))).toBe(false);
    expect(read("unrelated.txt")).toBe("later staged work");
    expect(readFileSync(join(cwd, ".git", "index"))).toEqual(staging);
  });

  it.each([false, true])("refuses a checkpoint restore during a later turn and preserves its edits (member=%s)", async member => {
    const { client, server, project, cwd, repos, harness } = await checkpointProject();
    if (member) repos.teams.insertTeam({ id: "team", projectId: project.id, name: "Team", createdAt: 1 });
    const file = join(cwd, "out.txt");
    writeFileSync(file, "before\n");
    const settings = { mode: "ask", model: null, effort: null, planMode: false } as const;
    const { id: sessionId } = await sessionOpsCreation.create(server.sessions, project.id, "fake", settings, { input: text("write first"), workspace: "local", member: member ? { teamId: "team", displayName: "Mira" } : undefined });
    await vi.waitFor(() => expect(repos.checkpoints.getCheckpoint(sessionId, "t1")?.after).toBeTruthy(), { timeout: 5000 });
    const running = await client.request("session.send", { sessionId, input: text("hang") });
    expect(running.turnId).toBe("t2");
    writeFileSync(file, "work in progress\n");
    const target = { sessionId, turnId: "t1", paths: ["out.txt"] };
    await expect(client.request("session.restoreFromCheckpoint", target)).rejects.toThrow("Stop the running turn before restoring files");
    expect(readFileSync(file, "utf8")).toBe("work in progress\n");
    harness.sessions[0]!.reply("t2", "done");
    await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(server.sessions, "test", sessionId).view.status).toBe("idle"));
    expect(await client.request("session.restoreFromCheckpoint", target)).toEqual({ ok: true, filesChanged: ["out.txt"] });
    expect(readFileSync(file, "utf8").trimEnd()).toBe("before");
  });

  it.each([false, true])("rewinds and clears rows and refs according to team membership (member=%s)", async member => {
    const { client, server, project, harness, refs, repos, stop, dataDir } = await checkpointProject();
    repos.teams.insertTeam({ id: "team", projectId: project.id, name: "Team", createdAt: 1 });
    const { id } = await sessionOpsCreation.create(server.sessions, project.id, "fake", { mode: "ask", model: null, effort: null, planMode: false },
      { input: text("write one"), workspace: "local", member: member ? { teamId: "team", displayName: "Mira" } : undefined });
    await client.request("session.send", { sessionId: id, input: text("write two") });
    await vi.waitFor(() => expect(repos.checkpoints.getCheckpoint(id, "t2")?.after).toBeTruthy(), { timeout: 5000 });
    const original = await refs();
    expect(original).toHaveLength(member ? 5 : 4);
    const first = repos.checkpoints.getCheckpoint(id, "t1")!;
    expect(first).toMatchObject({ beforePretaken: true, discarded: false, overlapUnknown: false });
    expect(first.endedAt).toBeGreaterThanOrEqual(first.startedAt!);
    await client.request("session.rewind", { sessionId: id, turnId: "t2", choices: { conversation: true, files: false } });
    expect(repos.checkpoints.getCheckpoint(id, "t1")?.discarded).toBe(false);
    expect(repos.checkpoints.getCheckpoint(id, "t2")?.discarded).toBe(member ? true : undefined);
    expect(await refs()).toEqual(member ? original : original.filter(ref => ref.includes("/t1/")));
    await client.request("session.subscribe", { sessionId: id });
    const cleared = new Promise<void>(resolve => client.on("session.snapshot", s => {
      if (!s.view.items.length && !Object.keys(s.view.turnChanges).length) resolve();
    }));
    harness.sessions.at(-1)!.channel.push({ type: "history.reset", reason: "clear" });
    await cleared;
    expect(repos.checkpoints.getCheckpoint(id, "t1")?.discarded).toBe(member ? true : undefined);
    expect(await refs()).toEqual(member ? original : []);
    await stop();
    const second = await start(dataDir);
    expect((await second.client.request("session.subscribe", { sessionId: id })).view).toMatchObject({ items: [], turnChanges: {} });
  });

  it.each([false, true])("deletes a solo session and its refs while keeping the worktree branch (already archived=%s)", async archived => {
    const { client, project, cwd, harness, refs, repos } = await checkpointProject();
    const session = await client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" }, workspace: "worktree", input: text("write test") });
    const preview = await client.request("session.worktreeRemoval", { sessionId: session.id });
    expect(preview?.changes.count).toBe(1);
    const confirmedChanges = preview!.changes.fingerprint;
    if (archived) {
      await client.request("session.archive", { sessionId: session.id, archived: true, removeWorktree: true, confirmedChanges });
      expect(await refs()).toHaveLength(2);
      expect(existsSync(session.cwd)).toBe(false);
    }
    const deleted = new Promise<string>(resolve => client.on("session.deleted", e => resolve(e.sessionId)));
    await client.request("session.delete", { sessionId: session.id, confirmedChanges });
    expect(await deleted).toBe(session.id);
    expect(harness.sessions[0]?.closed).toBe(true);
    expect(existsSync(session.cwd)).toBe(false);
    expect((await git(cwd, ["branch", "--list", session.worktree!.branch])).trim()).toBeTruthy();
    expect(await refs()).toEqual([]);
    expect(repos.sessions.getSession(session.id)).toBeUndefined();
    expect(harness.history.delete).not.toHaveBeenCalled();
    expect(repos.native.get("fake", harness.sessions[0]!.nativeId)).toMatchObject({ removedAt: expect.any(Number) });
    expect(repos.checkpoints.getCheckpoint(session.id, "t1")).toBeUndefined();
    expect(repos.items.listItems(session.id)).toEqual([]);
    expect(await client.request("session.list", { includeArchived: true })).toEqual([]);
  });

  it.each(["archive", "delete"] as const)("requires the current number of sharing sessions to remove the owner's folder on %s", async action => {
    const { client, project, harness, repos } = await checkpointProject();
    const owner = await client.request("session.create", { projectId: project.id, harness: "fake", draft: {}, workspace: "worktree", input: text("write test") });
    await vi.waitFor(() => expect(repos.checkpoints.getCheckpoint(owner.id, "t1")?.after).toBeTruthy(), { timeout: 5000 });
    const sessionId = owner.id;
    const parent = await client.request("session.fork", { sessionId });
    const fork = await client.request("session.fork", { sessionId: parent.id });
    expect(fork).toMatchObject({ cwd: owner.cwd, worktree: null, sharedWorktree: owner.worktree });
    const preview = await client.request("session.worktreeRemoval", { sessionId });
    expect(preview?.users).toBe(2);
    expect(await client.request("session.worktreeRemoval", { sessionId: parent.id })).toBeNull();
    const confirmedChanges = preview!.changes.fingerprint;

    const remove = (confirmedWorktreeUsers?: number) => action === "archive"
      ? client.request("session.archive", { sessionId, removeWorktree: true, confirmedWorktreeUsers, confirmedChanges })
      : client.request("session.delete", { sessionId, deleteNative: true, confirmedWorktreeUsers, confirmedChanges });
    await expect(remove()).rejects.toThrow("2 other sessions use this worktree");
    await client.request("session.archive", { sessionId: parent.id, removeWorktree: true });
    expect(existsSync(owner.cwd)).toBe(true);
    await expect(remove(2)).rejects.toThrow("1 other session uses this worktree");
    expect(harness.history.delete).not.toHaveBeenCalled();
    expect(harness.sessions[0]!.closed).toBe(false);
    await client.request("session.delete", { sessionId: parent.id });
    expect(existsSync(owner.cwd)).toBe(true);

    const running = await client.request("session.send", { sessionId: fork.id, input: text("hang") });
    await expect(remove(1)).rejects.toThrow("Another session is working in this folder");
    expect(existsSync(owner.cwd)).toBe(true);
    harness.sessions.at(-1)!.reply(running.turnId!, "Done");
    await vi.waitFor(async () => expect((await client.request("session.subscribe", { sessionId: fork.id })).view.activeTurnId).toBeNull());
    await remove(1);
    expect(existsSync(owner.cwd)).toBe(false);
    expect(harness.sessions.at(-1)!.closed).toBe(true);
    const snapshot = await client.request("session.subscribe", { sessionId: fork.id });
    expect(snapshot.summary).toMatchObject({ cwd: owner.cwd, archived: false, sharedWorktree: owner.worktree });
    expect(snapshot.view.items.length).toBeGreaterThan(0);
    await expect(client.request("session.restoreFromCheckpoint", { sessionId: fork.id, turnId: "t1" })).rejects.toThrow("This turn's checkout has been removed");
  });

  it.each(["archive", "delete"] as const)("keeps a folder that changed during CLI shutdown on %s, even when the count matches", async action => {
    const { client, project, harness, repos, refs, cwd, server } = await checkpointProject();
    writeFileSync(join(cwd, ".gitignore"), ".env*\n");
    await git(cwd, ["add", ".gitignore"]);
    await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "ignore env files"]);
    const session = await client.request("session.create", { projectId: project.id, harness: "fake", draft: {},
      workspace: "worktree", input: text("hello") });
    const sessionId = session.id, live = harness.sessions[0]!;
    await vi.waitFor(() => expect(repos.checkpoints.getCheckpoint(sessionId, "t1")?.after).toBeTruthy(), { timeout: 5000 });
    writeFileSync(join(session.cwd, ".env.old"), "local value");
    const preview = await client.request("session.worktreeRemoval", { sessionId });
    expect(preview?.changes).toMatchObject({ count: 1, ignored: [".env.old"] });
    const closeUnder = server.terminals.closeUnder.bind(server.terminals);
    vi.spyOn(server.terminals, "closeUnder").mockImplementationOnce(async path => {
      expect(live.closed).toBe(true);
      await closeUnder(path);
      renameSync(join(session.cwd, ".env.old"), join(session.cwd, ".env"));
    });
    const params = { sessionId, removeWorktree: true, confirmedChanges: preview!.changes.fingerprint };
    const result = action === "archive" ? await client.request("session.archive", params) : await client.request("session.delete", params);
    expect(result.keptFolder).toBe(session.cwd);
    expect(readFileSync(join(session.cwd, ".env"), "utf8")).toBe("local value");
    expect((await git(session.cwd, ["branch", "--show-current"])).trim()).toBe(session.worktree!.branch);
    expect(await refs()).toContain(`refs/terret/${sessionId}/t1/after`);
    if (action === "archive") expect(repos.sessions.getSession(sessionId)?.archived).toBeTruthy();
    else expect(repos.sessions.getSession(sessionId)).toBeUndefined();
  });

  it("keeps a newly dirty folder after the person confirmed a clean archive", async () => {
    const { client, project, harness } = await checkpointProject();
    const session = await client.request("session.create", { projectId: project.id, harness: "fake", draft: {}, workspace: "worktree" });
    const sessionId = session.id, live = harness.sessions[0]!;
    expect((await client.request("session.worktreeRemoval", { sessionId }))?.changes.count).toBe(0);
    const close = live.close.bind(live);
    vi.spyOn(live, "close").mockImplementationOnce(async () => {
      writeFileSync(join(session.cwd, "last-edit"), "saving on exit");
      await close();
    });
    expect((await client.request("session.archive", { sessionId, removeWorktree: true })).keptFolder).toBe(session.cwd);
    expect(readFileSync(join(session.cwd, "last-edit"), "utf8")).toBe("saving on exit");
  });

  it("keeps dirty work on default deletion, including its checkpoint refs", async () => {
    const { client, project, repos, refs, stop, dataDir } = await checkpointProject();
    const session = await client.request("session.create", { projectId: project.id, harness: "fake", draft: {},
      workspace: "worktree", input: text("write draft") });
    await vi.waitFor(() => expect(repos.checkpoints.getCheckpoint(session.id, "t1")?.after).toBeTruthy(), { timeout: 5000 });
    expect((await client.request("session.delete", { sessionId: session.id })).keptFolder).toBe(session.cwd);
    expect(readFileSync(join(session.cwd, "out.txt"), "utf8")).toBe("draft\n");
    await stop();
    const future = Date.now() + 40 * 86_400_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(future);
    try { await start(dataDir); } finally { clock.mockRestore(); }
    expect(await refs()).toContain(`refs/terret/${session.id}/t1/after`);
  });

  it("deletes the owner without interrupting a working fork when keeping the folder", async () => {
    const { client, project, harness, repos } = await checkpointProject();
    const owner = await client.request("session.create", { projectId: project.id, harness: "fake", draft: {},
      workspace: "worktree", input: text("write shared") });
    await vi.waitFor(() => expect(repos.checkpoints.getCheckpoint(owner.id, "t1")?.after).toBeTruthy(), { timeout: 5000 });
    const fork = await client.request("session.fork", { sessionId: owner.id });
    await client.request("session.send", { sessionId: fork.id, input: text("hang") });
    const working = harness.sessions.at(-1)!;
    expect((await client.request("session.delete", { sessionId: owner.id, removeWorktree: false })).keptFolder).toBe(owner.cwd);
    expect(working.closed).toBe(false);
    expect(readFileSync(join(fork.cwd, "out.txt"), "utf8")).toBe("shared\n");
  });

  it("closes a running session before native delete and keeps its worktree, checkpoints and transcript on failure", async () => {
    const { client, project, harness, repos, refs } = await checkpointProject();
    const session = await client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" },
      workspace: "worktree", input: text("write keep") });
    await vi.waitFor(() => expect(repos.checkpoints.getCheckpoint(session.id, "t1")?.after).toBeTruthy(), { timeout: 5000 });
    await client.request("session.send", { sessionId: session.id, input: text("hang") });
    const live = harness.sessions[0]!;
    const handle = { harness: "fake", nativeId: live.nativeId, cwd: session.cwd };
    const deleted = vi.fn();
    client.on("session.deleted", deleted);
    harness.history.delete.mockImplementationOnce(async () => {
      expect(live.closed).toBe(true);
      throw new Error("The transcript is gone, but its session folder remains.");
    });
    const remove = () => client.request("session.delete", { sessionId: session.id, deleteNative: true });
    await expect(remove()).rejects.toThrow(/Terret kept its copy.*session folder remains/);
    expect(harness.history.delete).toHaveBeenCalledExactlyOnceWith(handle);
    expect(deleted).not.toHaveBeenCalled();
    expect(repos.sessions.getSession(session.id)).toBeDefined();
    expect(repos.items.listItems(session.id)).toContainEqual(expect.objectContaining({ text: "echo: write keep" }));
    expect(repos.checkpoints.getCheckpoint(session.id, "t1")?.after).toBeTruthy();
    expect(await refs()).toContain(`refs/terret/${session.id}/t1/after`);
    expect(readFileSync(join(session.cwd, "out.txt"), "utf8")).toBe("keep\n");
    expect(repos.native.get("fake", live.nativeId)).toBeUndefined();
    await remove();
    expect(harness.history.delete.mock.calls).toEqual([[handle], [handle]]);
    expect(deleted).toHaveBeenCalledWith({ sessionId: session.id });
    expect(repos.sessions.getSession(session.id)).toBeUndefined();
    expect(repos.native.get("fake", live.nativeId)).toBeUndefined();
  });

  it("offers archive for both current and former members while their team exists", async () => {
    const { client, project, server, repos, store, harness } = await checkpointProject();
    const { id } = await client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" } });
    const summary = async () => (await client.request("session.list", { includeArchived: true })).find(s => s.id === id);
    expect((await summary())?.deleteBlockedByTeam).toBeUndefined();
    repos.teams.insertTeam({ id: "team", name: "Team", projectId: project.id, createdAt: 1 });
    await joinMember(server.sessions, id, "team");
    expect(await summary()).toMatchObject({ teamMember: true, deleteBlockedByTeam: true });
    await expect(client.request("session.delete", { sessionId: id })).rejects.toThrow(/archive/i);
    await expect(client.request("session.delete", { sessionId: id, deleteNative: true })).rejects.toThrow(/team needs.*checkpoints/i);
    await removeTeamMember(server.sessions, id);
    expect((await summary())?.teamMember).toBeUndefined();
    expect((await summary())?.deleteBlockedByTeam).toBe(true);
    await expect(client.request("session.delete", { sessionId: id })).rejects.toThrow(/archive/i);
    await expect(client.request("session.delete", { sessionId: id, deleteNative: true })).rejects.toThrow(/team needs.*checkpoints/i);
    expect(harness.history.delete).not.toHaveBeenCalled();
    expect(repos.sessions.getSession(id)).toBeDefined();
    store.db.prepare("DELETE FROM teams WHERE id = ?").run("team");
    await client.request("session.delete", { sessionId: id });
    expect(repos.sessions.getSession(id)).toBeUndefined();
  });

  it("rewinds to a turn with no timeline items without erasing the preceding turn", async () => {
    const { client, project, harness, refs, repos } = await checkpointProject();
    const { id } = await client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" }, input: text("keep") });
    const live = harness.sessions[0]!;
    live.channel.push({ type: "turn.started", turnId: "empty" });
    live.channel.push({ type: "turn.completed", turnId: "empty", outcome: "interrupted", error: null, durationMs: null });
    await client.request("session.send", { sessionId: id, input: text("drop") });
    await client.request("session.rewind", { sessionId: id, turnId: "empty", choices: { conversation: true, files: false } });
    expect(repos.checkpoints.checkpointTurns(id).map(t => t.turnId)).toEqual(["t1"]);
    expect((await refs()).map(ref => ref.split("/").at(-2))).toEqual(["t1", "t1"]);
    expect((await client.request("session.subscribe", { sessionId: id })).view.items.map(i => i.turnId)).toEqual(["t1", "t1"]);
  });

  it("deletes only the confirmed folder's sessions, team databases, sidecars and refs", async () => {
    const { client, server, harness, project, cwd, repos, refs, dataDir } = await checkpointProject();
    server.teams.stopClock();
    const other = await client.request("project.add", { path: tempDir("mgr-other-") });
    const { id } = await client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" }, input: text("write value") });
    const dir = join(dataDir, "teams");
    mkdirSync(dir, { recursive: true });
    for (const team of ["a", "a2", "ab"]) {
      repos.teams.insertTeam({ id: team, name: "Team " + team, createdAt: 1, projectId: team === "ab" ? other.id : project.id });
      if (team === "a") {
        await joinMember(server.sessions, id, team);
      } else {
        for (const suffix of ["", "-wal", "-shm"]) writeFileSync(join(dir, team + ".sqlite" + suffix), "kernel");
      }
      await git(cwd, ["update-ref", `refs/terret/team/${team}/base/task`, "HEAD"]);
    }
    const native = NativeSessionRef.parse({ nativeId: "from-cli", cwd, title: "From the CLI", createdAt: 1, updatedAt: 1 });
    harness.native.push(native);
    const archived = await client.request("nativeSessions.open", { cwd: project.path, harness: "fake", nativeId: native.nativeId });
    await client.request("session.archive", { sessionId: archived.id });
    const keep = await client.request("session.create", { projectId: other.id, harness: "fake", draft: { mode: "ask" } });
    const teams = await client.request("team.list", { projectId: project.id });
    expect(teams.map(t => t.name)).toEqual(["Team a", "Team a2"]);
    const memberNativeId = repos.sessions.getSession(id)!.nativeId!;
    await expect(client.request("project.delete", { projectId: project.id, confirmedTeamIds: ["a"] })).rejects.toThrow("teams changed");
    expect(repos.sessions.getSession(id)).toBeDefined();
    await client.request("project.delete", { projectId: project.id, confirmedTeamIds: teams.map(t => t.id) });
    expect(repos.sessions.getSession(id)).toBeUndefined();
    expect(repos.sessions.getSession(archived.id)).toBeUndefined();
    expect(harness.native).toEqual([native]);
    expect(harness.history.delete).not.toHaveBeenCalled();
    for (const nativeId of [memberNativeId, archived.nativeId!]) {
      expect(repos.native.get("fake", nativeId)).toMatchObject({ projectId: null, removedAt: expect.any(Number) });
    }
    expect(repos.native.get("fake", keep.nativeId!)).toBeUndefined();
    expect(repos.sessions.getSession(keep.id)).toBeDefined();
    expect(repos.items.listItems(id)).toEqual([]);
    expect(repos.checkpoints.checkpointTurns(id)).toEqual([]);
    expect(readFileSync(join(cwd, "out.txt"), "utf8")).toBe("value\n");
    for (const team of ["a", "a2", "ab"]) {
      expect(!!repos.teams.getTeam(team)).toBe(team === "ab");
      for (const suffix of ["", "-wal", "-shm"]) expect(existsSync(join(dir, team + ".sqlite" + suffix))).toBe(team === "ab");
    }
    expect(await refs()).toEqual(["refs/terret/team/ab/base/task"]);
  });

  it("finishes an in-progress member removal and rejects new team sessions while deleting the project", async () => {
    const { server, client, harness, project, dataDir } = await checkpointProject();
    const agent = { harness: "fake", displayName: "Mira" };
    const create = { projectId: project.id, goal: "Review", agents: [agent] };
    const team = await client.request("team.create", create);
    const sessionId = team.members[0]!.sessionId;
    await client.request("session.send", { sessionId, input: text("hang") });
    expect(await client.request("session.send", { sessionId, input: text("queued") })).toEqual({ turnId: null });

    const live = harness.sessions[0]!;
    const close = live.close.bind(live);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(live, "close").mockImplementationOnce(async () => { await gate; await close(); });
    const leaving = server.teams.removeMember(team.id, sessionId);
    const removing = sessionOpsProjects.deleteProject(server.sessions, project.id, [team.id]);
    try {
      await expect(client.request("team.create", create)).rejects.toThrow("being removed");
    } finally {
      release();
      await Promise.all([leaving, removing]);
    }
    expect(await client.request("session.list", { includeArchived: true })).toEqual([]);
    expect(existsSync(join(dataDir, "teams", team.id + ".sqlite"))).toBe(false);
  });

  it("expires only recorded archived turns, preserving unknown refs after restoring an older store", async () => {
    const { project, cwd, repos, refs, dataDir, stop } = await checkpointProject();
    const now = Date.now();
    const old = now - 31 * 86_400_000;
    const recent = now - 29 * 86_400_000;
    const head = (await git(cwd, ["rev-parse", "HEAD"])).trim();
    repos.teams.insertTeam({ id: "team", name: "Team", projectId: project.id, createdAt: old });
    for (const id of ["archived", "live", "member", "former"]) {
      repos.sessions.insertSession({ id, projectId: project.id, cwd, harness: "fake", title: id, nativeId: null, settings: { model: null, effort: null, mode: "ask", planMode: false }, usage: null,
        worktree: null, archived: id !== "live", createdAt: old, updatedAt: now });
      const team = id === "member" || id === "former";
      if (team) repos.teams.insertTeamMember({ sessionId: id, teamId: "team", displayName: id, held: false, joinedAt: old });
      repos.checkpoints.setCheckpointBefore(id, "old", head, old, false, team ? "team" : null);
      repos.checkpoints.setCheckpointEnded(id, "old", old);
      if (id === "former") {
        repos.checkpoints.markDiscarded(id, ["old"]);
        repos.teams.removeTeamMember(id);
      }
      await git(cwd, ["update-ref", `refs/terret/${id}/old/before`, head]);
    }
    repos.checkpoints.setCheckpointBefore("archived", "recent", head, recent, false, null);
    await git(cwd, ["update-ref", "refs/terret/archived/recent/before", head]);
    const date = new Date(old).toISOString();
    const oldCommit = (await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", "HEAD^{tree}", "-m", "old"],
      { env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } })).trim();
    for (const ref of ["refs/terret/deleted/old/before", "refs/terret/team/team/base/task", "refs/terret/archived/old-rewind/after"]) {
      await git(cwd, ["update-ref", ref, oldCommit]);
    }
    await git(cwd, ["update-ref", "refs/terret/deleted/recent/after", head]);
    await stop();
    await start(dataDir);
    expect(await refs()).toEqual(["refs/terret/archived/old-rewind/after", "refs/terret/archived/recent/before", "refs/terret/deleted/old/before", "refs/terret/deleted/recent/after", "refs/terret/former/old/before",
      "refs/terret/live/old/before", "refs/terret/member/old/before", "refs/terret/team/team/base/task"]);
    expect(repos.checkpoints.getCheckpoint("archived", "old")).toBeUndefined();
    for (const id of ["live", "member", "former"]) expect(repos.checkpoints.getCheckpoint(id, "old")).toBeDefined();
  });

  it("keeps expired checkpoint refs when a restored archive still has its worktree on disk", async () => {
    const { client, project, repos, refs, stop, dataDir, store } = await checkpointProject();
    const { id, cwd } = await client.request("session.create", { projectId: project.id, harness: "fake",
      draft: {}, workspace: "worktree", input: text("write snapshot") });
    await client.request("session.archive", { sessionId: id, removeWorktree: false });
    repos.checkpoints.setCheckpointEnded(id, "t1", Date.now() - 40 * 86_400_000);
    const original = await refs();
    expect(original).toHaveLength(2);
    const backup = await createBackup(dataDir);
    expect((await client.request("session.delete", { sessionId: id, removeWorktree: false })).keptFolder).toBe(cwd);
    await stop();
    store.close();
    await restoreBackup(dataDir, backup);
    await start(dataDir);
    expect(existsSync(cwd)).toBe(true);
    expect(await refs()).toEqual(original);
    const restored = Store.open(join(dataDir, "state.sqlite3"));
    try { expect(new Repos(restored).checkpoints.getCheckpoint(id, "t1")).toBeDefined(); }
    finally { restored.close(); }
  });

  it("uses the saved retention on startup and the current setting on the next sweep", async () => {
    const { client, project, dataDir, refs, repos, stop } = await checkpointProject();
    const { id } = await client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" }, input: text("write snapshot") });
    await client.request("session.archive", { sessionId: id, archived: true });
    repos.checkpoints.setCheckpointEnded(id, "t1", Date.now() - 40 * 86_400_000);
    const original = await refs();
    expect(original).toHaveLength(2);
    await client.request("settings.set", { checkpoints: { retentionDays: 60 } });
    await stop();

    const restarted = await start(dataDir);
    expect(await refs()).toEqual(original);
    expect(repos.checkpoints.getCheckpoint(id, "t1")).toBeDefined();
    const metadata = vi.fn(), replacements = vi.fn();
    restarted.client.on("session.metadata", metadata);
    restarted.client.on("session.snapshot", replacements);
    await restarted.client.request("session.subscribe", { sessionId: id });
    await restarted.client.request("settings.set", { checkpoints: { retentionDays: 7 } });
    await restarted.server.sessions.retention.sweep();
    await vi.waitFor(() => expect(metadata).toHaveBeenCalledWith(expect.objectContaining({ sessionId: id, turnChanges: {} })));
    expect(replacements).not.toHaveBeenCalled();
    expect(await refs()).toEqual([]);
    expect(repos.checkpoints.getCheckpoint(id, "t1")).toBeUndefined();
  });
});

describe("sessions over the wire", () => {
  it("rejects an incapable team harness before creating any sessions or team rows", async () => {
    const { client, harness } = await start(tempDir("mgr-data-"));
    const project = await client.request("project.add", { path: tempDir("mgr-proj-") });
    const probe = { ...await harness.probe(), team: { capable: false, reason: "Update the fake CLI" } };
    vi.spyOn(harness, "probe").mockResolvedValue(probe);
    await expect(client.request("team.create", {
      projectId: project.id, goal: "Check the version", agents: [{ harness: "fake", displayName: "Mira" }],
    })).rejects.toThrow("Update the fake CLI");
    expect(await client.request("session.list", {})).toEqual([]);
    expect(await client.request("team.list", {})).toEqual([]);
    expect(harness.sessions).toEqual([]);
  });

  it("resumes another harness with only its normal instructions and user input", async () => {
    const { server, client, harness } = await start(tempDir("mgr-data-"));
    server.settings.update({ integrations: { enabled: false } });
    const project = await client.request("project.add", { path: tempDir("mgr-proj-") });
    const { id: sessionId } = await client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" }, input: text("first") });
    await client.request("session.archive", { sessionId, archived: true });
    server.settings.update({ integrations: { enabled: true } });
    await client.request("session.archive", { sessionId, archived: false });
    const resume = vi.spyOn(harness, "resumeSession");
    await client.request("session.send", { sessionId, input: text("continue") });
    const config = resume.mock.calls[0]![1];
    expect(config.instructions).toBe(CORE_TEXT);
    expect(config).not.toHaveProperty("promptPreamble");
    expect(harness.sessions.at(-1)?.sent).toEqual([text("continue")]);
  });

  it("waits for an ordinary session's interrupt before sending and propagates an interrupt error", async () => {
    const { client, harness } = await start(tempDir("mgr-data-"));
    const project = await client.request("project.add", { path: tempDir("mgr-proj-") });
    const { id: sessionId } = await client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" }, input: text("hang") });
    const live = harness.sessions[0]!;
    let release!: () => void;
    const interrupt = vi.spyOn(live, "interrupt").mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const params = { sessionId, input: text("replacement"), mode: "interrupt-and-send" as const };
    const receipt = client.request("session.send", params);
    await vi.waitFor(() => expect(interrupt).toHaveBeenCalledOnce());
    // The CLI can finish the turn before acknowledging the interrupt.
    live.reply("t1", "stopped");
    await vi.waitFor(async () => expect((await client.request("session.subscribe", { sessionId })).view.status).toBe("idle"));
    expect(live.sent).toEqual([text("hang")]);
    release();
    await receipt;
    expect(live.sent).toEqual([text("hang"), params.input]);
    interrupt.mockRejectedValueOnce(new Error("interrupt failed"));
    await expect(client.request("session.send", params)).rejects.toThrow("interrupt failed");
    expect(live.sent).toHaveLength(2);
    await expect(client.request("team.hold", { sessionId })).rejects.toThrow(/not a team member/);
  });

  it("broadcasts Hold and Resume and includes the persisted hold in chat snapshots", async () => {
    const dataDir = tempDir("mgr-data-");
    const { server, client, harness, stop } = await start(dataDir);
    const project = await client.request("project.add", { path: tempDir("mgr-proj-") });
    const ordinary = await client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" } });
    expect(ordinary).not.toHaveProperty("presence");
    const sessionId = ordinary.id;
    const store = Store.open(join(dataDir, "state.sqlite3"));
    cleanups.push(() => store.close());
    new Repos(store).teams.insertTeam({ id: "team", projectId: project.id, name: "Team", createdAt: 1 });
    await joinMember(server.sessions, sessionId, "team");
    await client.request("session.send", { sessionId, input: text("hang") });
    const interrupt = vi.spyOn(harness.sessions.at(-1)!, "interrupt");
    const updates: SessionSummary[] = [];
    client.on("session.updated", s => updates.push(s));
    const live = harness.sessions.at(-1)!;
    live.channel.push({ type: "rateLimits.updated", windows: [{ label: "5-hour", usedPercent: 100, resetsAt: null }] });
    await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ status: "working", presence: "blocked" }));
    live.channel.push({ type: "rateLimits.updated", windows: [] });
    await vi.waitFor(() => expect(updates.at(-1)?.presence).toBe("working"));
    await client.request("team.hold", { sessionId });
    expect(updates.at(-1)?.team).toEqual({ held: true });
    expect(updates.at(-1)?.presence).toBe("held");
    expect(interrupt).not.toHaveBeenCalled();
    await stop();
    const second = await start(dataDir);
    expect((await second.client.request("session.subscribe", { sessionId })).summary.team).toEqual({ held: true });
    await second.client.request("team.resume", { sessionId });
    expect((await second.client.request("session.list"))[0]?.team).toEqual({ held: false });
    expect((await second.client.request("session.subscribe", { sessionId })).summary.presence).toBe("idle");
  });

  it("routes a client's interrupt-and-send through the member queue and streams its stored origin", async () => {
    const dataDir = tempDir("mgr-data-");
    const { server, client, harness } = await start(dataDir);
    const project = await client.request("project.add", { path: tempDir("mgr-proj-") });
    const store = Store.open(join(dataDir, "state.sqlite3"));
    cleanups.push(() => store.close());
    const repos = new Repos(store);
    repos.teams.insertTeam({ id: "team", projectId: project.id, name: "Team", createdAt: 1 });
    const { id } = await sessionOpsCreation.create(server.sessions, project.id, "fake", { mode: "ask", effort: null, model: null, planMode: false },
      { workspace: "local", member: { teamId: "team", displayName: "Mira" } });
    const fake = harness.sessions[0]!;
    const live: HarnessSession = fake;
    const send = vi.spyOn(live, "send").mockImplementation(async (input, options) => {
      const message = options!.clientMessageId!;
      fake.channel.push({ type: "turn.started", turnId: "new", kind: "private", dispatchId: message });
      fake.channel.push({ type: "item.completed", item: { id: message, turnId: "new", kind: "user_message", status: "completed", startedAt: 1, completedAt: 1, input } });
      return { turnId: "new" };
    });
    const interrupt = vi.spyOn(fake, "interrupt");
    await client.request("session.subscribe", { sessionId: id });
    fake.channel.push({ type: "turn.started", turnId: "ongoing", kind: "other" });
    const events: SessionEvent[] = [];
    client.on("session.event", e => events.push(e.event));
    expect(await client.request("session.send", { sessionId: id, input: text("replacement"), mode: "interrupt-and-send" })).toEqual({ turnId: null });
    expect(interrupt).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    fake.channel.push({ type: "turn.completed", turnId: "ongoing", outcome: "interrupted", error: null, durationMs: null });
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({
      type: "item.completed", item: expect.objectContaining({ origin: "you", input: text("replacement") }),
    })));
    expect(send).toHaveBeenCalledOnce();
    expect(repos.items.listItems(id)).toMatchObject([{ origin: "you" }]);
  });

  it("creates a project and a session, streams events, and folds them into the view", async () => {
    const { client, harness } = await start(tempDir("mgr-data-"));
    const folder = tempDir("mgr-proj-");
    const project = await client.request("project.add", { path: folder });
    expect(project.name).toMatch(/^mgr-proj-/);
    expect(await client.request("project.add", { path: folder })).toEqual(project); // idempotent
    await expect(client.request("project.add", { path: join(folder, "missing") })).rejects.toMatchObject({ message: /Not a folder/ });

    const updates: SessionSummary[] = [];
    client.on("session.updated", (s) => updates.push(s));
    const summary = await client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" }, input: text("hello there") });
    expect(summary.title).toBe("hello there");

    const snap = await client.request("session.subscribe", { sessionId: summary.id });
    let view = snap.view;
    const events: SessionEventEnvelope[] = [];
    client.on("session.event", (e) => {
      events.push(e);
      if (e.seq > snap.seq) view = applySessionEvent(view, e.event);
    });
    await vi.waitFor(() => expect(view.items.find((i) => i.kind === "assistant_message")).toMatchObject({ text: "echo: hello there" }));

    await client.request("session.send", { sessionId: summary.id, input: text("again") });
    await vi.waitFor(() => expect(view.items.filter((i) => i.kind === "assistant_message")).toHaveLength(2));
    expect(view.status).toBe("idle");
    expect(harness.sessions[0]!.sent).toHaveLength(2);
    expect(events.map((e) => e.seq)).toEqual([...events.map((e) => e.seq)].sort((a, b) => a - b));
    expect(updates.at(-1)).toMatchObject({ id: summary.id, nativeId: "native-1", status: "idle" });
  });

  it("routes approvals both ways and counts pending requests in the summary", async () => {
    const { client, harness } = await start(tempDir("mgr-data-"));
    const project = await client.request("project.add", { path: tempDir("mgr-proj-") });
    const summary = await client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" } });
    const updates: SessionSummary[] = [];
    client.on("session.updated", (s) => updates.push(s));
    await client.request("session.send", { sessionId: summary.id, input: text("ask") });
    await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ status: "awaiting-input", pendingRequests: 1 }));

    const snap = await client.request("session.subscribe", { sessionId: summary.id });
    expect(snap.view.requests).toMatchObject([{ id: "r1", kind: "command" }]);
    await client.request("session.respond", { sessionId: summary.id, requestId: "r1", response: { kind: "decision", decision: "deny" } });
    expect(harness.sessions[0]!.responses).toEqual([{ id: "r1", response: { kind: "decision", decision: "deny" } }]);
    await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ status: "idle", pendingRequests: 0 }));
  });

  it("persists sessions and transcripts, and resumes the native conversation after a restart", async () => {
    const dataDir = tempDir("mgr-data-");
    const first = await start(dataDir);
    const project = await first.client.request("project.add", { path: tempDir("mgr-proj-") });
    const summary = await first.client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "auto", model: "fake-2" }, input: text("remember me") });
    await vi.waitFor(async () => {
      const s = await first.client.request("session.subscribe", { sessionId: summary.id });
      expect(s.view.items.some((i) => i.kind === "assistant_message" && i.status === "completed")).toBe(true);
    });
    await first.stop();
    expect(first.harness.sessions[0]!.closed).toBe(true);

    const harness = new FakeHarness();
    const second = await start(dataDir, harness);
    const list = await second.client.request("session.list");
    expect(list).toMatchObject([{ id: summary.id, title: "remember me", nativeId: "native-1", status: "idle", settings: { mode: "auto", model: "fake-2" } }]);
    const snap = await second.client.request("session.subscribe", { sessionId: summary.id });
    expect(snap.view.items.map((i) => i.kind)).toEqual(["user_message", "assistant_message"]);

    await second.client.request("session.send", { sessionId: summary.id, input: text("still there?") });
    expect(harness.resumed).toEqual([{ harness: "fake", nativeId: "native-1", cwd: project.path }]);
  });

  it("keeps one compaction row and its reported counts across a restart", async () => {
    const dataDir = tempDir("mgr-data-");
    const first = await start(dataDir);
    const project = await first.client.request("project.add", { path: tempDir("mgr-proj-") });
    const { id: sessionId } = await first.client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" } });
    const live = first.harness.sessions[0]!;
    const item = { id: "compact", kind: "compaction" as const, turnId: null, startedAt: 1, completedAt: null };
    live.channel.push({ type: "item.started", item: { ...item, status: "in_progress" } });
    const finished = { ...item, status: "completed" as const, completedAt: 2, tokensBefore: 182_000, tokensAfter: 24_000, contextWindow: 200_000 };
    live.channel.push({ type: "item.completed", item: finished });
    await vi.waitFor(async () => expect((await first.client.request("session.subscribe", { sessionId })).view.items).toEqual([finished]));
    await first.stop();
    const second = await start(dataDir);
    expect((await second.client.request("session.subscribe", { sessionId })).view.items).toEqual([finished]);
  });

  it("resumes a fork with its own cwd and normal session config", async () => {
    const { client, harness } = await start(tempDir("mgr-data-"));
    const project = await client.request("project.add", { path: tempDir("mgr-proj-") });
    const parent = await client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "auto", model: "fake-2", effort: "high" } });
    const resume = vi.spyOn(harness, "resumeSession");
    const child = await client.request("session.fork", { sessionId: parent.id });
    const cwd = join(project.path, "fork");
    expect(resume).toHaveBeenCalledExactlyOnceWith(
      { harness: "fake", nativeId: "native-1-fork", cwd },
      expect.objectContaining({ cwd, role: "solo", mode: "auto", model: "fake-2", effort: "high", planMode: false,
        instructions: CORE_TEXT, mayStartFresh: true, toolServers: [{ kind: "sdk", name: "terret", instance: {} }], onRestart: expect.any(Function) }),
    );
    expect(child).toMatchObject({ cwd, nativeId: "native-1-fork", worktree: null, title: `Fork of ${parent.title}` });
    expect(child.id).not.toBe(parent.id);
  });

  it("editing the first prompt starts an empty session in the same worktree with the same settings", async () => {
    const { project, client, harness } = await checkpointProject();
    const input: UserInput = [{ type: "text", text: "look here" }, { type: "image", path: "image.png" }];
    const parent = await client.request("session.create", { projectId: project.id, harness: "fake", workspace: "worktree",
      draft: { mode: "auto", model: "chosen", effort: "high", planMode: true }, input });
    await client.request("session.setAutoResume", { sessionId: parent.id, autoResume: false });
    const fork = vi.spyOn(harness.sessions[0]!, "fork");
    const child = await client.request("session.fork", { sessionId: parent.id, point: { position: "before", turnId: "t1" } });
    expect(fork).not.toHaveBeenCalled();
    expect(child).toMatchObject({ projectId: project.id, cwd: parent.cwd, worktree: null, settings: parent.settings, autoResume: false, title: "New session" });
    expect(child.nativeId).not.toBe(parent.nativeId);
    expect(harness.sessions.at(-1)!.sent).toEqual([]);
    expect((await client.request("session.subscribe", { sessionId: child.id })).view.items).toEqual([]);
    expect((await client.request("session.subscribe", { sessionId: parent.id })).view.items[0]).toMatchObject({ input });
    await client.request("session.send", { sessionId: child.id, input: text("revised prompt") });
    expect(await client.request("session.list")).toContainEqual(expect.objectContaining({ id: child.id, title: "revised prompt" }));
  });

  it("rewinds by dropping the turn and everything after it, and sends a fresh snapshot", async () => {
    const { client } = await start(tempDir("mgr-data-"));
    const project = await client.request("project.add", { path: tempDir("mgr-proj-") });
    const summary = await client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" }, input: text("one") });
    await client.request("session.send", { sessionId: summary.id, input: text("two") });
    await client.request("session.send", { sessionId: summary.id, input: text("three") });
    await client.request("session.subscribe", { sessionId: summary.id });
    const snapshot = new Promise<{ view: { items: { turnId: string | null }[] } }>((r) => client.on("session.snapshot", r));
    await client.request("session.rewind", { sessionId: summary.id, turnId: "t2", choices: { conversation: true, files: false } });
    const turns = [...new Set((await snapshot).view.items.map((i) => i.turnId))];
    expect(turns).toEqual(["t1"]);
  });

  it("keeps the server alive while a session is busy under stop-when-idle", async () => {
    const { server, client } = await start(tempDir("mgr-data-"));
    const project = await client.request("project.add", { path: tempDir("mgr-proj-") });
    const summary = await client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" } });
    await client.request("session.send", { sessionId: summary.id, input: text("ask") });
    await vi.waitFor(() => expect(server.sessions.lifecycle.isIdle()).toBe(false));
    await client.request("session.respond", { sessionId: summary.id, requestId: "r1", response: { kind: "decision", decision: "allow" } });
    await vi.waitFor(() => expect(server.sessions.lifecycle.isIdle()).toBe(true));
  });

  it("checkpoints each turn in a git project and serves its diff", async () => {
    const { client } = await start(tempDir("mgr-data-"));
    const folder = tempDir("mgr-proj-");
    await git(folder, ["init", "-q", "-b", "main"]);
    writeFileSync(join(folder, "readme.md"), "hi\n");
    await git(folder, ["add", "-A"]);
    await git(folder, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
    const project = await client.request("project.add", { path: folder });
    expect(await client.request("project.git", { projectId: project.id })).toEqual({ isRepo: true, branch: "main", hasCommits: true });

    const summary = await client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" }, input: text("write first") });
    await client.request("session.send", { sessionId: summary.id, input: text("write second") });
    await vi.waitFor(async () => {
      const snap = await client.request("session.subscribe", { sessionId: summary.id });
      expect(snap.view.turnChanges["t2"]).toEqual([{ path: join(folder, "out.txt"), kind: "update", movePath: null, added: 1, removed: 1 }]);
    }, { timeout: 5000 });
    const snap = await client.request("session.subscribe", { sessionId: summary.id });
    expect(snap.view.turnChanges["t1"]).toMatchObject([{ kind: "add", added: 1, removed: 0 }]);

    const diff = await client.request("diff.turn", { sessionId: summary.id, turnId: "t2" });
    expect(diff.files[0]!.diff).toContain("-first\n+second");
    const uncommitted = await client.request("diff.workingTree", { sessionId: summary.id, target: { kind: "uncommitted" } });
    expect(uncommitted.files.map((f) => f.kind)).toEqual(["add"]);
    // The user's index is untouched.
    expect((await git(folder, ["diff", "--cached", "--name-only"])).trim()).toBe("");
  });

  it("compares the session worktree with its base and its own index", async () => {
    const { client, project } = await checkpointProject();
    const session = await client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" }, workspace: "worktree" });
    const sessionId = session.id;
    const path = join(session.cwd, "test.txt");
    writeFileSync(path, "staged\n");
    await git(session.cwd, ["add", "test.txt"]);
    writeFileSync(path, "later\n");
    const bases = await client.request("diff.bases", { sessionId });
    expect(bases?.defaultRef).toBe("refs/heads/main");
    const fromBase = await client.request("diff.workingTree", { sessionId, target: { kind: "base", ref: bases!.defaultRef! } });
    expect(fromBase.files).toMatchObject([{ path, kind: "add", diff: expect.stringContaining("+later") }]);
    const fromIndex = await client.request("diff.workingTree", { sessionId, target: { kind: "index" } });
    expect(fromIndex.files).toMatchObject([{ path, kind: "update", diff: expect.stringContaining("-staged\n+later") }]);
  });

  it("runs a session in its own worktree and removes the folder on archive", async () => {
    const dataDir = tempDir("mgr-data-");
    const { client, harness } = await start(dataDir);
    const folder = tempDir("mgr-proj-");
    await git(folder, ["init", "-q", "-b", "main"]);
    writeFileSync(join(folder, "readme.md"), "hi\n");
    await git(folder, ["add", "-A"]);
    await git(folder, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
    const project = await client.request("project.add", { path: folder });
    const summary = await client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" }, workspace: "worktree" });
    expect(summary.worktree?.branch).toBe(`terret/${summary.id.slice(0, 8)}`);
    expect(await git(summary.cwd, ["rev-parse", "HEAD"])).toBe(await git(folder, ["rev-parse", "HEAD"]));
    expect(summary.cwd).toBe(summary.worktree!.path);
    expect(summary.cwd.startsWith(join(dataDir, "worktrees"))).toBe(true);
    expect(harness.sessions[0]!.cwd).toBe(summary.cwd);
    expect(existsSync(join(summary.cwd, "readme.md"))).toBe(true);

    // A terminal working in the folder would make Windows refuse the delete; archive closes it first.
    await client.request("terminal.open", { key: `session:${summary.id}`, cwd: summary.cwd, cols: 80, rows: 24 });
    await client.request("session.archive", { sessionId: summary.id, archived: true, removeWorktree: true });
    expect(existsSync(summary.cwd)).toBe(false);
    // The branch (and any work on it) survives.
    expect((await git(folder, ["branch", "--list", summary.worktree!.branch])).trim()).not.toBe("");
  });

  it("keeps a clean replacement worktree that belongs to another repository", async () => {
    const { client } = await start(tempDir("mgr-replaced-worktree-"));
    const repos = [tempDir("mgr-original-"), tempDir("mgr-foreign-")];
    for (const repo of repos) {
      await git(repo, ["init", "-q", "-b", "main"]);
      await git(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "init"]);
    }
    const [original, foreign] = repos as [string, string];
    const project = await client.request("project.add", { path: original });
    const summary = await client.request("session.create", { projectId: project.id, harness: "fake", draft: {}, workspace: "worktree" });
    const { path, branch } = summary.worktree!;
    await git(original, ["worktree", "remove", path]);
    await addWorktree(foreign, path, branch);
    await expect(client.request("session.archive", { sessionId: summary.id, archived: true, removeWorktree: true }))
      .resolves.toMatchObject({ keptFolder: path, warning: expect.stringContaining("registered Terret worktree") });
    expect((await repoInfo(path))?.commonDir).toBe((await repoInfo(foreign))?.commonDir);
  });

  it("refuses a worktree outside git", async () => {
    const { client } = await start(tempDir("mgr-data-"));
    const project = await client.request("project.add", { path: tempDir("mgr-proj-") });
    await expect(client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" }, workspace: "worktree" })).rejects.toMatchObject({ message: /git repository/ });
  });

  it("lists the current branch first and starts a named worktree at the selected local or remote commit", async () => {
    const { client, project, cwd, harness } = await checkpointProject();
    const first = (await git(cwd, ["rev-parse", "HEAD"])).trim();
    await git(cwd, ["branch", "origin/topic"]);
    await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "second"]);
    const second = (await git(cwd, ["rev-parse", "HEAD"])).trim();
    await git(cwd, ["update-ref", "refs/remotes/origin/topic", second]);
    await git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/topic"]);
    await git(cwd, ["branch", "aaa"]);
    await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "third"]);
    const branches = await client.request("project.branches", { projectId: project.id });
    expect(branches).toEqual([
      { ref: "refs/heads/main", current: true }, { ref: "refs/heads/aaa", current: false },
      { ref: "refs/heads/origin/topic", current: false }, { ref: "refs/remotes/origin/topic", current: false },
    ]);
    for (const [baseBranch, branchName, head] of [
      ["refs/heads/origin/topic", "feature/local", first], ["refs/remotes/origin/topic", "feature/remote", second],
    ] as const) {
      const session = await client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" },
        workspace: "worktree", worktree: { baseBranch, branchName } });
      expect(session.worktree?.branch).toBe(branchName);
      expect((await git(session.cwd, ["branch", "--show-current"])).trim()).toBe(branchName);
      expect((await git(session.cwd, ["rev-parse", "HEAD"])).trim()).toBe(head);
      expect(harness.sessions.at(-1)?.cwd).toBe(session.cwd);
    }
  });

  it("keeps the previewed default name and starts at detached HEAD with no base selected", async () => {
    const { client, project, cwd } = await checkpointProject();
    await git(cwd, ["switch", "--detach"]);
    await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "detached"]);
    const summary = await client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" },
      workspace: "worktree" });
    expect(summary.worktree?.branch).toBe(`terret/${summary.id.slice(0, 8)}`);
    expect(await git(summary.cwd, ["rev-parse", "HEAD"])).toBe(await git(cwd, ["rev-parse", "HEAD"]));
  });

  it("explains invalid names, existing branches and missing bases before creating anything", async () => {
    const { client, project, cwd, refs, dataDir, harness } = await checkpointProject();
    const original = await git(cwd, ["worktree", "list", "--porcelain"]);
    for (const [worktree, reason] of [
      [{ branchName: "" }, /enter a name/i], [{ branchName: "bad..branch" }, /not a valid Git branch name/i],
      [{ branchName: "main" }, /main.*already exists/i], [{ branchName: "main/task" }, /conflicts.*main/i],
      [{ branchName: "feature", baseBranch: "refs/heads/gone" }, /base branch no longer exists/i],
    ] as const) {
      await expect(client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" },
        workspace: "worktree", worktree })).rejects.toThrow(reason);
    }
    expect(await refs("refs/heads")).toEqual(["refs/heads/main"]);
    expect(await git(cwd, ["worktree", "list", "--porcelain"])).toBe(original);
    expect(existsSync(join(dataDir, "worktrees"))).toBe(false);
    expect(await client.request("session.list")).toEqual([]);
    expect(harness.sessions).toHaveLength(0);
  });

  it("keeps explicit menu changes when a saved conversation's native mutations fail", async () => {
    const dataDir = tempDir("mgr-data-");
    const warn = vi.fn();
    const { client, harness, stop } = await start(dataDir, new FakeHarness(), { warn, info() {}, error() {} });
    const project = await client.request("project.add", { path: tempDir("mgr-proj-") });
    const session = await client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" }, input: text("First prompt") });
    const sessionId = session.id;
    expect(session).toMatchObject({ title: "First prompt", titleChosen: false });
    await vi.waitFor(async () => expect((await client.request("session.subscribe", { sessionId })).view.items)
      .toContainEqual(expect.objectContaining({ kind: "assistant_message", text: "echo: First prompt" })));
    expect(harness.history.rename).not.toHaveBeenCalled();
    const locked = new Error("File is locked");
    harness.history.rename.mockRejectedValue(locked);
    harness.history.archive.mockRejectedValue(locked);
    await expect(client.request("session.rename", { sessionId, title: "Chosen" })).rejects.toThrow("File is locked");
    const handle = { harness: "fake", nativeId: harness.sessions[0]!.nativeId, cwd: project.path };
    expect(harness.history.rename.mock.calls).toEqual([[handle, "Chosen"]]);
    for (const archived of [true, false]) {
      await client.request("session.archive", { sessionId, archived });
      expect((await client.request("session.subscribe", { sessionId })).summary).toMatchObject({ title: "Chosen", titleChosen: true, archived });
    }
    expect(harness.history.archive.mock.calls).toEqual([[handle, true], [handle, false]]);
    for (const action of ["rename", "archive", "restore"]) {
      expect(warn).toHaveBeenCalledWith(`native session ${action} failed`, expect.objectContaining({ sessionId, err: String(locked) }));
    }
    await stop();
    const restarted = await start(dataDir);
    expect(await restarted.client.request("session.list")).toMatchObject([{ id: sessionId, title: "Chosen", titleChosen: true, archived: false }]);
  });

  it("takes the CLI's own title until the user names the conversation", async () => {
    const { client, harness } = await start(tempDir("mgr-data-"));
    const project = await client.request("project.add", { path: tempDir("mgr-proj-") });
    const { id: sessionId } = await client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" }, input: text("First prompt") });
    const live = harness.sessions[0]!;
    const summary = async () => (await client.request("session.subscribe", { sessionId })).summary;
    live.channel.push({ type: "title.updated", title: "Look up the article of the day" });
    await vi.waitFor(async () => expect(await summary()).toMatchObject({ title: "Look up the article of the day", titleChosen: false }));
    await client.request("session.rename", { sessionId, title: "Chosen" });
    live.channel.push({ type: "title.updated", title: "Another generated title" });
    live.channel.push({ type: "session.status", status: "idle" });
    await vi.waitFor(async () => expect((await client.request("session.subscribe", { sessionId })).view.status).toBe("idle"));
    expect(await summary()).toMatchObject({ title: "Chosen", titleChosen: true });
    expect(harness.history.rename.mock.calls).toEqual([[expect.anything(), "Chosen"]]);
  });

  it("mirrors only the selected member's session menu actions, in local rename order", async () => {
    const { client, harness } = await start(tempDir("mgr-data-"));
    const project = await client.request("project.add", { path: tempDir("mgr-proj-") });
    const team = await client.request("team.create", { projectId: project.id, goal: "Review", agents: [
      { harness: "fake", displayName: "Mira" }, { harness: "fake", displayName: "Theo" },
    ] });
    const sessionId = team.members[0]!.sessionId;
    await client.request("session.send", { sessionId, input: text("Ready") });
    const snapshot = () => client.request("session.subscribe", { sessionId });
    await vi.waitFor(async () => expect((await snapshot()).view.items)
      .toContainEqual(expect.objectContaining({ kind: "assistant_message", status: "completed" })));
    const { summary } = await snapshot();
    expect(summary).toMatchObject({ title: team.members[0]!.displayName, titleChosen: false });
    expect(harness.history.rename).not.toHaveBeenCalled();
    const handle = { harness: "fake", nativeId: summary.nativeId, cwd: summary.cwd };
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    harness.history.rename.mockReturnValueOnce(gate);
    const first = client.request("session.rename", { sessionId, title: "First" });
    await vi.waitFor(() => expect(harness.history.rename).toHaveBeenCalledWith(handle, "First"));
    const second = client.request("session.rename", { sessionId, title: "Second" });
    try {
      await vi.waitFor(async () => expect((await snapshot()).summary.title).toBe("Second"));
      expect(harness.history.rename).toHaveBeenCalledTimes(1);
    } finally { release(); }
    await Promise.all([first, second]);
    expect(harness.history.rename.mock.calls).toEqual([[handle, "First"], [handle, "Second"]]);
    for (const archived of [true, false]) await client.request("session.archive", { sessionId, archived });
    expect(harness.history.archive.mock.calls).toEqual([[handle, true], [handle, false]]);
    expect((await client.request("team.get", { teamId: team.id })).members.map(m => m.displayName))
      .toEqual(team.members.map(m => m.displayName));
  });

  it("skips native mutations silently until a reply is stored, preserving a chosen default title", async () => {
    const warn = vi.fn();
    const { client, harness } = await start(tempDir("mgr-data-"), new FakeHarness(), { warn, info() {}, error() {} });
    const session = await client.request("session.create", { harness: "fake", draft: { mode: "ask" } });
    const sessionId = session.id;
    expect(session).toMatchObject({ title: "New session", titleChosen: false });
    await client.request("session.rename", { sessionId, title: "New session" });
    await client.request("session.send", { sessionId, input: text("hang") });
    const snapshot = await client.request("session.subscribe", { sessionId });
    expect(snapshot.summary).toMatchObject({ title: "New session", titleChosen: true, nativeId: harness.sessions[0]!.nativeId });
    expect(snapshot.view.items).toContainEqual(expect.objectContaining({ kind: "user_message" }));
    await client.request("session.archive", { sessionId, archived: true });
    await client.request("session.archive", { sessionId, archived: false });
    expect(harness.history.rename).not.toHaveBeenCalled();
    expect(harness.history.archive).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("imports the full native name as chosen and leaves automatic display titles unchosen", async () => {
    const { client, harness } = await start(tempDir("mgr-data-"));
    const project = await client.request("project.add", { path: tempDir("mgr-proj-") });
    const name = "A deliberately long native name that must be mirrored back in full after import";
    for (const customTitle of [null, name]) {
      const title = customTitle ? name.slice(0, 60) : "Automatic summary";
      const nativeId = customTitle ? "named" : "automatic";
      harness.native.push(NativeSessionRef.parse({ nativeId, title, customTitle, cwd: project.path, createdAt: 1, updatedAt: 2 }));
      const summary = await client.request("nativeSessions.open", { cwd: project.path, harness: "fake", nativeId });
      expect(summary).toMatchObject({ title: customTitle ?? title, titleChosen: !!customTitle });
    }
    expect(harness.history.rename).not.toHaveBeenCalled();
  });

  it("lists the CLIs' own sessions and imports one with its history, once", async () => {
    const harness = new FakeHarness();
    const { client } = await start(tempDir("mgr-data-"), harness);
    const folder = tempDir("mgr-proj-");
    const project = await client.request("project.add", { path: folder });
    harness.native.push(NativeSessionRef.parse({ nativeId: "cli-1", title: "Started in the terminal", cwd: project.path, createdAt: 1000, updatedAt: 2000 }));

    const { rows: list } = await client.request("nativeSessions.browse", { projectId: project.id });
    expect(list).toEqual([expect.objectContaining({ harness: "fake", nativeId: "cli-1", title: "Started in the terminal" })]);

    const summary = await client.request("nativeSessions.open", { cwd: project.path, harness: "fake", nativeId: "cli-1" });
    expect(summary).toMatchObject({ nativeId: "cli-1", title: "Started in the terminal", status: "idle" });
    const snap = await client.request("session.subscribe", { sessionId: summary.id });
    expect(snap.view.items.map((i) => i.kind)).toEqual(["user_message", "assistant_message"]);

    // Importing again returns the same session; the list now links it.
    expect((await client.request("nativeSessions.open", { cwd: project.path, harness: "fake", nativeId: "cli-1" })).id).toBe(summary.id);
    expect((await client.request("nativeSessions.browse", { projectId: project.id })).rows[0]!.action).toBe("Open");

    // Continuing it resumes the native conversation.
    await client.request("session.send", { sessionId: summary.id, input: text("continue") });
    expect(harness.resumed).toEqual([{ harness: "fake", nativeId: "cli-1", cwd: project.path }]);
  });

  it.each([false, true])("finishes catch-up before concurrent resumes with sync enabled = %s", async sync => {
    const { client, server, harness } = await start(tempDir("mgr-catchup-"));
    const project = await client.request("project.add", { path: process.cwd() });
    const ref = NativeSessionRef.parse({ nativeId: "cli", title: "CLI", cwd: project.path, createdAt: 1, updatedAt: 1 });
    harness.native.push(ref);
    const { items: [prompt, reply] } = await harness.history.read({ nativeId: ref.nativeId, cwd: project.path });
    const read = vi.spyOn(harness.history, "read").mockResolvedValue({ items: [prompt!] });
    const { id } = await client.request("nativeSessions.open", { harness: harness.id, cwd: project.path, nativeId: ref.nativeId });
    await client.request("settings.set", { integrations: { syncConversations: sync } });
    await server.sessions.history.run();
    await client.request("session.subscribe", { sessionId: id });
    const snapshot = vi.fn();
    client.on("session.snapshot", snapshot);
    const resume = vi.spyOn(harness, "resumeSession");
    read.mockClear();
    let release!: () => void;
    const ready = new Promise<void>(r => { release = r; });
    read.mockImplementation(async () => { await ready; return { items: [prompt!, reply!] }; });
    const opening = Promise.all([sessionOpsConfig.mcpStatus(server.sessions, id), sessionOpsConfig.mcpStatus(server.sessions, id)]);
    try {
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      expect(resume).not.toHaveBeenCalled();
    } finally { release(); }
    await opening;
    expect(resume).toHaveBeenCalledOnce();
    expect(resume.mock.calls[0]![1].mayStartFresh).toBeFalsy();
    await vi.waitFor(() => expect(snapshot).toHaveBeenCalledWith(expect.objectContaining({ view: expect.objectContaining({ items: [prompt, reply] }) })));
  });

  it("imports a later catalog page once and keeps the linked working folder and transcript order across restart", async () => {
    const dataDir = tempDir("mgr-data-");
    const { harness, client, stop } = await start(dataDir);
    const project = await client.request("project.add", { path: tempDir("mgr-proj-") });
    const linked = tempDir("mgr-linked-");
    harness.linkedFolders.set(linked, project.path);
    await client.request("project.add", { path: linked, pin: false });
    const refs = Array.from({ length: 5 }, (_, i) => NativeSessionRef.parse({
      nativeId: `native-${i}`, title: `Conversation ${i}`, cwd: i === 4 ? linked : project.path, createdAt: 1, updatedAt: 100 - i,
    }));
    harness.native.push(...refs);
    expect((await client.request("nativeSessions.browse", { projectId: project.id })).rows.map(s => s.nativeId)).toEqual(refs.map(s => s.nativeId));
    const params = { cwd: project.path, harness: "fake", nativeId: "native-4" };
    const items: Item[] = Array.from({ length: 321 }, (_, i) => ({
      id: `a-${i}`, turnId: `t-${i}`, kind: "assistant_message", status: "completed", startedAt: null, completedAt: null, text: `Reply ${i}`,
    }));
    const read = vi.spyOn(harness.history, "read").mockRejectedValueOnce(new Error("History unavailable"));
    await expect(client.request("nativeSessions.open", params)).rejects.toThrow("History unavailable");
    expect(await client.request("session.list")).toEqual([]);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    read.mockImplementation(async () => { await gate; return { items }; });
    const imports = Promise.all([client.request("nativeSessions.open", params), client.request("nativeSessions.open", params)]);
    try { await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3)); } finally { release(); }
    const [first, second] = await imports;
    expect(first).toMatchObject({ cwd: linked, nativeId: "native-4", worktree: null });
    expect(second.id).toBe(first.id);
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ nativeId: "native-4", cwd: linked }));
    await stop();
    const restarted = await start(dataDir);
    expect(await restarted.client.request("session.list")).toHaveLength(1);
    const snapshot = await restarted.client.request("session.subscribe", { sessionId: first.id });
    const restored = [...snapshot.view.items];
    expect(restored.length).toBeLessThan(items.length);
    for (let before = snapshot.start; before > 0;) {
      const page = await readHistoryPage(restarted.client, { sessionId: first.id, snapshotSeq: snapshot.seq, target: { kind: "older", before } });
      expect(page.start).toBeLessThan(before);
      restored.unshift(...page.items);
      before = page.start;
    }
    expect(restored).toEqual(items);
    await restarted.client.request("session.send", { sessionId: first.id, input: text("continue") });
    expect(restarted.harness.resumed).toEqual([{ harness: "fake", nativeId: "native-4", cwd: linked }]);
  });

  it("restores an archived session to the active list and deletes another from the archive", async () => {
    const { client } = await start(tempDir("mgr-data-"));
    const project = await client.request("project.add", { path: tempDir("mgr-proj-") });
    const create = () => client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" } });
    const restore = await create(), remove = await create();
    for (const s of [restore, remove]) await client.request("session.archive", { sessionId: s.id, archived: true });
    expect(await client.request("session.list")).toEqual([]);
    const all = () => client.request("session.list", { includeArchived: true });
    expect((await all()).map(s => s.id).sort()).toEqual([restore.id, remove.id].sort());
    await client.request("session.archive", { sessionId: restore.id, archived: false });
    expect((await client.request("session.list")).map(s => s.id)).toEqual([restore.id]);
    await client.request("session.delete", { sessionId: remove.id });
    expect(await all()).toMatchObject([{ id: restore.id, archived: false }]);
  });

  it("marks output that was streaming when the server stopped as interrupted", async () => {
    const dataDir = tempDir("mgr-data-");
    const first = await start(dataDir);
    const project = await first.client.request("project.add", { path: tempDir("mgr-proj-") });
    const summary = await first.client.request("session.create", { projectId: project.id, harness: "fake", draft: { mode: "ask" }, input: text("hang") });
    await vi.waitFor(async () => {
      const s = await first.client.request("session.subscribe", { sessionId: summary.id });
      expect(s.view.items.some((i) => i.status === "in_progress")).toBe(true);
    });
    await first.stop();

    const second = await start(dataDir);
    const snap = await second.client.request("session.subscribe", { sessionId: summary.id });
    expect(snap.view.items.find((i) => i.kind === "assistant_message")).toMatchObject({ status: "interrupted" });
    expect(snap.summary.status).toBe("idle");
  });
});


it("reserves a workspace edit before trust validation and holds the reservation through approval", async () => {
  const harness = new FakeHarness("codex");
  const { client, server } = await start(tempDir("mgr-workspace-reservation-"), harness);
  const cwd = tempDir("mgr-workspace-original-"), next = tempDir("mgr-workspace-new-");
  const project = await client.request("project.add", { path: cwd });
  const { id: sessionId } = await client.request("session.create", { projectId: project.id, harness: "codex", draft: {} });
  const { version } = await client.request("session.workspace", { sessionId });
  const entered = gate(), trusted = gate();
  const trust = vi.spyOn(sessionOpsProjects, "requireAddedFolder").mockImplementationOnce(async () => {
    entered.resolve();
    await trusted.promise;
  });
  const edit = () => client.request("session.workspace", { sessionId, folders: { cwd: next, extraRoots: [], version } });
  const applying = edit();
  try {
    await entered.promise;
    await expect(edit()).rejects.toThrow("session is closing");
    await expect(client.request("session.send", { sessionId, input: text("hang") })).rejects.toThrow("folders are changing");
    await expect(client.request("session.archive", { sessionId, archived: true })).rejects.toThrow("session is closing");
    expect(harness.sessions[0]!.closed).toBe(false);
    expect(server.sessions.lifecycle.isIdle()).toBe(false);
  } finally { trusted.resolve(); trust.mockRestore(); }
  expect(await applying).toMatchObject({ cwd: next });
  await expect(edit()).rejects.toThrow("folders changed");
  expect(harness.sessions).toHaveLength(2);
});

it("removes an uncommitted private folder and worktree branch after a creation transaction fails", async () => {
  const { server, project, cwd, dataDir } = await checkpointProject();
  const sessions = server.sessions;
  const recordSetup = () => { throw new Error("Could not save setup"); };
  await expect(sessionOpsCreation.create(sessions, null, "fake", {}, { recordSetup })).rejects.toThrow("Could not save setup");
  expect(readdirSync(join(dataDir, "chats"))).toEqual([]);
  await expect(sessionOpsCreation.create(sessions, project.id, "fake", {}, {
    workspace: "worktree", worktree: { branchName: "terret/abandoned" }, recordSetup,
  })).rejects.toThrow("Could not save setup");
  expect(await git(cwd, ["branch", "--list", "terret/abandoned"])).toBe("");
  expect(await git(cwd, ["worktree", "list", "--porcelain"])).toMatch(/^worktree [^\n]+\nHEAD [^\n]+\nbranch refs\/heads\/main\s*$/);
  expect(sessions.listSessions(true)).toEqual([]);
});

it("creates and owns a worktree for a project registered at a repository subfolder", async () => {
  const { client, cwd, harness } = await checkpointProject();
  mkdirSync(join(cwd, "service"));
  writeFileSync(join(cwd, "service", "file.txt"), "tracked");
  await git(cwd, ["add", "."]);
  await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "service"]);
  const project = await client.request("project.add", { path: join(cwd, "service") });
  const session = await client.request("session.create", { projectId: project.id, harness: "fake", draft: {}, workspace: "worktree" });
  expect(session.cwd).toBe(join(session.worktree!.path, "service"));
  expect(harness.sessions[0]?.cwd).toBe(session.cwd);
});

it.each(["restore", "rewind"])("waits for another session's exclusive checkout operation before %s", async action => {
  const { client, server, cwd, project } = await checkpointProject();
  const file = join(cwd, "out.txt");
  writeFileSync(file, "before\n");
  const { id: sessionId } = await client.request("session.create", { projectId: project.id, harness: "fake", draft: {}, input: text("write after") });
  const checkpointer = server.sessions.checkpoints;
  await checkpointer.settled(sessionId);
  const entered = gate(), release = gate();
  const exclusive = checkpointer.inRepo(cwd, async () => { entered.resolve(); await release.promise; }, true);
  await entered.promise;
  const locking = vi.spyOn(checkpointer, action === "restore" ? "inRepo" : "restoreFiles");
  const restoring = action === "restore"
    ? checkpoints.restoreFromCheckpoint(server.sessions, { sessionId, turnId: "t1", paths: ["out.txt"] })
    : sessionRewind.rewind(server.sessions, sessionId, "t1", { conversation: false, files: true }, undefined, "checkpoint");
  try {
    await vi.waitFor(() => expect(locking).toHaveBeenCalledWith(cwd, expect.any(Function), ...(action === "restore" ? [true] : [])));
    expect(readFileSync(file, "utf8")).toBe("after\n");
  } finally { release.resolve(); locking.mockRestore(); await exclusive; await restoring; }
  expect(readFileSync(file, "utf8")).toMatch(/^before\r?\n$/);
});

it("resolves pending requests and finishes the active turn through the event reducer when the stream fails", async () => {
  const harness = new FakeHarness();
  const startSession = harness.createSession.bind(harness);
  vi.spyOn(harness, "createSession").mockImplementation(async config => {
    const live = await startSession(config), events = live.events();
    vi.spyOn(live, "events").mockImplementation(async function* () {
      for await (const event of events) {
        yield event;
        if (event.type === "session.status" && event.status === "awaiting-input") throw new Error("Stream failed");
      }
    } as unknown as typeof live.events);
    return live;
  });
  const { client } = await start(tempDir("mgr-stream-failure-"), harness);
  const { id: sessionId } = await client.request("session.create", { harness: "fake", draft: {}, input: text("ask") });
  await vi.waitFor(async () => {
    const snapshot = await client.request("session.subscribe", { sessionId });
    expect(snapshot.summary).toMatchObject({ status: "idle", pendingRequests: 0, stopCause: "CLI exited" });
    expect(snapshot.view).toMatchObject({ status: "idle", activeTurnId: null, requests: [],
      turnCompletions: { t1: { outcome: "interrupted" } } });
  });
});

it("resolves agent terminal sign-in on the server and rejects unavailable methods", async () => {
  const cwd = tempDir("mgr-terminal-login-");
  const { sessions, codex } = harnessFixture(cwd);
  const launch = { purpose: "login" as const, owner: { harness: codex.id } };
  const params = { key: "login", cwd, cols: 80, rows: 24, launch };
  await expect(sessionOpsCli.terminalCommand(sessions, params)).rejects.toThrow("sign-in options");
  const method = { command: [process.execPath, "login"], env: { MODE: "interactive" } };
  Object.assign(codex, { terminalLogin: () => method });
  expect(await sessionOpsCli.terminalCommand(sessions, params)).toEqual(method);
});

it("searches visible message text across saved chats with project and archive filters", async () => {
  const { client } = await start(tempDir("mgr-search-"));
  const project = await client.request("project.add", { path: tempDir("mgr-search-folder-") });
  const createChat = (projectId?: string) => client.request("session.create", {
    projectId, harness: "fake", draft: {}, input: text("Find the **café** notes"),
  });
  const local = await createChat(project.id);
  const chat = await createChat();
  const search = (projectId?: string, archived = false) => client.request("session.search",
    { query: "CAFÉ   notes", projectId, archived });
  await vi.waitFor(async () => expect((await search()).map(row => row.sessionId).sort()).toEqual([local.id, chat.id].sort()));
  const hits = await search(project.id);
  expect(hits).toMatchObject([{ sessionId: local.id, harness: "fake", itemId: expect.any(String) }]);
  expect(hits[0]!.preview).toContain("café notes");
  expect(await search(undefined, true)).toEqual([]);
});
