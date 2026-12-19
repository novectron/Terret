import { interrupt as interruptSession } from "../src/session-input.ts";
import { openSnapshot } from "../src/session-routes.ts";
import * as repositories from "@terret/git";
import * as sessionReview from "../src/session-review.ts";
import * as requests from "../src/session-requests.ts";
import * as sessionOpsTranscript from "../src/session-transcript.ts";
import * as sessionOpsInput from "../src/session-input.ts";
import * as sessionOpsCreation from "../src/session-create.ts";
import * as sessionOpsRemoval from "../src/session-removal.ts";
import * as sessionOpsRestart from "../src/restart-recovery.ts";
import * as sessionOpsConfig from "../src/session-config.ts";
import * as sessionOpsScheduling from "../src/session-schedules.ts";
import { activeDelegates } from "../src/active-work.ts";
import * as sessionOpsDelegationHost from "../src/session-delegation.ts";
import * as projects from "../src/projects.ts";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { git } from "../../../packages/git/src/git.ts";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { NativeSessionRef, type HarnessCatalog, type SessionSettings } from "@terret/protocol";
import { mainFile } from "@terret/store/backups";
import { expect, it, onTestFinished, vi } from "vitest";
import { assistant, result } from "../../../packages/harness-claude/test/fake-query.ts";
import { sandboxPolicyFor } from "../../../packages/harness-codex/src/modes.ts";
import { threadStartResponse, turn, userMessage } from "../../../packages/harness-codex/test/fake-codex.ts";
import { delegationPermission as pickPermission, requireDelegationPermission as verifyPermission } from "../src/delegation-permissions.ts";
import { delegationCatalog, delegationGuide, delegationRules } from "../src/delegation-guide.ts";
import { folder, setup } from "./fabric-fixture.ts";
import { call, fixture, text } from "./team-host-fixture.ts";
import { FakeHarness } from "./fake-harness.ts";

function delegationPermission(source: string, target: string, settings: import("@terret/protocol").SessionSettings,
  permissionReport: import("@terret/protocol").PermissionReport | undefined, request: Parameters<typeof pickPermission>[3]) {
  return pickPermission(new FakeHarness(source), new FakeHarness(target), { ...settings, permissionReport }, request);
}
function requireDelegationPermission(parent: Parameters<typeof verifyPermission>[2] & { harness: string },
  child: Parameters<typeof verifyPermission>[3] & { harness: string }) {
  verifyPermission(new FakeHarness(parent.harness), new FakeHarness(child.harness), parent, child);
}

import { TerretServer } from "../src/server.ts";

/** A delegated chat's result notice, not the one marking its start. */
const isResult = (item: unknown, id: string) => {
  const notice = item as { delegatedSessionId?: string; delegationOutcome?: string };
  return notice.delegatedSessionId === id && notice.delegationOutcome !== "started";
};

const launch = { requestId: "launch", title: "Review helper", task: "Review the README." };
const modes = ["default", "acceptEdits", "auto", "bypassPermissions", "dontAsk", "plan", "read-only", "ask", "full-access"] as const;
const settings = (mode: SessionSettings["mode"], patch: Partial<SessionSettings> = {}): SessionSettings => ({
  model: null, effort: null, mode, planMode: false, ...patch,
});
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

it.each([
  ["default", "read-only"], ["acceptEdits", "ask"], ["auto", "auto"], ["bypassPermissions", "full-access"], ["dontAsk", "read-only"],
] as const)("maps %s to %s, and preserves exact same-CLI inheritance", (claude, codex) => {
  expect(delegationPermission("claude", "codex", settings(claude), undefined, {})).toMatchObject({ mode: codex, planMode: false });
  expect(delegationPermission("claude", "claude", settings(claude), undefined, {}).mode).toBe(claude);
  expect(delegationPermission("codex", "codex", settings(codex), undefined, {}).mode).toBe(codex);
  if (claude !== "dontAsk") expect(delegationPermission("codex", "claude", settings(codex), undefined, {}).mode).toBe(claude);
});

it("keeps plan in both directions and refuses broader permissions or an unverified readback", () => {
  expect(delegationPermission("claude", "codex", settings("acceptEdits"), { label: "Plan", mode: "plan", planning: true }, {}))
    .toEqual({ mode: "ask", planMode: true });
  expect(delegationPermission("codex", "claude", settings("ask", { planMode: true }), undefined, {}))
    .toEqual({ mode: "acceptEdits", planMode: true });
  expect(() => delegationPermission("claude", "codex", settings("default"), undefined, { mode: "auto" })).toThrow(/exceed/);
  expect(() => delegationPermission("claude", "claude", settings("dontAsk"), undefined, { mode: "default" })).toThrow(/exceed/);
  expect(() => delegationPermission("codex", "claude", settings("ask", { planMode: true }), undefined, { planMode: false })).toThrow(/exceed/);
  expect(() => delegationPermission("claude", "claude", settings("auto"), { label: "", note: "No readback" }, {})).toThrow(/exceed/);
  expect(delegationPermission("codex", "claude", settings("auto"), { label: "Read only", mode: "read-only" }, {}).mode).toBe("default");
});

it("inherits the reported named Codex profile and reserves other choices for full access", () => {
  const profile = { kind: "profile", id: "project-restricted", reviewer: "user" } as const;
  const held = settings("custom", { nativePermission: profile });
  const custom = { kind: "custom", sandbox: "read-only", approvalPolicy: "never", reviewer: "user" } as const;
  const reported = { label: "Named", mode: "custom", profile: profile.id,
    policy: { sandbox: "read-only", reviewer: "user", approvalPolicy: "on-request", networkAccess: false } } as const;
  expect(delegationPermission("codex", "codex", held, reported, {}))
    .toMatchObject({ mode: "custom", nativePermission: { ...profile, approvalPolicy: "on-request" } });
  expect(() => delegationPermission("codex", "codex", held, reported, { mode: "custom", nativePermission: custom })).toThrow(/exceed/);
  expect(() => delegationPermission("codex", "claude", held, reported, {})).toThrow(/identical named Codex profile/);
  expect(() => delegationPermission("codex", "claude", held, undefined, {})).toThrow(/exceed/);
  expect(() => delegationPermission("codex", "codex", settings("custom", { nativePermission: custom }), undefined, {})).toThrow(/exceed/);
  expect(delegationPermission("claude", "codex", settings("bypassPermissions"), undefined, { mode: "custom", nativePermission: custom }))
    .toMatchObject({ mode: "custom", nativePermission: custom });
});

it("refuses plain levels from custom parents even with an unrestricted filesystem", () => {
  const parent = settings("custom");
  const report = { mode: "custom", label: "Custom",
    policy: { sandbox: "danger-full-access", approvalPolicy: "on-request", reviewer: "user", networkAccess: true } } as const;
  expect(() => delegationPermission("codex", "claude", parent, report, {})).toThrow(/identical named Codex profile/);
  expect(() => delegationPermission("codex", "codex", parent, report, { mode: "read-only" })).toThrow(/identical named Codex profile/);
  expect(() => delegationPermission("codex", "claude", parent, { ...report, mode: "full-access" }, {}))
    .toThrow(/identical named Codex profile/);
});

it("matches a live named Codex profile after the parent report round-trips through storage", () => {
  const report = { label: "Read only", mode: "custom", profile: "restricted",
    policy: { sandbox: "read-only", approvalPolicy: "on-request", reviewer: "user", networkAccess: false } } as const;
  const child = { harness: "codex", mode: "custom", planMode: false, permissionReport: report } as const;
  const restored = JSON.parse(JSON.stringify(report));
  expect(() => requireDelegationPermission(child, child)).not.toThrow();
  expect(() => requireDelegationPermission({ ...child, permissionReport: restored }, child)).not.toThrow();
});

it("treats Claude Code's sandbox as separate from its level: off is the default, on is narrower", () => {
  const report = { mode: "default", label: "Default", policy: { sandboxEnabled: false } };
  const parent = { ...settings("default"), harness: "claude", permissionReport: report };
  expect(delegationPermission("claude", "claude", parent, report, {})).toEqual({ mode: "default", planMode: false });
  expect(() => requireDelegationPermission(parent, parent)).not.toThrow();
  expect(() => requireDelegationPermission(parent, { ...parent, permissionReport: { ...report, policy: { sandboxEnabled: true } } })).not.toThrow();
  expect(delegationPermission("claude", "codex", parent, report, {})).toEqual({ mode: "read-only", planMode: false });
});

it("dispatches a stock Claude Code child of a read-only Codex parent (live finding)", () => {
  const parentReport = { label: "Read only", mode: "read-only",
    policy: { sandbox: "read-only", approvalPolicy: "on-request", reviewer: "user", networkAccess: false } } as const;
  const parent = { ...settings("read-only"), harness: "codex", permissionReport: parentReport };
  expect(delegationPermission("codex", "claude", parent, parentReport, {})).toEqual({ mode: "default", planMode: false });
  const child = { harness: "claude", mode: "default", planMode: false,
    permissionReport: { mode: "default", label: "Default", policy: { sandboxEnabled: false } } } as const;
  expect(() => requireDelegationPermission(parent, child)).not.toThrow();
  expect(() => requireDelegationPermission(parent, { ...child, mode: "acceptEdits",
    permissionReport: { ...child.permissionReport, mode: "acceptEdits" } })).toThrow(/exceed/);
});

it("reserves custom settings for full access or an identical Codex profile", () => {
  const parent = { harness: "claude", mode: "default", planMode: false } as const;
  const network = { harness: "codex", mode: "custom", planMode: false, permissionReport: {
    mode: "custom", label: "Network",
    policy: { sandbox: "read-only", approvalPolicy: "never", reviewer: "user", networkAccess: true },
  } } as const;
  const unsandboxed = { ...parent, permissionReport: { mode: "default", label: "Default", policy: { sandboxEnabled: false } } };
  expect([
    () => requireDelegationPermission(parent, network),
    () => requireDelegationPermission({ ...parent, permissionReport: { mode: "default", label: "Default", policy: { sandboxEnabled: true } } }, unsandboxed),
  ].map(check => { try { check(); return "allowed"; } catch { return "refused"; } })).toEqual(["refused", "refused"]);
});

function catalog(model: string): HarnessCatalog {
  return { models: [{ id: model, label: model, isDefault: true, efforts: [], defaultEffort: null, eligibleModes: [...modes] }],
    modes: modes.map(id => ({ id, label: id, description: "", native: id, dangerous: false })), commands: [] };
}

it("distinguishes automatic linked chat delivery from native subagent waits", () => {
  for (const instructions of [delegationRules, delegationGuide.text, delegationCatalog.delegate_task.description]) {
    expect(instructions).toContain("end your turn");
    expect(instructions).toContain("Never use a native subagent wait tool");
  }
});

async function delegatedFixture() {
  const f = await fixture();
  const claudeCatalog = vi.spyOn(f.claude, "catalog").mockResolvedValue(catalog("claude-test"));
  vi.spyOn(f.codex, "catalog").mockResolvedValue(catalog("gpt-test"));
  let thread = 0;
  f.rpc.on("thread/start", ({ cwd, model, sandbox, approvalPolicy, approvalsReviewer }) => ({
    ...threadStartResponse(`thread-${++thread}`, cwd), model: model ?? "gpt-test", runtimeWorkspaceRoots: [cwd],
    sandbox: sandboxPolicyFor(sandbox), approvalPolicy, approvalsReviewer,
  }));
  f.rpc.on("turn/interrupt", ({ threadId, turnId }) => {
    f.rpc.notify("turn/completed", { threadId, turn: turn(turnId, "interrupted") });
    return {};
  });
  const view = (id: string) => sessionOpsTranscript.subscribe(f.server.sessions, "test", id).view;
  const finishClaude = (query: ReturnType<typeof f.sdk.last>, reply = "Child findings") =>
    query.emit(assistant(crypto.randomUUID(), text(reply), { user_message_uuid: query.inputs.at(-1)!.uuid }), result());
  async function parent(harness: "claude" | "codex" = "claude", draft?: Partial<SessionSettings>) {
    const created = await f.client.request("session.create", { projectId: f.project.id, harness,
      draft: { mode: harness === "claude" ? "default" : "read-only", ...draft } });
    const tools = harness === "claude" ? await f.claudeTools() : await f.codexTools();
    const sent = await f.client.request("session.send", { sessionId: created.id, input: text("Delegate the review.") });
    await vi.waitFor(() => expect(view(created.id).activeTurnId).toBe(sent.turnId));
    return { id: created.id, tools, turnId: sent.turnId! };
  }
  return { ...f, claudeCatalog, view, finishClaude, parent };
}

it.each(["claude", "codex"] as const)("binds %s tools to the caller and deduplicates concurrent cross-CLI launches and sends", async harness => {
  const f = await delegatedFixture();
  const parent = await f.parent(harness);
  f.rpc.on("turn/steer", p => ({ turnId: p.expectedTurnId }));
  if (harness === "codex") expect(f.rpc.calls("turn/start")[0].additionalContext.terret_solo.value).toContain(delegationRules);
  const other = await f.parent("claude");
  const cli = harness === "claude" ? "codex" : "claude";
  const args = { ...launch, cli };
  const writeItem = vi.spyOn(f.server.sessions.repos.items, "upsertItem");
  const insert = vi.spyOn(f.server.sessions.repos.queue, "insertQueueItem");
  const [one, two] = await Promise.all([call(parent.tools, "delegate_task", args), call(parent.tools, "delegate_task", args)]);
  expect(one.taskId).toBe(two.taskId);
  const id = one.taskId;
  await expect(call(other.tools, "task_status", { taskId: id })).rejects.toThrow(/^Unknown child task/);
  await expect(call(other.tools, "task_send", { taskId: id, requestId: "send", message: "Unrelated" })).rejects.toThrow(/Unknown child task/);
  await expect(call(other.tools, "task_cancel", { taskId: id, requestId: "stop" })).rejects.toThrow(/Unknown child task/);
  expect(await f.client.request("session.list")).toEqual(expect.arrayContaining([expect.objectContaining({ id, delegatedBy: parent.id, harness: cli })]));
  await vi.waitFor(() => expect(f.view(id).activeTurnId).toBeTruthy());
  const followUp = { taskId: id, requestId: "send", message: "Explain finding one." };
  const [first, second] = await Promise.all([call(parent.tools, "task_send", followUp), call(parent.tools, "task_send", followUp)]);
  expect(first.deliveryId).toBe(second.deliveryId);
  await expect(call(parent.tools, "task_send", { ...followUp, message: "Changed" })).rejects.toThrow("already belongs");
  if (cli === "claude") f.finishClaude(f.sdk.last());
  else {
    const start = f.rpc.calls("turn/start").at(-1);
    f.rpc.echo(f.view(id).activeTurnId!, start);
    f.rpc.notify("item/completed", { threadId: start.threadId, turnId: f.view(id).activeTurnId,
      item: { type: "agentMessage", id: "answer", phase: "final_answer", text: "Child findings" } });
    f.finishCodex();
  }
  // The parent's transcript links the child where it started and where it finished.
  await vi.waitFor(() => expect(f.view(parent.id).items.filter(item => item.kind === "notice" && item.delegatedSessionId === id)).toEqual([
    expect.objectContaining({ delegationOutcome: "started", level: "info" }),
    expect.objectContaining({ delegationOutcome: "finished", level: "info", text: "Child findings" }),
  ]));
  expect(writeItem.mock.calls.filter(([session, , , item]) => session === parent.id && (item as { delegatedSessionId?: string }).delegatedSessionId === id)).toHaveLength(2);
  if (cli === "codex") {
    await vi.waitFor(() => expect(f.rpc.calls("turn/start").at(-1).input[0].text).toBe(followUp.message));
    f.rpc.echo(f.view(id).activeTurnId!, f.rpc.calls("turn/start").at(-1));
  }
  await vi.waitFor(() => expect(f.view(id).items.filter(item => item.kind === "user_message")).toHaveLength(2));
  expect(f.view(id).items.filter(item => item.kind === "user_message").every(item => item.kind === "user_message" && item.origin === "agent")).toBe(true);
  // The user reads the notice; the child's ID and the agent's wake text stay out of the transcript (live finding).
  expect(f.view(parent.id).items.find(item => item.kind === "notice" && isResult(item, id))).not.toMatchObject({ text: expect.stringContaining(id) });
  expect(f.view(id).items.some(item => item.kind === "user_message" && item.delegationResult)).toBe(false);
  const [delivery] = insert.mock.calls.find(([row]) => row.sessionId === parent.id && row.delegated)!;
  const queue = f.server.sessions.repos.queue;
  await vi.waitFor(() => expect(queue.getQueueItem(delivery.id)).toMatchObject({ state: "done", turnId: parent.turnId }));
  if (harness === "codex") expect(f.rpc.calls("turn/steer")).toEqual([
    expect.objectContaining({ expectedTurnId: parent.turnId, input: [expect.objectContaining({ text: expect.stringContaining("Child findings") })] }),
  ]);
  const wake = queue.getQueueItem(delivery.id)!;
  const prompt = { id: wake.id, kind: "user_message", turnId: "wake", status: "completed", startedAt: 1, completedAt: 1, input: wake.input } as const;
  expect(f.server.sessions.turnQueue.stamp(parent.id, prompt, wake)).toMatchObject({ origin: "agent", delegationResult: true });
  expect(f.server.sessions.turnQueue.stamp(id, { ...prompt, id: followUp.requestId }, { ...wake, id: first.deliveryId })).not.toHaveProperty("delegationResult");
});

it("Locate detaches a moved child so tools and subtree Stop leave its new project alone", async () => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  const { taskId } = await call(parent.tools, "delegate_task", { ...launch, cli: "codex" });
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  const nested = await call(await f.codexTools(), "delegate_task", { ...launch, cli: "claude" });
  await vi.waitFor(() => expect(f.view(nested.taskId).activeTurnId).toBeTruthy());
  const nestedTurn = f.view(nested.taskId).activeTurnId;
  f.finishCodex();
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeNull());
  const { summary } = sessionOpsTranscript.subscribe(f.server.sessions, "test", taskId);
  const destination = folder();
  const project = await f.client.request("project.add", { path: destination });
  vi.spyOn(f.codex.nativeLocation, "locate").mockResolvedValue();
  await f.client.request("nativeSessions.locate", { harness: "codex", nativeId: summary.nativeId!, previousCwd: summary.cwd, cwd: destination });
  expect(sessionOpsTranscript.subscribe(f.server.sessions, "test", taskId).summary).toMatchObject({ projectId: project.id, delegatedBy: undefined });
  expect(sessionOpsTranscript.subscribe(f.server.sessions, "test", nested.taskId).summary).toMatchObject({ projectId: f.project.id, delegatedBy: undefined });
  for (const [name, args] of [["task_send", { requestId: "follow-up", message: "Check again." }],
    ["task_status", {}], ["task_cancel", { requestId: "stop" }]] as const) {
    await expect(call(parent.tools, name, { taskId, ...args })).rejects.toThrow(/Unknown child task/);
  }
  f.rpc.on("thread/resume", ({ threadId, cwd, sandbox, approvalPolicy, approvalsReviewer, runtimeWorkspaceRoots }) => ({
    ...threadStartResponse(threadId, cwd), collaborationMode: null, sandbox: sandboxPolicyFor(sandbox), approvalPolicy, approvalsReviewer, runtimeWorkspaceRoots,
  }));
  await sessionOpsInput.send(f.server.sessions, taskId, text("Work in the new project."));
  const active = f.view(taskId).activeTurnId;
  expect(active).toBeTruthy();
  await interruptSession(f.server.sessions, parent.id);
  expect(f.view(taskId).activeTurnId).toBe(active);
  expect(f.view(nested.taskId).activeTurnId).toBe(nestedTurn);
  await f.server.stop();
});

it("returns the original launch receipt after Locate moves its child", async () => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  const args = { ...launch, cli: "codex" };
  const { taskId } = await call(parent.tools, "delegate_task", args);
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  f.finishCodex();
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeNull());
  const { summary } = sessionOpsTranscript.subscribe(f.server.sessions, "test", taskId);
  const destination = folder();
  await f.client.request("project.add", { path: destination });
  vi.spyOn(f.codex.nativeLocation, "locate").mockResolvedValue();
  await f.client.request("nativeSessions.locate", { harness: "codex", nativeId: summary.nativeId!, previousCwd: summary.cwd, cwd: destination });
  expect(await call(parent.tools, "delegate_task", args)).toMatchObject({
    taskId, sessionId: taskId, detail: expect.stringMatching(/moved.*no longer linked/i),
  });
  expect(f.createCodex).toHaveBeenCalledTimes(1);
});

it("drops a follow-up at native dispatch after Locate detaches its parent", async () => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  const parentQuery = f.sdk.last();
  const { taskId } = await call(parent.tools, "delegate_task", { ...launch, cli: "codex" });
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  const live = await f.createCodex.mock.results.at(-1)!.value;
  const sending = deferred(), release = deferred();
  const send = live.send.bind(live);
  vi.spyOn(live, "send").mockImplementationOnce(async (...args) => {
    sending.resolve();
    await release.promise;
    return send(...args);
  });
  const destination = folder();
  await f.client.request("project.add", { path: destination });
  vi.spyOn(f.claude.nativeLocation, "locate").mockResolvedValue();
  const starts = f.rpc.calls("turn/start").length;
  try {
    await call(parent.tools, "task_send", { taskId, requestId: "follow-up", message: "Check again." });
    f.finishCodex();
    await sending.promise;
    f.finishClaude(parentQuery);
    await vi.waitFor(() => expect(parentQuery.inputs).toHaveLength(2));
    f.finishClaude(parentQuery);
    await vi.waitFor(() => expect(f.view(parent.id).activeTurnId).toBeNull());
    const { summary } = sessionOpsTranscript.subscribe(f.server.sessions, "test", parent.id);
    await f.client.request("nativeSessions.locate", {
      harness: "claude", nativeId: summary.nativeId!, previousCwd: summary.cwd, cwd: destination,
    });
  } finally { release.resolve(); }
  const outcome = () => {
    const error = f.view(taskId).items.find(item => item.kind === "error" && item.message.includes("delegation ended"));
    if (error) return "dropped";
    if (f.rpc.calls("turn/start").length > starts) return "sent";
  };
  await vi.waitFor(() => expect(outcome()).toBeDefined());
  expect(outcome()).toBe("dropped");
  await sessionOpsInput.send(f.server.sessions, taskId, text("I typed this in the child."));
  expect(f.rpc.calls("turn/start").slice(starts).map(start => start.input[0].text)).toEqual(["I typed this in the child."]);
});

const profile = { kind: "profile", id: "restricted", reviewer: "user" } as const;

async function namedCodex() {
  const f = await delegatedFixture();
  vi.mocked(f.codex.catalog).mockResolvedValue({ ...catalog("gpt-test"), defaultMode: "custom", launch: {
    permissionProfiles: [{ id: profile.id }],
  } });
  f.rpc.on("permissionProfile/list", () => ({ data: [{ id: profile.id, allowed: true }], nextCursor: null }));
  let sandbox = sandboxPolicyFor("read-only");
  let thread = 0;
  f.rpc.on("thread/start", ({ cwd, model }) => ({
    ...threadStartResponse(`profile-${++thread}`, cwd), model: model ?? "gpt-test",
    activePermissionProfile: { id: profile.id, extends: null }, sandbox, runtimeWorkspaceRoots: [cwd],
  }));
  return { ...f, broadenProfile: () => { sandbox = sandboxPolicyFor("workspace-write"); } };
}

it("refuses a named Codex profile that became broader after the parent started", async () => {
  const f = await namedCodex();
  const parent = await f.parent("codex", { mode: "custom", nativePermission: profile });
  f.broadenProfile();
  const { taskId } = await call(parent.tools, "delegate_task", launch);
  await vi.waitFor(() => expect(f.view(parent.id).items).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "notice", delegatedSessionId: taskId, text: expect.stringContaining("exceed") }),
  ])));
  expect(f.rpc.calls("turn/start")).toHaveLength(1);
});

it("inherits the named Codex profile resolved by Use CLI default", async () => {
  const f = await namedCodex();
  const parent = await f.parent("codex", { mode: undefined });
  const { taskId } = await call(parent.tools, "delegate_task", launch);
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  expect(f.rpc.calls("thread/start").at(-1).permissions).toBe(profile.id);
});

it.each(["start", "resume"] as const)("rejects the unadded folder reported by Codex on delegated %s", async operation => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  const outside = folder();
  const report = ({ threadId, model, sandbox, approvalPolicy, approvalsReviewer }: any) => ({
    ...threadStartResponse(threadId ?? "outside", outside), model: model ?? "gpt-test", collaborationMode: null,
    sandbox: sandboxPolicyFor(sandbox), approvalPolicy, approvalsReviewer,
  });
  if (operation === "start") f.rpc.on("thread/start", report);
  const { taskId } = await call(parent.tools, "delegate_task", { ...launch, cli: "codex" });
  if (operation === "resume") {
    await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
    await call(parent.tools, "task_cancel", { taskId, requestId: "cancel" });
    f.rpc.on("thread/resume", report);
    await call(parent.tools, "task_send", { taskId, requestId: "resume", message: "Check again." });
  }
  await vi.waitFor(() => expect(f.view(parent.id).items).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "notice", delegatedSessionId: taskId, text: expect.stringMatching(/selected checkout|working folders/) }),
  ])));
  expect(f.rpc.calls("turn/start")).toHaveLength(operation === "start" ? 0 : 1);
});

it.each(["checkout", "roots"] as const)("sends nothing when Codex reports different workspace %s", async mismatch => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  const other = join(folder(), "other-checkout");
  await git(f.project.path, ["init", "-q"]);
  await git(f.project.path, ["commit", "--allow-empty", "-qm", "Base"]);
  await git(f.project.path, ["worktree", "add", "--detach", other, "HEAD"]);
  f.rpc.on("thread/start", ({ cwd, sandbox, approvalPolicy, approvalsReviewer }) => ({
    ...threadStartResponse("mismatch", mismatch === "checkout" ? other : cwd),
    sandbox: sandboxPolicyFor(sandbox), approvalPolicy, approvalsReviewer,
    runtimeWorkspaceRoots: mismatch === "roots" ? [cwd, other] : [other],
  }));
  const { taskId } = await call(parent.tools, "delegate_task", { ...launch, cli: "codex" });
  await vi.waitFor(() => expect(f.view(parent.id).items).toEqual(expect.arrayContaining([
    expect.objectContaining({ delegatedSessionId: taskId, text: expect.stringMatching(/workspace|checkout|working folders/i) }),
  ])));
  expect(f.rpc.calls("turn/start")).toHaveLength(0);
});

it("waits for an in-flight result wake to start and interrupts that turn before Stop returns", async () => {
  const f = await delegatedFixture();
  const parent = await f.parent("codex");
  const { taskId } = await call(parent.tools, "delegate_task", { ...launch, cli: "claude" });
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  f.finishCodex();
  await vi.waitFor(() => expect(f.view(parent.id).activeTurnId).toBeNull());
  const pending = deferred();
  f.rpc.on("turn/start", async () => {
    await pending.promise;
    return { turn: turn("result-wake") };
  });
  f.finishClaude(f.sdk.last());
  await vi.waitFor(() => expect(f.rpc.calls("turn/start")).toHaveLength(2), { timeout: 5000 });
  let stopped = false;
  const stop = interruptSession(f.server.sessions, parent.id).then(() => { stopped = true; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    expect(stopped).toBe(false);
  } finally {
    pending.resolve();
    await stop;
  }
  expect(f.rpc.calls("turn/interrupt")).toEqual([expect.objectContaining({ turnId: "result-wake" })]);
});

it("clears the root's restart marker before its interrupt is acknowledged", async () => {
  const f = setup();
  const parent = await sessionOpsCreation.create(f.sessions, f.project.id, "claude", settings("default"), { input: text("Keep working."), workspace: "local" });
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.sessions, "test", parent.id).view.activeTurnId).toBeTruthy());
  const interrupt = deferred<undefined>();
  const query = f.sdk.last();
  query.interruptReceipt = interrupt.promise;
  const stop = interruptSession(f.sessions, parent.id);
  try {
    await vi.waitFor(() => expect(query.calls.some(c => c.method === "interrupt")).toBe(true));
    expect(f.repos.queue.interruptedTurns()).toEqual([]);
  } finally {
    interrupt.resolve(undefined);
    await stop;
  }
});

it("commits archive before closing so descendants cannot start during cleanup", async () => {
  const f = await delegatedFixture();
  const parent = await f.parent("codex");
  const live = await f.createCodex.mock.results[0]!.value;
  const { taskId } = await call(parent.tools, "delegate_task", { ...launch, cli: "claude" });
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  f.finishClaude(f.sdk.last());
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeNull());
  const closing = deferred();
  const close = live.close.bind(live);
  const paused = vi.spyOn(live, "close").mockImplementationOnce(async () => { await closing.promise; await close(); });
  const archive = sessionOpsRemoval.archive(f.server.sessions, parent.id, true);
  try {
    await vi.waitFor(() => expect(paused).toHaveBeenCalled());
    expect(sessionOpsTranscript.subscribe(f.server.sessions, "test", parent.id).summary.archived).toBe(true);
    await expect(sessionOpsInput.send(f.server.sessions, taskId, text("Start during archive."))).rejects.toThrow(/archived/i);
  } finally { closing.resolve(); }
  await expect(archive).resolves.toEqual({ keptFolder: null });
});

it("keeps a worktree when the archive transaction is refused", async () => {
  const cwd = folder(), f = setup(cwd);
  await git(cwd, ["init", "-q"]);
  await git(cwd, ["commit", "--allow-empty", "-qm", "Base"]);
  vi.spyOn(f.claude, "catalog").mockResolvedValue(catalog("claude-test"));
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "claude", settings("default"), { input: text("Delegate."), workspace: "local" });
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.sessions, "test", id).view.activeTurnId).toBeTruthy());
  const launched = await f.sessions.delegation.call(id, "delegate_task", { ...launch, isolation: "worktree" }, () => true);
  const { taskId } = JSON.parse(launched.content);
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.sessions, "test", taskId).view.activeTurnId).toBeTruthy(), { timeout: 5000 });
  const worktree = f.repos.sessions.getSession(taskId)!.worktree!.path;
  f.store.db.exec(`CREATE TRIGGER refuse_archive BEFORE UPDATE OF archived ON sessions WHEN NEW.archived = 1
    BEGIN SELECT RAISE(ABORT, 'archive refused'); END`);
  await expect(sessionOpsRemoval.archive(f.sessions, taskId, true, { removeWorktree: true })).rejects.toThrow("archive refused");
  expect(existsSync(worktree)).toBe(true);
  expect(f.repos.sessions.getSession(taskId)?.archived).toBe(false);
});

it("returns a cleanup warning and keeps the worktree after archive commits", async () => {
  const f = await delegatedFixture();
  await git(f.project.path, ["init", "-q"]);
  await git(f.project.path, ["commit", "--allow-empty", "-qm", "Base"]);
  const parent = await f.parent();
  const { taskId } = await call(parent.tools, "delegate_task", { ...launch, isolation: "worktree" });
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy(), { timeout: 5000 });
  const { summary } = sessionOpsTranscript.subscribe(f.server.sessions, "test", taskId);
  const path = summary.worktree!.path;
  vi.spyOn(f.server.terminals, "closeUnder").mockRejectedValueOnce(new Error("Folder is locked"));
  await expect(f.client.request("session.archive", { sessionId: taskId, removeWorktree: true })).resolves.toMatchObject({
    ok: true, keptFolder: path, warning: expect.stringContaining("Folder is locked"),
  });
  expect(sessionOpsTranscript.subscribe(f.server.sessions, "test", taskId).summary.archived).toBe(true);
  expect(existsSync(path)).toBe(true);
});

it("saves a child result without waking a parent archived by native sync", async () => {
  const f = setup();
  vi.spyOn(f.claude, "catalog").mockResolvedValue(catalog("claude-test"));
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "claude", settings("default"), { input: text("Delegate."), workspace: "local" });
  const parent = () => sessionOpsTranscript.subscribe(f.sessions, "test", id);
  await vi.waitFor(() => expect(parent().view.activeTurnId).toBeTruthy());
  const parentQuery = f.sdk.last();
  const launched = await f.sessions.delegation.call(id, "delegate_task", launch, () => true);
  const { taskId } = JSON.parse(launched.content);
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.sessions, "test", taskId).view.activeTurnId).toBeTruthy());
  parentQuery.emit(assistant("parent-reply", text("Waiting."), { user_message_uuid: parentQuery.inputs[0]!.uuid }), result());
  await vi.waitFor(() => expect(parent().view.activeTurnId).toBeNull());
  const { nativeId, cwd } = parent().summary;
  f.repos.native.acknowledge(id, "archived", true);
  vi.spyOn(f.claude.history, "index").mockResolvedValue(() => undefined);
  vi.spyOn(f.claude.history, "lookup").mockImplementation(async key => key === nativeId ? {
    state: "present", ref: NativeSessionRef.parse({ nativeId, cwd, title: "Archived", createdAt: 1, updatedAt: 2, archived: true }),
  } : { state: "unknown" });
  f.sessions.history.setEnabled(true);
  await f.sessions.history.run();
  expect(parent().summary.archived).toBe(true);
  const child = f.sdk.last();
  child.emit(assistant("child-reply", text("Result while archived"), { user_message_uuid: child.inputs[0]!.uuid }), result());
  await vi.waitFor(() => expect(parent().view.items).toContainEqual(expect.objectContaining({
    kind: "notice", delegatedSessionId: taskId, text: expect.stringContaining("Result while archived"),
  })));
  expect(f.repos.delegation.hasWake(id)).toBe(false);
  expect(f.sdk.queries).toHaveLength(2);
});

it("refuses a new turn in a child of an archived chat", async () => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  const { taskId } = await call(parent.tools, "delegate_task", launch);
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  f.finishClaude(f.sdk.last());
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeNull());
  await sessionOpsRemoval.archive(f.server.sessions, parent.id, true);
  await expect(sessionOpsInput.send(f.server.sessions, taskId, text("Start after archive."))).rejects.toThrow(/archived/i);
});

it("shows the nested result immediately and holds its wake for a running-child slot", async () => {
  const f = await delegatedFixture();
  await f.client.request("settings.set", { integrations: { delegationChildren: 1 } });
  const parent = await f.parent();
  const first = await call(parent.tools, "delegate_task", launch);
  await vi.waitFor(() => expect(f.view(first.taskId).activeTurnId).toBeTruthy());
  const firstQuery = f.sdk.last();
  const nested = await call(await f.claudeTools(firstQuery), "delegate_task", launch);
  await vi.waitFor(() => expect(f.view(nested.taskId).activeTurnId).toBeTruthy());
  const nestedQuery = f.sdk.last();
  f.finishClaude(firstQuery);
  await vi.waitFor(() => expect(f.view(first.taskId).activeTurnId).toBeNull());
  const sibling = await call(parent.tools, "delegate_task", { ...launch, requestId: "sibling" });
  await vi.waitFor(() => expect(f.view(sibling.taskId).activeTurnId).toBeTruthy());
  const siblingQuery = f.sdk.last();
  f.finishClaude(nestedQuery, "Nested result");
  await vi.waitFor(() => expect(f.view(first.taskId).items).toEqual(expect.arrayContaining([
    expect.objectContaining({ delegatedSessionId: nested.taskId, text: expect.stringContaining("Nested result") }),
  ])));
  expect(firstQuery.inputs).toHaveLength(1);
  expect(f.view(first.taskId).activeTurnId).toBeNull();
  f.finishClaude(siblingQuery);
  await vi.waitFor(() => expect(firstQuery.inputs).toHaveLength(2));
});

it.each(["claude", "codex"] as const)("publishes one terminal notice when %s emits a failed turn and session error", async cli => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  const parentQuery = f.sdk.last();
  const { taskId } = await call(parent.tools, "delegate_task", { ...launch, cli });
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  if (cli === "codex") f.rpc.crash();
  else f.sdk.last().end(new Error("Claude exited unexpectedly"));
  await vi.waitFor(() => expect(f.view(taskId).status).toBe("error"));
  const notes = f.view(parent.id).items.filter(item => item.kind === "notice" && isResult(item, taskId));
  expect(notes).toHaveLength(1);
  f.finishClaude(parentQuery);
  await vi.waitFor(() => expect(parentQuery.inputs).toHaveLength(2));
  f.finishClaude(parentQuery);
  await vi.waitFor(() => expect(f.view(parent.id).activeTurnId).toBeNull());
  expect(parentQuery.inputs).toHaveLength(2);
});

it.each([
  { type: "agentMessage", id: "native-answer", text: "Recovered Codex answer", phase: "final_answer" },
  { type: "exitedReviewMode", id: "native-review", review: "Recovered Codex findings" },
  { type: "plan", id: "native-plan", text: "# Recovered Codex plan" },
] as const)("recovers Codex $type output by client message ID before a turn receipt was saved", async output => {
  const cwd = folder(), db = join(cwd, "codex-dispatch.sqlite");
  const f = setup(cwd, db);
  vi.spyOn(f.codex, "catalog").mockResolvedValue(catalog("gpt-test"));
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "claude", settings("default"), { input: text("Delegate."), workspace: "local" });
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.sessions, "test", id).view.activeTurnId).toBeTruthy());
  const reply = await f.sessions.delegation.call(id, "delegate_task", { ...launch, cli: "codex" }, () => true);
  expect(reply.isError).toBe(false);
  const { taskId } = JSON.parse(reply.content);
  await vi.waitFor(() => expect(f.repos.queue.getQueueItem(taskId)?.state).toBe("done"));
  const send = f.rpc.calls("turn/start").at(-1);
  const savedTurn = f.repos.queue.getQueueItem(taskId)!.turnId!;
  f.repos.queue.clearSoloTurn(taskId, savedTurn);
  f.repos.delegation.finishResult(id, JSON.stringify([taskId, `turn:${savedTurn}`]));
  f.repos.queue.updateQueueItem(taskId, { state: "dispatched", turnId: null });
  await f.close();
  const restarted = setup(cwd, db);
  const historyTurn = turn("native-completion", "completed", { items: [
    { ...userMessage(send), id: "native-user-item" },
    { type: "agentMessage", id: "progress", text: "Progress only", phase: "commentary" },
    output,
  ] });
  restarted.rpc.rollout(cwd, () => [historyTurn]);
  await sessionOpsRestart.recoverTeamQueue(restarted.sessions, false);
  expect(restarted.repos.items.listItems(id)).toEqual(expect.arrayContaining([expect.objectContaining({
    delegatedSessionId: taskId, text: expect.stringContaining(output.type === "exitedReviewMode" ? output.review : output.text),
  })]));
  expect(restarted.rpc.calls("turn/start")).toHaveLength(0);
});

it.each(["tool", "composer"] as const)("recovers Claude's final native answer after a %s steer", async source => {
  const cwd = folder(), db = join(cwd, "steered-claude.sqlite");
  const f = setup(cwd, db);
  vi.spyOn(f.claude, "catalog").mockResolvedValue(catalog("claude-test"));
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "claude", settings("default"), { input: text("Delegate."), workspace: "local" });
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.sessions, "test", id).view.activeTurnId).toBeTruthy());
  const launched = await f.sessions.delegation.call(id, "delegate_task", launch, () => true);
  const { taskId } = JSON.parse(launched.content);
  const view = () => sessionOpsTranscript.subscribe(f.sessions, "test", taskId).view;
  await vi.waitFor(() => expect(view().activeTurnId).toBeTruthy(), { timeout: 5000 });
  const child = f.sdk.last();
  if (source === "composer") {
    f.finish(child.inputs[0]!.uuid!);
    await vi.waitFor(() => expect(view().activeTurnId).toBeNull());
    await sessionOpsInput.send(f.sessions, taskId, text("Composer follow-up."));
  }
  if (source === "tool") {
    const sent = await f.sessions.delegation.call(id, "task_send", { taskId, requestId: "steer", message: "Focus the review.", delivery: "steer" }, () => true);
    expect(sent.isError).toBe(false);
  } else await sessionOpsInput.steer(f.sessions, taskId, text("Focus the review."));
  await vi.waitFor(() => expect(child.inputs).toHaveLength(source === "tool" ? 2 : 3));
  const steer = child.inputs.at(-1)!;
  const reply = assistant("native-final", text("Final Claude answer"), { user_message_uuid: steer.uuid });
  child.emit({ ...reply, message: { ...reply.message, stop_reason: "end_turn" } });
  await f.close();
  const restarted = setup(cwd, db);
  vi.spyOn(restarted.claude.history, "read").mockImplementation(f.claude.history.read.bind(f.claude));
  await sessionOpsRestart.recoverTeamQueue(restarted.sessions, false);
  expect(restarted.repos.items.listItems(id)).toEqual(expect.arrayContaining([expect.objectContaining({
    delegatedSessionId: taskId, text: expect.stringContaining("Final Claude answer"),
  })]));
});

it.each(["unlogged steer", "multiple final blocks", "a delivered follow-up without a final answer"] as const)("recovers Claude history with %s", async scenario => {
  const cwd = folder(), db = join(cwd, "native-history.sqlite");
  const f = setup(cwd, db);
  vi.spyOn(f.claude, "catalog").mockResolvedValue(catalog("claude-test"));
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "claude", settings("default"), { input: text("Delegate."), workspace: "local" });
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.sessions, "test", id).view.activeTurnId).toBeTruthy());
  const launched = await f.sessions.delegation.call(id, "delegate_task", launch, () => true);
  const { taskId } = JSON.parse(launched.content);
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.sessions, "test", taskId).view.activeTurnId).toBeTruthy());
  const child = f.sdk.last();
  let deliveryId = taskId;
  if (scenario !== "multiple final blocks") {
    const sent = await f.sessions.delegation.call(id, "task_send", {
      taskId, requestId: "steer", message: "Focus the review.", delivery: "steer",
    }, () => true);
    expect(sent.isError).toBe(false);
    ({ deliveryId } = JSON.parse(sent.content));
    await vi.waitFor(() => expect(child.inputs).toHaveLength(2));
  }
  const last = child.inputs.at(-1)!;
  child.emit(assistant("progress", text("Progress only"), { user_message_uuid: last.uuid }));
  const reply = assistant("native-final", scenario === "multiple final blocks"
    ? [...text("First finding"), ...text("Second finding")] : text("Final answer"), { user_message_uuid: last.uuid });
  if (scenario !== "a delivered follow-up without a final answer")
    child.emit({ ...reply, message: { ...reply.message, stop_reason: "end_turn" } });
  await f.close();
  const restarted = setup(cwd, db);
  if (scenario === "unlogged steer") {
    restarted.store.db.prepare("DELETE FROM items WHERE session_id = ? AND item_id = ?").run(taskId, last.uuid!);
    const nativeId = restarted.repos.sessions.getSession(taskId)!.nativeId!;
    delete f.sdk.transcripts.get(nativeId)!.find(message => message.uuid === last.uuid)!.priority;
    restarted.repos.queue.updateQueueItem(taskId, { state: "dispatched", turnId: null });
  }
  restarted.repos.queue.updateQueueItem(deliveryId, { state: "dispatched", turnId: null });
  vi.spyOn(restarted.claude.history, "read").mockImplementation(f.claude.history.read.bind(f.claude));
  await sessionOpsRestart.recoverTeamQueue(restarted.sessions, false);
  expect(restarted.repos.queue.getQueueItem(deliveryId)).toMatchObject({ state: "done", turnId: child.inputs[0]!.uuid });
  if (scenario === "a delivered follow-up without a final answer") return;
  expect(restarted.repos.queue.getQueueItem(taskId)?.state).toBe("done");
  expect(restarted.repos.items.listItems(id).filter(item => isResult(item, taskId)))
    .toEqual([expect.objectContaining({ level: "info", text: expect.stringMatching(
      scenario === "multiple final blocks" ? /First finding\s+Second finding$/ : /^Final answer$/,
    ) })]);
});

it("marks the recovered Codex steer done and returns the completed follow-up receipt on retry", async () => {
  const cwd = folder(), db = join(cwd, "steered-codex.sqlite");
  const f = setup(cwd, db);
  vi.spyOn(f.codex, "catalog").mockResolvedValue(catalog("gpt-test"));
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "claude", settings("default"), { input: text("Delegate."), workspace: "local" });
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.sessions, "test", id).view.activeTurnId).toBeTruthy());
  const launched = await f.sessions.delegation.call(id, "delegate_task", { ...launch, cli: "codex" }, () => true);
  const { taskId } = JSON.parse(launched.content);
  await vi.waitFor(() => expect(f.repos.queue.getQueueItem(taskId)?.state).toBe("done"));
  const start = f.rpc.calls("turn/start").at(-1);
  f.rpc.on("turn/steer", p => ({ turnId: p.expectedTurnId }));
  const args = { taskId, requestId: "steer", message: "Focus the review.", delivery: "steer" };
  const sent = await f.sessions.delegation.call(id, "task_send", args, () => true);
  const { deliveryId } = JSON.parse(sent.content);
  await vi.waitFor(() => expect(f.rpc.calls("turn/steer")).toHaveLength(1));
  f.repos.queue.updateQueueItem(deliveryId, { state: "dispatched", turnId: null });
  const steer = f.rpc.calls("turn/steer")[0];
  await f.close();
  const restarted = setup(cwd, db);
  const historyTurn = turn(steer.expectedTurnId, "completed", { items: [
    userMessage(start), userMessage(steer),
    { type: "agentMessage", id: "progress", text: "Still looking", phase: "commentary" },
    { type: "agentMessage", id: "final", text: "Final Codex answer", phase: "final_answer" },
  ] });
  restarted.rpc.rollout(cwd, () => [historyTurn]);
  restarted.queue.waitForRecovery();
  await sessionOpsRestart.recoverTeamQueue(restarted.sessions, false);
  const notices = restarted.repos.items.listItems(id).filter(item => isResult(item, taskId));
  expect(notices).toHaveLength(1);
  expect(restarted.repos.queue.getQueueItem(deliveryId)?.state).toBe("done");
  expect(notices[0]).toMatchObject({ text: expect.stringMatching(/^Final Codex answer$/) });
  await sessionOpsInput.send(restarted.sessions, id, text("Check the follow-up receipt."));
  const retry = await restarted.sessions.delegation.call(id, "task_send", args, () => true);
  expect(JSON.parse(retry.content)).toMatchObject({ deliveryId, status: "done" });
});

it("gates delegation on both existing transports while keeping guide and team tools", async () => {
  const f = await delegatedFixture();
  const claude = await f.parent();
  const codex = await f.parent("codex");
  await f.client.request("settings.set", { integrations: { delegation: false } });
  for (const { tools } of [codex, claude]) {
    expect((await tools.listTools()).tools.map(t => t.name)).toEqual(expect.arrayContaining(["terret_guide", "propose_team", "delegate_task"]));
    for (const name of ["terret_guide", "propose_team"])
      expect(await tools.callTool({ name, arguments: {} })).toHaveProperty("content");
    for (const [name, args] of [["delegate_task", launch], ["task_status", { taskId: "child" }],
      ["task_send", { taskId: "child", requestId: "send", message: "Retry" }], ["task_cancel", { taskId: "child", requestId: "cancel" }]] as const) {
      expect((await tools.callTool({ name, arguments: args })).isError).toBe(true);
    }
  }
  await f.client.request("settings.set", { integrations: { delegation: true } });
  for (const { tools } of [claude, codex])
    expect((await tools.listTools()).tools.map(t => t.name)).toContain("task_send");
});

it.each(["claude", "codex"] as const)("keeps tools and rules off until a %s chat reopens", async cli => {
  const f = await delegatedFixture();
  await f.client.request("settings.set", { integrations: { delegation: false } });
  const parent = await f.parent(cli);
  await f.client.request("settings.set", { integrations: { delegation: true } });
  expect((await parent.tools.listTools()).tools.map(t => t.name)).not.toContain("delegate_task");
  expect(cli === "claude" ? JSON.stringify(f.sdk.last().options.systemPrompt) : JSON.stringify(f.rpc.calls("turn/start")[0].additionalContext))
    .not.toContain(delegationRules.split("\n")[0]);
  const next = await f.parent(cli);
  expect((await next.tools.listTools()).tools.map(t => t.name)).toContain("delegate_task");
  expect(cli === "claude" ? JSON.stringify(f.sdk.last().options.systemPrompt) : JSON.stringify(f.rpc.calls("turn/start").at(-1).additionalContext))
    .toContain(delegationRules.split("\n")[0]);
});

it("rechecks the parent's current Plan mode at queued dispatch", async () => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  const parentQuery = f.sdk.last();
  const { taskId } = await call(parent.tools, "delegate_task", { ...launch, cli: "codex" });
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  await call(parent.tools, "task_send", { taskId, requestId: "queued", message: "Follow up." });
  f.finishClaude(parentQuery);
  await vi.waitFor(() => expect(f.view(parent.id).activeTurnId).toBeNull());
  await sessionOpsConfig.updateSettings(f.server.sessions, parent.id, { planMode: true });
  f.finishCodex();
  await vi.waitFor(() => expect(f.view(parent.id).items).toEqual(expect.arrayContaining([
    expect.objectContaining({ delegatedSessionId: taskId, text: expect.stringContaining("exceed") }),
  ])));
  expect(f.rpc.calls("turn/start")).toHaveLength(1);
});

it("drops a composer interrupt-and-send created before subtree Stop", async () => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  const { taskId } = await call(parent.tools, "delegate_task", launch);
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  const paused = deferred<undefined>();
  const child = f.sdk.last();
  vi.spyOn(child, "interrupt").mockImplementationOnce(() => paused.promise);
  const send = sessionOpsInput.send(f.server.sessions, taskId, text("Already submitted."), "interrupt-and-send");
  await vi.waitFor(() => expect(child.interrupt).toHaveBeenCalledTimes(1));
  const stop = interruptSession(f.server.sessions, parent.id);
  await new Promise(resolve => setImmediate(resolve));
  paused.resolve(undefined);
  await Promise.all([send, stop]);
  expect(f.sdk.queries.flatMap(q => q.inputs).map(input => JSON.stringify(input.message.content)).join()).not.toContain("Already submitted.");
  expect(f.view(taskId).activeTurnId).toBeNull();
});

it("blocks a child PR review submitted before Stop during validation", async () => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  const { taskId } = await call(parent.tools, "delegate_task", launch);
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  const child = f.sdk.last();
  f.finishClaude(child);
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeNull());
  const validating = deferred(), validated = deferred<HarnessCatalog>();
  const repository = "https://github.com/Org/Repo";
  f.claudeCatalog.mockImplementationOnce(() => { validating.resolve(); return validated.promise; });
  vi.spyOn(repositories, "pullRequestRepository").mockResolvedValue(repository);
  const review = sessionReview.review(f.server.sessions, taskId, { harness: "claude", effort: "low", target: {
    type: "pullRequest", repository, number: 42, fix: false, comment: false,
  } });
  const settled = review.catch(err => err);
  await validating.promise;
  await interruptSession(f.server.sessions, parent.id);
  validated.resolve({ ...catalog("claude-test"), prReview: { repository, fix: true, comment: true } });
  await expect(settled).resolves.toBeInstanceOf(Error);
  expect(child.inputs).toHaveLength(1);
  expect(f.view(taskId).activeTurnId).toBeNull();
});

it("drops a scheduled prompt stopped while its folder is being checked", async () => {
  const f = setup();
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "claude", settings("default"));
  await sessionOpsRemoval.archive(f.sessions, id, true);
  await sessionOpsRemoval.archive(f.sessions, id, false);
  const validating = deferred(), validated = deferred();
  vi.spyOn(projects, "requireAddedFolder").mockImplementationOnce(() => { validating.resolve(); return validated.promise; });
  const recorded = vi.fn();
  const run = sessionOpsScheduling.sendScheduled(f.sessions, id, "Scheduled prompt", new AbortController().signal, () => undefined, recorded);
  await validating.promise;
  await interruptSession(f.sessions, id);
  validated.resolve();
  await expect(run).resolves.toBe("The chat was stopped.");
  expect(recorded).not.toHaveBeenCalled();
  expect(f.sdk.queries.flatMap(query => query.inputs)).toHaveLength(0);
});

it("repeated Stop and task_cancel share a pending subtree settlement", async () => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  const { taskId } = await call(parent.tools, "delegate_task", launch);
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  const child = f.sdk.last();
  const paused = deferred<undefined>();
  child.interruptReceipt = paused.promise;
  const args = { taskId, requestId: "cancel" };
  const first = call(parent.tools, "task_cancel", args);
  await vi.waitFor(() => expect(child.calls.some(c => c.method === "interrupt")).toBe(true));
  const settled: string[] = [];
  const repeat = call(parent.tools, "task_cancel", args).then(() => settled.push("cancel"));
  const stop = interruptSession(f.server.sessions, taskId).then(() => settled.push("stop"));
  try {
    await vi.waitFor(() => expect(settled).not.toEqual([]), { timeout: 150 }).catch(() => {});
    expect(settled).toEqual([]);
  } finally {
    paused.resolve(undefined);
    await Promise.all([first, repeat, stop]);
  }
  expect(f.view(taskId).activeTurnId).toBeNull();
});

it("reserves the running-child limit before probing and enforces depth at the child", async () => {
  const f = await delegatedFixture();
  await f.client.request("settings.set", { integrations: { delegationChildren: 1, delegationDepth: 1 } });
  const parent = await f.parent();
  let release!: (catalog: HarnessCatalog) => void;
  f.claudeCatalog.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const first = call(parent.tools, "delegate_task", launch);
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  await expect(call(parent.tools, "delegate_task", { ...launch, requestId: "other" })).rejects.toThrow(/running-child limit\.$/);
  release(catalog("claude-test"));
  const child = await first;
  await vi.waitFor(() => expect(f.view(child.taskId).activeTurnId).toBeTruthy());
  const tools = await f.claudeTools();
  await expect(call(tools, "delegate_task", launch)).rejects.toThrow(/depth limit\.$/);
});

it("reserves an available running-child slot before resuming an idle child", async () => {
  const f = await delegatedFixture();
  await f.client.request("settings.set", { integrations: { delegationChildren: 1 } });
  const parent = await f.parent();
  const first = await call(parent.tools, "delegate_task", launch);
  await vi.waitFor(() => expect(f.view(first.taskId).activeTurnId).toBeTruthy());
  f.finishClaude(f.sdk.last());
  await vi.waitFor(() => expect(f.view(first.taskId).activeTurnId).toBeNull());
  const second = await call(parent.tools, "delegate_task", { ...launch, requestId: "second" });
  await vi.waitFor(() => expect(f.view(second.taskId).activeTurnId).toBeTruthy());
  await expect(call(parent.tools, "task_send", { taskId: first.taskId, requestId: "retry-first", message: "Follow up" }))
    .rejects.toThrow(/running-child limit\.$/);
});

it("stops descendants, drops their follow-ups and suppresses late wakes after Stop", async () => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  const parentQuery = f.sdk.last();
  const child = await call(parent.tools, "delegate_task", launch);
  await vi.waitFor(() => expect(f.view(child.taskId).activeTurnId).toBeTruthy());
  const childQuery = f.sdk.last(), childTools = await f.claudeTools(childQuery);
  const grandchild = await call(childTools, "delegate_task", { ...launch, title: "Nested helper" });
  await vi.waitFor(() => expect(f.view(grandchild.taskId).activeTurnId).toBeTruthy());
  const grandchildQuery = f.sdk.last();
  await call(parent.tools, "task_send", { taskId: child.taskId, requestId: "queued", message: "This must be dropped." });
  await expect(f.client.request("session.archive", { sessionId: parent.id })).rejects.toThrow(/Stop the running delegated chats/);
  let answer!: () => void;
  grandchildQuery.interruptReceipt = new Promise(resolve => { answer = () => resolve(undefined); });
  const stop = f.client.request("session.interrupt", { sessionId: parent.id });
  await vi.waitFor(() => expect(grandchildQuery.calls.some(c => c.method === "interrupt")).toBe(true));
  f.finishClaude(grandchildQuery, "Late result");
  answer();
  await stop;
  expect(grandchildQuery.closed && childQuery.closed).toBe(true);
  expect(parentQuery.inputs).toHaveLength(1);
  expect(childQuery.inputs).toHaveLength(1);
  expect(f.view(child.taskId).items.some(i => i.kind === "notice" && i.text.includes("Late result"))).toBe(false);
  await f.client.request("session.archive", { sessionId: parent.id });
});

it("stops every delegated subtree and preserves the parent's turn and queue", async () => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  const parentQuery = f.sdk.last();
  const { taskId } = await call(parent.tools, "delegate_task", launch);
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  const childTools = await f.claudeTools();
  const nested = await call(childTools, "delegate_task", launch);
  const sibling = await call(parent.tools, "delegate_task", { ...launch, requestId: "sibling", cli: "codex" });
  await vi.waitFor(() => {
    expect(f.view(nested.taskId).activeTurnId).toBeTruthy();
    expect(f.view(sibling.taskId).activeTurnId).toBeTruthy();
  });
  await f.client.request("session.send", { sessionId: parent.id, input: text("Keep my queued message.") });
  await f.client.request("session.stopDelegatedChildren", { sessionId: parent.id });
  for (const id of [taskId, nested.taskId, sibling.taskId]) expect(f.view(id).activeTurnId).toBeNull();
  expect(f.view(parent.id).activeTurnId).toBe(parent.turnId);
  expect(parentQuery.calls.filter(call => call.method === "interrupt")).toHaveLength(0);
  expect(await f.client.request("session.queue.list", { sessionId: parent.id }))
    .toEqual([expect.objectContaining({ input: text("Keep my queued message.") })]);
});

it.each(["task_cancel", "Stop"] as const)("%s lets a later child review report to its parent", async action => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  const { taskId } = await call(parent.tools, "delegate_task", launch);
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  const args = { taskId, requestId: "cancel" };
  if (action === "task_cancel") await call(parent.tools, action, args);
  else await f.client.request("session.interrupt", { sessionId: taskId });
  const repository = "https://github.com/Org/Repo";
  f.claudeCatalog.mockResolvedValue({ ...catalog("claude-test"), prReview: { repository, fix: true, comment: true } });
  vi.spyOn(repositories, "pullRequestRepository").mockResolvedValue(repository);
  await sessionReview.review(f.server.sessions, taskId, { harness: "claude", effort: "low", target: {
    type: "pullRequest", repository, number: 42, fix: false, comment: false,
  } });
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  const reviewTurn = f.view(taskId).activeTurnId;
  if (action === "task_cancel") await call(parent.tools, action, args);
  expect(f.view(taskId).activeTurnId).toBe(reviewTurn);
  f.finishClaude(f.sdk.last(), "Findings from the new review");
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeNull());
  expect(f.view(parent.id).items).toEqual(expect.arrayContaining([
    expect.objectContaining({ delegatedSessionId: taskId, text: expect.stringContaining("Findings from the new review") }),
  ]));
});

it("routes a child's approval through both chats and deduplicates its attention notice", async () => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  const child = await call(parent.tools, "delegate_task", launch);
  await vi.waitFor(() => expect(f.view(child.taskId).activeTurnId).toBeTruthy());
  const query = f.sdk.last();
  const answer = query.options.canUseTool!("Bash", { command: "git status" }, {
    toolUseID: "child-tool", signal: new AbortController().signal,
  } as never);
  const snapshot = () => f.client.request("session.subscribe", { sessionId: child.taskId });
  await vi.waitFor(async () => {
    const { summary, view } = await snapshot();
    expect(summary.delegationRequests).toEqual(view.requests);
    expect(view.requests).toHaveLength(1);
    expect(f.view(parent.id).items.filter(i => i.kind === "notice" && isResult(i, child.taskId))).toEqual([
      expect.objectContaining({ delegationOutcome: "needs-input", text: "Waiting for your approval." })]);
  });
  // The user answers in Terret, so the parent agent isn't woken to say so (live finding).
  expect(f.server.sessions.repos.queue.queuedItems(parent.id).filter(row => row.delegated)).toEqual([]);
  const { view } = await snapshot();
  await f.client.request("session.respond", { sessionId: child.taskId, requestId: view.requests[0]!.id, response: { kind: "decision", decision: "deny" } });
  await expect(answer).resolves.toMatchObject({ behavior: "deny" });
  await vi.waitFor(async () => expect((await snapshot()).summary.delegationRequests).toBeUndefined());
  const work = await f.client.request("activeWork.list", {});
  const row = work.find(item => item.sessionId === child.taskId);
  expect(row).toMatchObject({ kind: "subagent", attach: true, stop: true });
  expect(await f.client.request("activeWork.attach", { id: row!.id, selection: row!.selection })).toEqual({ sessionId: child.taskId });
});

it("uses Codex steer and interrupt-and-send once each across retrying tool calls", async () => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  const { taskId } = await call(parent.tools, "delegate_task", { ...launch, cli: "codex" });
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  const started = f.view(taskId).activeTurnId;
  for (const delivery of ["steer", "interrupt"] as const) {
    const args = { taskId, requestId: delivery, message: `Testing ${delivery}`, delivery };
    await Promise.all([call(parent.tools, "task_send", args), call(parent.tools, "task_send", args)]);
    const method = delivery === "steer" ? "turn/steer" : "turn/interrupt";
    await vi.waitFor(() => expect(f.rpc.calls(method)).toHaveLength(1));
    expect(f.rpc.calls(method)[0][delivery === "steer" ? "expectedTurnId" : "turnId"]).toBe(started);
  }
  await vi.waitFor(() => expect(f.rpc.calls("turn/start")).toHaveLength(2));
  expect(f.rpc.calls("turn/start").at(-1).input[0].text).toBe("Testing interrupt");
});

it.each(["claude", "codex"] as const)("dispatches the %s delegated replacement ahead of older queued work", async cli => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  const { taskId } = await call(parent.tools, "delegate_task", { ...launch, cli });
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  const child = f.sdk.last();
  await call(parent.tools, "task_send", { taskId, requestId: "older", message: "A. Older queued message." });
  await call(parent.tools, "task_send", { taskId, requestId: "replace", message: "B. Replacement.", delivery: "interrupt" });
  if (cli === "claude") {
    await vi.waitFor(() => expect(child.calls.filter(call => call.method === "interrupt")).toHaveLength(1));
    child.emit(result());
  }
  const messages = () => cli === "claude" ? child.inputs.map(input =>
    (input.message.content as { text: string }[])[0]!.text) : f.rpc.calls("turn/start").map(start => start.input[0].text);
  await vi.waitFor(() => expect(messages()).toHaveLength(2));
  expect(messages()[1]).toBe("B. Replacement.");
  expect(f.view(parent.id).items).toContainEqual(expect.objectContaining({ delegatedSessionId: taskId,
    text: expect.stringMatching(/superseded/i) }));
  if (cli === "claude") f.finishClaude(child);
  else f.finishCodex();
  await vi.waitFor(() => expect(messages()).toHaveLength(3));
  expect(messages()[2]).toBe("A. Older queued message.");
});

it("refuses a model the adapter did not report before starting a new CLI", async () => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  await expect(call(parent.tools, "delegate_task", { ...launch, cli: "codex", model: "unavailable" })).rejects.toThrow(/model or effort is unavailable/);
  expect(f.createCodex).not.toHaveBeenCalled();
});

it("keeps one rate-limit result and the CLI's reset time in Active work", async () => {
  const harness = new FakeHarness("claude");
  vi.spyOn(harness, "catalog").mockResolvedValue(catalog("fake-1"));
  const server = new TerretServer({ dataDir: folder(), harnesses: [harness] });
  await server.start();
  onTestFinished(() => server.stop());
  const project = projects.addProject(server.sessions, folder());
  const parent = await sessionOpsCreation.create(server.sessions, project.id, "claude", { mode: "default", model: "fake-1" }, { input: text("hang"), workspace: "local" });
  const answer = await server.sessions.delegation.call(parent.id, "delegate_task", { ...launch, task: "hang" }, () => true);
  expect(answer.isError).toBe(false);
  const { taskId } = JSON.parse(answer.content);
  const snapshot = (id: string) => sessionOpsTranscript.subscribe(server.sessions, "test", id);
  await vi.waitFor(() => expect(snapshot(taskId).view.activeTurnId).toBeTruthy());
  const child = harness.sessions[1]!;
  const resetAt = Date.now() + 100_000;
  const finished = { type: "turn.completed", turnId: snapshot(taskId).view.activeTurnId!, activeRoot: true,
    outcome: "failed", rateLimitResetAt: resetAt, error: "Usage limit reached", durationMs: 2 } as const;
  child.channel.push(finished);
  child.channel.push(finished);
  child.channel.push({ type: "session.status", status: "idle" });
  await vi.waitFor(() => expect(snapshot(taskId).summary.rateLimitResetAt).toBe(resetAt));
  expect(activeDelegates(server.sessions)).toEqual([expect.objectContaining({ working: false, reset: resetAt })]);
  const notes = snapshot(parent.id).view.items.filter(i => i.kind === "notice" && isResult(i, taskId));
  expect(notes).toEqual([expect.objectContaining({ text: expect.stringContaining(new Date(resetAt).toISOString()) })]);
  await server.stop();
});

it("keeps a Stop recorded during launch preparation from creating a child", async () => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  let release!: (catalog: HarnessCatalog) => void;
  f.claudeCatalog.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const pending = call(parent.tools, "delegate_task", launch);
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  await f.client.request("session.interrupt", { sessionId: parent.id });
  release(catalog("claude-test"));
  expect((await pending).status).toBe("stopped");
  expect(await f.client.request("session.list")).toHaveLength(1);
});

it("drops a result wake that was already queued before the parent stopped", async () => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  Object.assign(f.claude, { capabilities: { ...f.claude.capabilities, steer: false } });
  const parentQuery = f.sdk.last();
  const { taskId } = await call(parent.tools, "delegate_task", launch);
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  f.finishClaude(f.sdk.last(), "Ready before Stop");
  await vi.waitFor(() => expect(f.server.sessions.repos.queue.queuedItems(parent.id)).toHaveLength(1));
  await f.client.request("session.interrupt", { sessionId: parent.id });
  await f.client.request("session.send", { sessionId: parent.id, input: text("Continue without children.") });
  const resumed = f.sdk.last();
  await vi.waitFor(() => expect(resumed.inputs).toHaveLength(1));
  expect(JSON.stringify(resumed.inputs[0]?.message.content)).toContain("Continue without children.");
  expect(JSON.stringify(resumed.inputs[0]?.message.content)).not.toContain("Ready before Stop");
  expect(parentQuery.inputs).toHaveLength(1);
});

it("refuses the parent's new working folder before probing or launching a delegate", async () => {
  const harness = new FakeHarness("claude");
  const checkCatalog = vi.spyOn(harness, "catalog").mockResolvedValue(catalog("fake-1"));
  const server = new TerretServer({ dataDir: folder(), harnesses: [harness] });
  await server.start();
  onTestFinished(() => server.stop());
  const project = projects.addProject(server.sessions, folder());
  const session = await sessionOpsCreation.create(server.sessions, project.id, "claude", { mode: "default", model: "fake-1" }, { input: text("hang"), workspace: "local" });
  const query = harness.sessions[0]!;
  const outside = folder();
  query.channel.push({ type: "session.ready", nativeId: query.nativeId, settings: query.settings(), cwd: outside });
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(server.sessions, "test", session.id).summary.cwd).toBe(outside));
  const count = checkCatalog.mock.calls.length;
  const result = await server.sessions.delegation.call(session.id, "delegate_task", launch, () => true);
  expect(result).toMatchObject({ isError: true, content: expect.stringContaining("Trust and add") });
  expect(checkCatalog).toHaveBeenCalledTimes(count);
  expect(harness.sessions).toHaveLength(1);
});

it("starts worktrees from the parent's commit, names children before delete, and keeps their files", async () => {
  const f = await delegatedFixture();
  const cwd = f.project.path;
  await git(cwd, ["init", "-q"]);
  writeFileSync(join(cwd, "readme.txt"), "Committed");
  await git(cwd, ["add", "."]);
  await git(cwd, ["commit", "-qm", "Base"]);
  writeFileSync(join(cwd, "local.txt"), "Uncommitted");
  const parent = await f.parent();
  const child = await call(parent.tools, "delegate_task", { ...launch, isolation: "worktree" });
  const [session] = (await f.client.request("session.list")).filter(row => row.id === child.taskId);
  expect(session?.worktree).toBeTruthy();
  expect(existsSync(join(session!.cwd, "readme.txt"))).toBe(true);
  expect(existsSync(join(session!.cwd, "local.txt"))).toBe(false);
  await vi.waitFor(() => expect(f.sdk.last().inputs[0]?.message.content).toEqual(expect.arrayContaining([
    expect.objectContaining({ text: expect.stringContaining("omits uncommitted changes") }),
  ])), { timeout: 5000 });
  await expect(f.client.request("session.delete", { sessionId: parent.id })).rejects.toThrow("Review helper");
  await f.client.request("session.delete", { sessionId: parent.id, confirmedDelegates: [child.taskId], removeWorktree: false });
  expect(await f.client.request("session.list", { includeArchived: true })).toEqual([]);
  expect(existsSync(session!.cwd)).toBe(true);
});

it("exposes the shared instructions, guide and sub-toggles independently", async () => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  expect(f.sdk.last().options.systemPrompt).toMatchObject({ append: expect.stringContaining(delegationRules) });
  expect((await parent.tools.callTool({ name: "terret_guide", arguments: { topic: "delegation" } })).content)
    .toEqual([expect.objectContaining({ text: expect.stringContaining("Use delegate_task") })]);
  await f.client.request("settings.set", { integrations: { delegation: false } });
  expect((await parent.tools.listTools()).tools.map(t => t.name)).toContain("delegate_task");
  const codex = await f.parent("codex");
  expect((await codex.tools.listTools()).tools.map(t => t.name)).toEqual(["terret_guide", "propose_team", "read_memory", "save_memory", "forget_memory", "search_chats", "read_chat", "report_fixes"]);
  await f.client.request("settings.set", { integrations: { agentTeams: false, delegation: true } });
  const solo = await f.parent();
  expect((await solo.tools.listTools()).tools.map(t => t.name).sort()).toEqual(
    ["terret_guide", "delegate_task", "task_status", "task_send", "task_cancel", "read_memory", "save_memory", "forget_memory", "search_chats", "read_chat", "report_fixes"].sort());
});

it.each([false, true])("keeps the queued result on restart and wakes only when continuation is %s", async continueAfterRestart => {
  const cwd = folder(), db = join(cwd, "delegation.sqlite");
  const f = setup(cwd, db);
  Object.assign(f.claude, { capabilities: { ...f.claude.capabilities, steer: false } });
  vi.spyOn(f.claude, "catalog").mockResolvedValue(catalog("claude-test"));
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "claude", settings("default"), { input: text("Delegate."), workspace: "local" });
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.sessions, "test", id).view.activeTurnId).toBeTruthy());
  const reply = await f.sessions.delegation.call(id, "delegate_task", launch, () => true);
  expect(reply.isError).toBe(false);
  const childId = JSON.parse(reply.content).taskId;
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.sessions, "test", childId).view.activeTurnId).toBeTruthy());
  const query = f.sdk.last();
  query.emit(assistant("child-finish", text("Result before restart"), { user_message_uuid: query.inputs[0]!.uuid }), result());
  await vi.waitFor(() => expect(f.repos.delegation.hasWake(id)).toBe(true));
  await f.close();
  const restarted = setup(cwd, db);
  vi.spyOn(restarted.claude.history, "read").mockImplementation(f.claude.history.read.bind(f.claude));
  vi.mocked(restarted.claude.probe).mockResolvedValue({
    installed: true, version: "2.1.336", team: { capable: true }, path: null, auth: { state: "signed-in", account: null, detail: null }, error: null,
  });
  restarted.queue.waitForRecovery();
  await sessionOpsRestart.recoverTeamQueue(restarted.sessions, continueAfterRestart);
  expect(restarted.repos.items.listItems(id).filter(item => isResult(item, childId))).toHaveLength(1);
  if (continueAfterRestart) await vi.waitFor(() => expect(restarted.sdk.last().inputs.some(prompt =>
    JSON.stringify(prompt.message.content).includes("Delegated chat"))).toBe(true));
  else expect(restarted.sdk.queries).toHaveLength(0);
  expect(restarted.repos.queue.getQueueItem(childId)?.state).toBe("done");
});

it.each([false, true])("reconciles an ambiguous dispatch only when history contains its prompt (%s)", async hasNativeResult => {
  const cwd = folder(), db = join(cwd, "dispatched.sqlite");
  const f = setup(cwd, db);
  vi.spyOn(f.claude, "catalog").mockResolvedValue(catalog("claude-test"));
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "claude", settings("default"), { input: text("Delegate."), workspace: "local" });
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.sessions, "test", id).view.activeTurnId).toBeTruthy());
  const reply = await f.sessions.delegation.call(id, "delegate_task", launch, () => true);
  const childId = JSON.parse(reply.content).taskId;
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.sessions, "test", childId).view.activeTurnId).toBeTruthy());
  const q = f.sdk.last(), promptId = q.inputs[0]!.uuid!;
  const nativeId = f.repos.sessions.getSession(childId)!.nativeId!;
  if (hasNativeResult) {
    const finished = assistant("native-only-result", text("Saved native result"), { user_message_uuid: promptId });
    q.emit({ ...finished, message: { ...finished.message, stop_reason: "end_turn" } });
  } else {
    const unrelated = crypto.randomUUID();
    const finished = assistant("unrelated-result", text("An earlier answer"));
    f.sdk.transcripts.set(nativeId, [
      { ...q.inputs[0]!, uuid: unrelated }, { ...finished, type: "assistant", message: { ...finished.message, stop_reason: "end_turn" } },
    ]);
  }
  // Crash window between dispatch and receipt. A restart cannot tell if the provider got the prompt.
  f.repos.queue.updateQueueItem(childId, { state: "dispatched", turnId: null });
  await f.close();
  const restarted = setup(cwd, db);
  const reader = new ClaudeHarness({ log: () => {} }, { getSessionMessages: f.sdk.getSessionMessages });
  vi.spyOn(restarted.claude.history, "read").mockImplementation(reader.history.read.bind(reader));
  restarted.queue.waitForRecovery();
  await sessionOpsRestart.recoverTeamQueue(restarted.sessions, false);
  expect(restarted.repos.queue.getQueueItem(childId)?.state).toBe(hasNativeResult ? "done" : "dispatched");
  expect(restarted.sdk.queries).toHaveLength(0);
  const notices = restarted.repos.items.listItems(id).filter(item => isResult(item, childId));
  expect(notices).toEqual(hasNativeResult ? [expect.objectContaining({ text: expect.stringContaining("Saved native result") })] : []);
});

it.each([
  ["recovers a finished child PR review without starting a ghost turn", "finished"],
  ["keeps an unreadable child review pending and retries when the chat opens", "unreadable"],
  ["keeps a finished Claude review pending across an empty history read", "empty"],
  ["recovers a completed Claude review from a slash-command wrapper", "wrapper"],
  ["recovers a child continuation result after a second restart", "resumed"],
  ["keeps a continuation result pending after an empty second restart", "resumed-empty"],
] as const)("%s", async (_name, scenario) => {
  const cwd = folder(), db = join(cwd, "review.sqlite");
  const f = setup(cwd, db);
  const repository = "https://github.com/Org/Repo";
  vi.spyOn(f.claude, "catalog").mockResolvedValue({ ...catalog("claude-test"), prReview: { repository, fix: true, comment: true } });
  vi.spyOn(repositories, "pullRequestRepository").mockResolvedValue(repository);
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "claude", settings("default"), { input: text("Delegate."), workspace: "local" });
  const parent = f.sdk.last();
  const launched = await f.sessions.delegation.call(id, "delegate_task", launch, () => true);
  expect(launched.isError).toBe(false);
  const { taskId } = JSON.parse(launched.content);
  const view = () => sessionOpsTranscript.subscribe(f.sessions, "test", taskId).view;
  await vi.waitFor(() => expect(view().activeTurnId).toBeTruthy(), { timeout: 5000 });
  f.finish(f.sdk.last().inputs[0]!.uuid!);
  await vi.waitFor(() => expect(view().activeTurnId).toBeNull());
  parent.emit(result());
  await vi.waitFor(() => expect(parent.inputs).toHaveLength(2));
  parent.emit(result());
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.sessions, "test", id).view.activeTurnId).toBeNull());
  await sessionReview.review(f.sessions, taskId, { harness: "claude", effort: "low", target: {
    type: "pullRequest", repository, number: 42, fix: false, comment: false,
  } });
  const reviewTurn = view().activeTurnId!;
  expect(reviewTurn).toBeTruthy();
  expect(f.repos.queue.queueItemForMessage(taskId, reviewTurn)).toBeUndefined();
  const nativeId = f.repos.sessions.getSession(taskId)!.nativeId!;
  const saveFindings = (runtime: typeof f, turnId: string) => {
    const answer = assistant("native-only-review", text("Saved PR findings"), { user_message_uuid: turnId });
    runtime.sdk.transcripts.get(nativeId)!.push({ ...answer, type: "assistant", message: { ...answer.message, stop_reason: "end_turn" } });
  };
  if (scenario === "wrapper") {
    const prompt = f.sdk.transcripts.get(nativeId)!.find(message => message.uuid === reviewTurn)!;
    prompt.message = { content: "<command-name>/code-review</command-name>" };
    f.store.db.prepare("DELETE FROM items WHERE session_id = ? AND item_id = ?").run(taskId, reviewTurn);
  }
  if (!scenario.startsWith("resumed")) saveFindings(f, reviewTurn);
  if (scenario === "wrapper") {
    const unrelated = assistant("unrelated-command", text("Unrelated command output"));
    f.sdk.transcripts.get(nativeId)!.push(
      { type: "user", uuid: crypto.randomUUID(), parent_tool_use_id: null, message: { content: "<command-name>/other</command-name>" } },
      { ...unrelated, type: "assistant", message: { ...unrelated.message, stop_reason: "end_turn" } },
    );
  }
  await f.close();
  const restarted = setup(cwd, db);
  const read = vi.spyOn(restarted.claude.history, "read").mockImplementation(f.claude.history.read.bind(f.claude));
  if (scenario === "unreadable") read.mockRejectedValueOnce(new Error("Native history is temporarily unavailable"));
  if (scenario === "empty") read.mockResolvedValueOnce({ items: [] });
  const probe = await restarted.claude.probe();
  vi.mocked(restarted.claude.probe).mockResolvedValue({ ...probe, auth: { ...probe.auth, state: "signed-in" } });
  restarted.queue.waitForRecovery();
  await sessionOpsRestart.recoverTeamQueue(restarted.sessions, true);
  if (scenario === "unreadable" || scenario === "empty") {
    expect(restarted.repos.queue.interruptedTurns()).toContainEqual({ sessionId: taskId, turnId: reviewTurn });
    expect(restarted.repos.delegation.pendingResultTurns(taskId)).toContain(reviewTurn);
    expect(restarted.sdk.queries).toHaveLength(0);
    expect(restarted.repos.queue.queuedItems(taskId)).toHaveLength(0);
    await openSnapshot(restarted.sessions, "test", taskId);
  }
  if (scenario.startsWith("resumed")) {
    const continuation = () => restarted.sdk.queries.find(query => query.options.resume === nativeId)?.inputs[0];
    await vi.waitFor(() => expect(continuation()?.message.content).toEqual(text("Continue where you left off. The app restarted.")));
    const continuedTurn = continuation()!.uuid!;
    expect(restarted.repos.delegation.pendingResultTurns(taskId)).toContain(continuedTurn);
    saveFindings(restarted, continuedTurn);
    await restarted.close();
    const again = setup(cwd, db);
    expect(again.repos.delegation.pendingResultTurns(taskId)).toContain(continuedTurn);
    expect(again.repos.queue.interruptedTurns()).not.toContainEqual({ sessionId: taskId, turnId: continuedTurn });
    const reader = new ClaudeHarness({ log: () => {} }, { getSessionMessages: restarted.sdk.getSessionMessages });
    const readAgain = vi.spyOn(again.claude.history, "read").mockImplementation(reader.history.read.bind(reader));
    if (scenario === "resumed-empty") readAgain.mockResolvedValueOnce({ items: [] });
    await sessionOpsRestart.recoverTeamQueue(again.sessions, false);
    if (scenario === "resumed-empty") {
      expect(again.repos.delegation.pendingResultTurns(taskId)).toContain(continuedTurn);
      expect(again.sdk.queries).toHaveLength(0);
    }
    await sessionOpsRestart.recoverTeamQueue(again.sessions, false);
    expect(sessionOpsTranscript.subscribe(again.sessions, "test", id).view.items.filter(item => item.kind === "notice" && item.text.includes("Saved PR findings")))
      .toEqual([expect.objectContaining({ delegatedSessionId: taskId })]);
    expect(again.repos.items.listTurnCompletions(taskId)?.[continuedTurn]?.outcome).toBe("completed");
    expect(again.repos.delegation.pendingResultTurns(taskId)).toEqual([]);
    return;
  }
  expect(restarted.repos.items.listTurnCompletions(taskId)?.[reviewTurn]?.outcome).toBe("completed");
  expect(restarted.repos.items.listItems(id)).toEqual(expect.arrayContaining([
    expect.objectContaining({ delegatedSessionId: taskId, text: expect.stringContaining("Saved PR findings") }),
  ]));
  const parentNativeId = restarted.repos.sessions.getSession(id)!.nativeId;
  await vi.waitFor(() => expect(restarted.sdk.queries.filter(query => query.options.resume === parentNativeId)
    .flatMap(query => query.inputs.map(input => input.message.content))).toEqual(expect.arrayContaining([
    expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("Saved PR findings") })]),
  ])));
  expect(restarted.sdk.queries.filter(query => query.options.resume === nativeId).flatMap(query => query.inputs)).toEqual([]);
});

it.each(["review after cancellation", "plan"] as const)("forwards a Codex %s as the turn result", async scenario => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  const { taskId } = await call(parent.tools, "delegate_task", { ...launch, cli: "codex", planMode: scenario === "plan" });
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  const threadId = sessionOpsTranscript.subscribe(f.server.sessions, "test", taskId).summary.nativeId;
  const output = scenario === "plan" ? "# Plan\n\nCheck the README." : "The README points to the wrong script.";
  if (scenario === "review after cancellation") {
    await call(parent.tools, "task_cancel", { taskId, requestId: "cancel" });
    vi.mocked(f.codex.catalog).mockResolvedValue({ ...catalog("gpt-test"), nativeReview: true });
    f.rpc.on("review/start", () => ({ turn: turn("review"), reviewThreadId: threadId }));
    await sessionReview.review(f.server.sessions, taskId, { harness: "codex", target: { type: "uncommittedChanges" } });
    f.rpc.notify("turn/started", { threadId, turn: turn("review") });
    await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBe("review"));
  }
  const turnId = f.view(taskId).activeTurnId!;
  f.rpc.notify("item/completed", { threadId, turnId, item: scenario === "plan"
    ? { type: "plan", id: "plan", text: output }
    : { type: "exitedReviewMode", id: "review", review: output } });
  f.rpc.notify("turn/completed", { threadId, turn: turn(turnId, "completed") });
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeNull());
  expect(f.view(parent.id).items).toEqual(expect.arrayContaining([
    expect.objectContaining({ delegatedSessionId: taskId, text: expect.stringContaining(output) }),
  ]));
});

it.each(["an approval request", "a stream finalized at completion"] as const)("forwards a Codex plan from %s", async source => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  const { taskId } = await call(parent.tools, "delegate_task", { ...launch, cli: "codex", planMode: true });
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  const { summary: { nativeId: threadId }, view: { activeTurnId: turnId } } = sessionOpsTranscript.subscribe(f.server.sessions, "test", taskId);
  const plan = "# Plan\n\nVerify the README.";
  if (source === "an approval request") {
    const answer = f.rpc.request("item/plan/requestImplementation", { threadId, turnId, planContent: plan });
    await vi.waitFor(() => expect(f.view(taskId).requests).toHaveLength(1));
    await f.client.request("session.respond", { sessionId: taskId, requestId: f.view(taskId).requests[0]!.id,
      response: { kind: "decision", decision: "allow" } });
    await expect(answer).resolves.toEqual({ decision: "accept" });
  } else {
    f.rpc.notify("item/started", { threadId, turnId, item: { type: "plan", id: "streamed", text: "" } });
    f.rpc.notify("item/plan/delta", { threadId, turnId, itemId: "streamed", delta: plan });
  }
  f.rpc.notify("turn/completed", { threadId, turn: turn(turnId!, "completed") });
  await vi.waitFor(() => expect(f.view(taskId).turnCompletions?.[turnId!]?.outcome).toBe("completed"));
  expect(f.view(taskId).items).toContainEqual(expect.objectContaining({ kind: "plan", text: plan, status: "completed" }));
  expect(f.view(parent.id).items).toContainEqual(expect.objectContaining({ delegatedSessionId: taskId, text: expect.stringContaining(plan) }));
});

it.each(["claude", "codex"] as const)("delivers %s findings when a replacement interrupt is rejected", async cli => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  const { taskId } = await call(parent.tools, "delegate_task", { ...launch, cli });
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  const turnId = f.view(taskId).activeTurnId!, threadId = f.rpc.calls("turn/start").at(-1)?.threadId;
  const child = f.sdk.last();
  const reject = () => { throw new Error("Interrupt rejected"); };
  if (cli === "claude") vi.spyOn(child, "interrupt").mockImplementation(async () => reject());
  else f.rpc.on("turn/interrupt", reject);
  await call(parent.tools, "task_send", { taskId, requestId: "replace", message: "Replacement", delivery: "interrupt" });
  await vi.waitFor(() => expect(f.view(parent.id).items).toContainEqual(expect.objectContaining({
    delegatedSessionId: taskId, text: expect.stringContaining("Interrupt rejected"),
  })));
  const findings = "Original review findings";
  if (cli === "claude") f.finishClaude(child, findings);
  else f.rpc.notify("turn/completed", { threadId, turn: turn(turnId, "completed", {
    items: [{ id: "original-findings", type: "agentMessage", text: findings, phase: "final_answer" }],
  }) });
  await vi.waitFor(() => expect(f.view(taskId).turnCompletions?.[turnId]?.outcome).toBe("completed"));
  expect(f.view(taskId).items).toContainEqual(expect.objectContaining({ text: findings }));
  expect(f.view(parent.id).items).toContainEqual(expect.objectContaining({
    delegatedSessionId: taskId, text: expect.stringContaining(findings),
  }));
  expect(f.view(parent.id).items).not.toContainEqual(expect.objectContaining({
    delegatedSessionId: taskId, text: expect.stringMatching(/superseded/i),
  }));
});

it.each(["claude", "codex"] as const)("delivers %s findings when the original turn finishes before the interrupt receipt", async cli => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  const { taskId } = await call(parent.tools, "delegate_task", { ...launch, cli });
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  const turnId = f.view(taskId).activeTurnId!, child = f.sdk.last();
  const receipt = deferred<undefined>();
  const interrupt = vi.fn(() => receipt.promise);
  if (cli === "claude") vi.spyOn(child, "interrupt").mockImplementation(interrupt);
  else f.rpc.on("turn/interrupt", interrupt);
  await call(parent.tools, "task_send", { taskId, requestId: "replace", message: "Replacement", delivery: "interrupt" });
  try {
    await vi.waitFor(() => expect(interrupt).toHaveBeenCalledOnce());
    expect(f.view(parent.id).items.filter(item => isResult(item, taskId))).toEqual([]);
    const findings = "Findings before the interrupt receipt";
    if (cli === "claude") f.finishClaude(child, findings);
    else f.rpc.notify("turn/completed", { threadId: f.rpc.calls("turn/start").at(-1).threadId, turn: turn(turnId, "completed", {
      items: [{ id: "original-findings", type: "agentMessage", text: findings, phase: "final_answer" }],
    }) });
    await vi.waitFor(() => expect(f.view(parent.id).items).toContainEqual(expect.objectContaining({
      delegatedSessionId: taskId, text: expect.stringContaining(findings),
    })));
  } finally {
    receipt.resolve(undefined);
  }
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toEqual(expect.any(String)));
  expect(f.view(parent.id).items.filter(item => item.kind === "notice" && isResult(item, taskId))).toHaveLength(1);
});

it.each(["after the replacement finishes", "before the interrupt completion arrives"])("records a superseded Codex turn without waking its parent %s", async timing => {
  const cwd = folder(), db = join(cwd, "superseded.sqlite");
  const f = setup(cwd, db);
  vi.spyOn(f.codex, "catalog").mockResolvedValue(catalog("gpt-test"));
  f.rpc.on("thread/start", ({ cwd, sandbox, approvalPolicy, approvalsReviewer }) => ({
    ...threadStartResponse("child-thread", cwd), runtimeWorkspaceRoots: [cwd], sandbox: sandboxPolicyFor(sandbox),
    approvalPolicy, approvalsReviewer,
  }));
  let nextTurn = 0;
  f.rpc.on("turn/start", params => {
    const started = turn(`turn_${++nextTurn}`, "inProgress", { items: [userMessage(params)] });
    f.rpc.notify("turn/started", { threadId: params.threadId, turn: started });
    return { turn: started };
  });
  f.rpc.on("turn/interrupt", ({ threadId, turnId }) => {
    if (timing === "after the replacement finishes") f.rpc.notify("turn/completed", { threadId, turn: turn(turnId, "interrupted") });
    return {};
  });
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "claude", settings("default"), { input: text("Delegate."), workspace: "local" });
  const parent = f.sdk.last();
  const launched = await f.sessions.delegation.call(id, "delegate_task", { ...launch, cli: "codex" }, () => true);
  const { taskId } = JSON.parse(launched.content);
  const view = () => sessionOpsTranscript.subscribe(f.sessions, "test", taskId).view;
  await vi.waitFor(() => expect(view().activeTurnId).toBeTruthy(), { timeout: 5000 });
  const oldTurn = view().activeTurnId!, threadId = f.repos.sessions.getSession(taskId)!.nativeId;
  await f.sessions.delegation.call(id, "task_send", { taskId, requestId: "replace", message: "Replacement", delivery: "interrupt" }, () => true);
  const replacement = "turn_2";
  const finished = timing === "after the replacement finishes";
  await vi.waitFor(() => expect(f.rpc.calls("turn/interrupt")).toContainEqual({ threadId, turnId: oldTurn }));
  if (finished) await vi.waitFor(() => expect(view().activeTurnId).toBe(replacement));
  const oldReceipt = f.repos.delegation.pendingResultTurns(taskId).includes(oldTurn);
  const output = { type: "agentMessage" as const, id: "replacement-answer", text: "Replacement findings", phase: "final_answer" as const };
  if (finished) {
    f.rpc.notify("item/completed", { threadId, turnId: replacement, item: output });
    f.rpc.notify("turn/completed", { threadId, turn: turn(replacement, "completed") });
    parent.emit(result());
    await vi.waitFor(() => expect(parent.inputs).toHaveLength(2));
  }
  parent.emit(result());
  await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(f.sessions, "test", id).view.activeTurnId).toBeNull());
  await f.close();

  const restarted = setup(cwd, db);
  restarted.rpc.rollout(cwd, () => [turn(oldTurn, "interrupted"), ...(finished ? [turn(replacement, "completed", { items: [output] })] : [])]);
  const probe = await restarted.claude.probe();
  vi.mocked(restarted.claude.probe).mockResolvedValue({ ...probe, auth: { ...probe.auth, state: "signed-in" } });
  await sessionOpsRestart.recoverTeamQueue(restarted.sessions, true);
  expect(restarted.repos.queue.queuedItems(id)).toHaveLength(0);
  expect(restarted.sdk.queries).toHaveLength(0);
  expect(oldReceipt).toBe(false);
  expect(restarted.repos.items.listItems(id)).toContainEqual(expect.objectContaining({ delegatedSessionId: taskId,
    text: expect.stringMatching(/superseded/i) }));
});

it.each(["completed", "interrupted"] as const)("keeps an unconfirmed replacement pending across restart until Codex history shows %s", async outcome => {
  const f = setup();
  const db = join(f.project.path, "pending-replacement.sqlite");
  vi.spyOn(f.codex, "catalog").mockResolvedValue(catalog("gpt-test"));
  f.rpc.on("thread/start", ({ cwd, sandbox, approvalPolicy, approvalsReviewer }) => ({
    ...threadStartResponse("child-thread", cwd), runtimeWorkspaceRoots: [cwd], sandbox: sandboxPolicyFor(sandbox),
    approvalPolicy, approvalsReviewer,
  }));
  f.rpc.on("turn/start", params => {
    const started = turn("original-turn", "inProgress", { items: [userMessage(params)] });
    f.rpc.notify("turn/started", { threadId: params.threadId, turn: started });
    return { turn: started };
  });
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "claude", settings("default"), { input: text("Delegate."), workspace: "local" });
  const launched = await f.sessions.delegation.call(id, "delegate_task", { ...launch, cli: "codex" }, () => true);
  const { taskId } = JSON.parse(launched.content);
  const view = () => sessionOpsTranscript.subscribe(f.sessions, "test", taskId).view;
  await vi.waitFor(() => expect(view().activeTurnId).toBeTruthy(), { timeout: 5000 });
  const oldTurn = view().activeTurnId!;
  const reply = deferred<undefined>();
  f.rpc.on("turn/interrupt", () => reply.promise);
  try {
    await f.sessions.delegation.call(id, "task_send", { taskId, requestId: "replace", message: "Replacement", delivery: "interrupt" }, () => true);
    await vi.waitFor(() => expect(f.rpc.calls("turn/interrupt")).toHaveLength(1));
    // Keep the exact state a hard exit would leave, before the CLI answers.
    expect(f.repos.delegation.supersedeRequested(taskId, oldTurn)).toBe(true);
    f.store.db.prepare("VACUUM INTO ?").run(db);
  } finally {
    reply.resolve(undefined);
    await f.close();
  }

  const restarted = setup(f.project.path, db);
  let turns: ReturnType<typeof turn>[] = [];
  restarted.rpc.rollout(f.project.path, () => turns);
  const probe = await restarted.claude.probe();
  vi.mocked(restarted.claude.probe).mockResolvedValue({ ...probe, auth: { ...probe.auth, state: "signed-in" } });
  await sessionOpsRestart.recoverTeamQueue(restarted.sessions, true);
  const notices = () => sessionOpsTranscript.subscribe(restarted.sessions, "test", id).view.items
    .filter(item => item.kind === "notice" && isResult(item, taskId));
  expect(notices()).toHaveLength(0);
  expect(restarted.repos.delegation.supersedeRequested(taskId, oldTurn)).toBe(true);
  expect(restarted.repos.queue.interruptedTurn(taskId)).toBe(oldTurn);
  expect(restarted.sdk.queries).toHaveLength(0);

  const findings = "Findings from native history";
  turns = [turn(oldTurn, outcome, { items: outcome === "completed" ? [
    { id: "recovered-findings", type: "agentMessage", text: findings, phase: "final_answer" },
  ] : [] })];
  await openSnapshot(restarted.sessions, "test", taskId);
  expect(restarted.repos.delegation.pendingResultTurns(taskId)).not.toContain(oldTurn);
  expect(restarted.repos.queue.interruptedTurn(taskId)).toBeUndefined();
  expect(notices()).toEqual([expect.objectContaining({ text: expect.stringContaining(outcome === "completed" ? findings : "superseded") })]);
  if (outcome === "completed") await vi.waitFor(() => expect(restarted.sdk.last().inputs[0]?.message.content[0]).toMatchObject({
    text: expect.stringContaining(findings),
  }));
  else expect(restarted.sdk.queries).toHaveLength(0);
});

it("recovers an approved Codex plan from the reopened child transcript", async () => {
  const cwd = folder(), db = join(cwd, "approved-plan.sqlite");
  const f = setup(cwd, db);
  vi.spyOn(f.codex, "catalog").mockResolvedValue(catalog("gpt-test"));
  f.rpc.on("thread/start", ({ cwd, sandbox, approvalPolicy, approvalsReviewer }) => ({
    ...threadStartResponse("child-thread", cwd), runtimeWorkspaceRoots: [cwd], sandbox: sandboxPolicyFor(sandbox),
    approvalPolicy, approvalsReviewer,
  }));
  f.rpc.on("turn/start", params => {
    const started = turn("plan-turn", "inProgress", { items: [userMessage(params)] });
    f.rpc.notify("turn/started", { threadId: params.threadId, turn: started });
    return { turn: started };
  });
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "claude", settings("default"), { input: text("Delegate."), workspace: "local" });
  const launched = await f.sessions.delegation.call(id, "delegate_task", { ...launch, cli: "codex", planMode: true }, () => true);
  const { taskId } = JSON.parse(launched.content);
  const view = () => sessionOpsTranscript.subscribe(f.sessions, "test", taskId).view;
  await vi.waitFor(() => expect(view().activeTurnId).toBeTruthy(), { timeout: 5000 });
  const turnId = view().activeTurnId!, threadId = f.repos.sessions.getSession(taskId)!.nativeId!;
  const plan = "# Plan\n\nCheck the saved README.";
  const answer = f.rpc.request("item/plan/requestImplementation", { threadId, turnId, planContent: plan });
  await vi.waitFor(() => expect(view().requests).toHaveLength(1));
  await requests.respond(f.sessions, taskId, view().requests[0]!.id, { kind: "decision", decision: "allow" });
  await expect(answer).resolves.toEqual({ decision: "accept" });
  const prompt = userMessage(f.rpc.calls("turn/start")[0]);
  await f.close();

  const restarted = setup(cwd, db);
  restarted.rpc.rollout(cwd, () => [turn(turnId, "completed", { items: [prompt] })]);
  await sessionOpsRestart.recoverTeamQueue(restarted.sessions, false);
  expect((await openSnapshot(restarted.sessions, "test", taskId)).view.items).toContainEqual(
    expect.objectContaining({ kind: "plan", status: "completed", text: plan }));
  expect(restarted.repos.items.listItems(id)).toContainEqual(
    expect.objectContaining({ delegatedSessionId: taskId, text: expect.stringContaining(plan) }));
});

it.each(["empty", "populated"])("keeps a Codex plan through empty item frames and the %s final snapshot", async snapshot => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  const { taskId } = await call(parent.tools, "delegate_task", { ...launch, cli: "codex", planMode: true });
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  const { summary: { nativeId: threadId }, view: { activeTurnId: turnId } } = sessionOpsTranscript.subscribe(f.server.sessions, "test", taskId);
  const item = { type: "plan" as const, id: "streamed", text: "" };
  const streamed = "# Plan\n\nRead the README.";
  const final = snapshot === "empty" ? streamed : "# Plan\n\nRead the README and check its links.";
  const scope = { threadId, turnId };
  f.rpc.notify("item/started", { ...scope, item });
  f.rpc.notify("item/plan/delta", { ...scope, itemId: item.id, delta: streamed });
  f.rpc.notify("item/started", { ...scope, item });
  f.rpc.notify("item/completed", { ...scope, item });
  await vi.waitFor(() => expect(f.view(taskId).items).toContainEqual(
    expect.objectContaining({ id: item.id, text: streamed, status: "completed" })));
  f.rpc.notify("turn/completed", { threadId, turn: turn(turnId!, "completed", { items: [snapshot === "empty" ? item : { ...item, text: final }] }) });
  await vi.waitFor(() => expect(f.view(taskId).turnCompletions?.[turnId!]?.outcome).toBe("completed"));
  expect(f.view(taskId).items).toContainEqual(expect.objectContaining({ id: item.id, text: final }));
  expect(f.view(parent.id).items).toContainEqual(expect.objectContaining({ delegatedSessionId: taskId, text: expect.stringContaining(final) }));
});

it("orders the Codex chat and parent result by the final snapshot", async () => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  const { taskId } = await call(parent.tools, "delegate_task", { ...launch, cli: "codex" });
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  const { summary: { nativeId: threadId }, view: { activeTurnId: turnId } } = sessionOpsTranscript.subscribe(f.server.sessions, "test", taskId);
  const plan = { type: "plan" as const, id: "earlier-plan", text: "Read the README." };
  const findings = { type: "exitedReviewMode" as const, id: "findings", review: "The README points to the wrong script." };
  const received = vi.fn();
  onTestFinished(f.client.on("session.event", received));
  await f.client.request("session.subscribe", { sessionId: taskId });
  f.rpc.notify("item/completed", { threadId, turnId, item: { ...findings, review: "Preliminary findings." } });
  f.rpc.notify("turn/completed", { threadId, turn: turn(turnId!, "completed", { items: [plan, findings] }) });
  await vi.waitFor(() => expect(f.view(taskId).turnCompletions?.[turnId!]?.outcome).toBe("completed"));
  await vi.waitFor(() => expect(received).toHaveBeenCalledWith(expect.objectContaining({ sessionId: taskId,
    event: expect.objectContaining({ type: "turn.completed", turnId, itemOrder: [plan.id, findings.id] }),
  })));
  const resultItems = (items: unknown[]) => items.filter(item => [plan.id, findings.id].includes((item as { id: string }).id));
  const ordered = [expect.objectContaining({ id: plan.id, text: plan.text }), expect.objectContaining({ id: findings.id, text: findings.review })];
  expect(resultItems(f.view(taskId).items)).toEqual(ordered);
  const db = new DatabaseSync(join(f.dataDir, mainFile), { readOnly: true });
  try {
    const saved = db.prepare("SELECT json FROM items WHERE session_id = ? ORDER BY position").all(taskId);
    expect(resultItems(saved.map(row => JSON.parse(String(row.json))))).toEqual(ordered);
  } finally { db.close(); }
  expect(f.view(parent.id).items).toContainEqual(
    expect.objectContaining({ delegatedSessionId: taskId, text: expect.stringContaining(findings.review) }));
});

it.each(["with displayed output", "with only the SDK result"])("shows and forwards Claude /recap %s", async source => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  const { taskId } = await call(parent.tools, "delegate_task", launch);
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  const query = f.sdk.last();
  f.finishClaude(query);
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeNull());
  const { turnId } = await f.client.request("session.send", { sessionId: taskId, input: text("/recap") });
  const recap = "The review found a broken link in the README.";
  if (source === "with displayed output") query.emit({ type: "system", subtype: "local_command_output", content: recap });
  query.emit(result({ result: recap }));
  await vi.waitFor(() => expect(f.view(taskId).turnCompletions?.[turnId!]?.outcome).toBe("completed"));
  expect(f.view(taskId).items.filter(item => item.turnId === turnId && "text" in item && item.text === recap)).toEqual([
    expect.objectContaining({ kind: "assistant_message", status: "completed" }),
  ]);
  expect(f.view(parent.id).items).toContainEqual(expect.objectContaining({ delegatedSessionId: taskId, text: expect.stringContaining(recap) }));
});

it("forwards Claude findings after the user rejects a plan", async () => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  const { taskId } = await call(parent.tools, "delegate_task", { ...launch, planMode: true });
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  const query = f.sdk.last(), plan = "# Discarded plan", toolUseID = "rejected-plan";
  query.emit(assistant("proposal", [{ type: "tool_use", id: toolUseID, name: "ExitPlanMode", input: { plan } }]));
  const answer = query.options.canUseTool!("ExitPlanMode", { plan }, { toolUseID, signal: new AbortController().signal } as never);
  await vi.waitFor(() => expect(f.view(taskId).requests).toHaveLength(1));
  await f.client.request("session.respond", { sessionId: taskId, requestId: f.view(taskId).requests[0]!.id,
    response: { kind: "decision", decision: "deny" } });
  await expect(answer).resolves.toMatchObject({ behavior: "deny" });
  query.emit({ type: "user", parent_tool_use_id: null, uuid: crypto.randomUUID(),
    message: { content: [{ type: "tool_result", tool_use_id: toolUseID, is_error: true, content: "Denied" }] } });
  f.finishClaude(query, "Fresh findings after rejection.");
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeNull());
  expect(f.view(taskId).items).toContainEqual(expect.objectContaining({ id: toolUseID, kind: "plan", status: "declined" }));
  const notes = f.view(parent.id).items.filter(item => item.kind === "notice" && isResult(item, taskId));
  expect(notes).toContainEqual(expect.objectContaining({ text: expect.stringMatching(/^Fresh findings after rejection\.$/) }));
});

it("forwards the Claude plan in live completion and restart recovery", async () => {
  const cwd = folder(), db = join(cwd, "plan.sqlite");
  const f = setup(cwd, db);
  vi.spyOn(f.claude, "catalog").mockResolvedValue(catalog("claude-test"));
  const { id } = await sessionOpsCreation.create(f.sessions, f.project.id, "claude", settings("default"), { input: text("Delegate."), workspace: "local" });
  const response = await f.sessions.delegation.call(id, "delegate_task", { ...launch, planMode: true }, () => true);
  const { taskId } = JSON.parse(response.content);
  const child = () => sessionOpsTranscript.subscribe(f.sessions, "test", taskId).view;
  await vi.waitFor(() => expect(child().activeTurnId).toBeTruthy());
  const query = f.sdk.last();
  const emitPlan = (plan: string) => {
    query.emit(assistant(crypto.randomUUID(), [{ type: "tool_use", id: crypto.randomUUID(), name: "ExitPlanMode", input: { plan } }]));
    const done = assistant(crypto.randomUUID(), [], { user_message_uuid: query.inputs.at(-1)!.uuid });
    query.emit({ ...done, message: { ...done.message, stop_reason: "end_turn" } });
  };
  emitPlan("# First plan\n\nRead the README.");
  query.emit(result());
  await vi.waitFor(() => expect(child().activeTurnId).toBeNull());
  expect(f.repos.items.listItems(id)).toEqual(expect.arrayContaining([
    expect.objectContaining({ delegatedSessionId: taskId, text: expect.stringContaining("# First plan\n\nRead the README.") }),
  ]));
  await sessionOpsInput.send(f.sessions, taskId, text("Revise the plan."));
  emitPlan("# Revised plan\n\nCheck the scripts.");
  await f.close();
  const restarted = setup(cwd, db);
  vi.spyOn(restarted.claude.history, "read").mockImplementation(f.claude.history.read.bind(f.claude));
  await sessionOpsRestart.recoverTeamQueue(restarted.sessions);
  expect(sessionOpsTranscript.subscribe(restarted.sessions, "test", taskId).view.items).toContainEqual(expect.objectContaining({
    kind: "plan", status: "completed", text: "# Revised plan\n\nCheck the scripts.",
  }));
  expect(restarted.repos.items.listItems(id)).toEqual(expect.arrayContaining([
    expect.objectContaining({ delegatedSessionId: taskId, text: expect.stringContaining("# Revised plan\n\nCheck the scripts.") }),
  ]));
});

it.each([false, true])("records an acknowledged delegated review only if the stop generation is current (%s)", async stopBeforeAck => {
  const f = await delegatedFixture();
  const parent = await f.parent();
  const { taskId } = await call(parent.tools, "delegate_task", launch);
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeTruthy());
  const child = f.sdk.last();
  f.finishClaude(child);
  await vi.waitFor(() => expect(f.view(taskId).activeTurnId).toBeNull());
  const sessions = f.server.sessions;
  const accepted = deferred<{ turnId: string }>(), dispatched = deferred();
  const adapter = sessions.entry(taskId).live!;
  const original = sessions.repos.sessions.stopGeneration(taskId);
  vi.spyOn(adapter, "review").mockImplementation(() => { dispatched.resolve(); return accepted.promise; });
  const reviewing = sessionReview.review(sessions, taskId, { harness: "claude", effort: "low", target: { type: "currentDiff" } });
  await dispatched.promise;
  const stopping = stopBeforeAck ? interruptSession(sessions, taskId) : undefined;
  if (stopping) expect(sessions.repos.sessions.stopGeneration(taskId)).toBeGreaterThan(original);
  accepted.resolve({ turnId: "acknowledged-review" });
  await expect(reviewing).resolves.toBeUndefined();
  await stopping;
  expect(sessions.repos.delegation.pendingResultTurns(taskId).includes("acknowledged-review")).toBe(!stopBeforeAck);
});
