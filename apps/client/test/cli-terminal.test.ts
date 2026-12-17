import { describeHarness } from "@terret/harness-api";
import { draftStore } from "../src/renderer/state/composer-drafts.ts";
import { useWorkspace } from "../src/renderer/state/workspace.ts";
import { OpenCodeHarness } from "@terret/harness-opencode";
import { ClaudeHarness } from "@terret/harness-claude";
import { CodexHarness } from "@terret/harness-codex";
import { fakeQueryFactory } from "../../../packages/harness-claude/test/fake-query.ts";
import { FakeCodex } from "../../../packages/harness-codex/test/fake-codex.ts";
import { TerretClient } from "@terret/client-sdk";
import { needsSandboxSetup, HarnessProbe, SessionSummary, defaultSettings } from "@terret/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { CliMaintenance } from "../src/renderer/shell/CliMaintenance.tsx";
import { maintenanceCommand, openConfigurationCli, openConversation, openMaintenance, openSandboxSetup, openSignIn } from "../src/renderer/shell/cli-terminal.ts";
import { useConnection } from "../src/renderer/state/connection.ts";
import { useTerminalLayouts } from "../src/renderer/state/terminal-layout.ts";
import { useUi } from "../src/renderer/state/ui.ts";

afterEach(() => useTerminalLayouts.setState({ layouts: {} }));

const ctx = { log() {} };
const adapters = {
  claude: new ClaudeHarness(ctx, { query: fakeQueryFactory().factory }),
  codex: new CodexHarness(ctx, { connector: new FakeCodex().connector }),
};
const info = (id: keyof typeof adapters) => describeHarness(adapters[id]);

const tool = async (name: string) => name;
const probe = HarnessProbe.parse({ installed: true, version: "1.0.0", path: "C:/CLI/agent.exe",
  team: { capable: false }, auth: { state: "signed-out" }, versionStatus: "below-minimum", testedVersions: { minimum: "2.0.0", latest: "2.0.1" } });

it.each(["claude", "codex"] as const)("shows a quiet version note and opens the %s update only on request", async id => {
  const client = new TerretClient({ url: "ws://localhost", token: "test", client: { kind: "test", name: "test" } });
  const request = vi.spyOn(client, "request").mockResolvedValue({ terminalId: "t", buffer: "", exitCode: null, title: id });
  const connection = useConnection.getState(), ui = useUi.getState();
  onTestFinished(() => { useConnection.setState(connection, true); useUi.setState(ui, true); });
  useConnection.setState({ client, settings: { ...defaultSettings(), agents: {
    [id]: { executable: "C:/My CLI/agent.exe", extraArgs: '--profile "account one"' },
  } } });
  const checked = { ...probe, setup: { command: [...info(id).terminalCommands.interactive, "update"], executablePolicy: "configured-cli" as const } };
  const markup = renderToStaticMarkup(createElement(CliMaintenance, { harness: info(id), probe: checked }));
  expect(markup).toContain("Requires version 2.0.0 or later.");
  expect(renderToStaticMarkup(createElement(CliMaintenance, { harness: info(id), probe: checked, mode: "settings" })))
    .toContain("Update in terminal");
  expect(renderToStaticMarkup(createElement(CliMaintenance, { harness: info(id), probe: { ...probe, version: "2.0.0", versionStatus: "tested" } }))).toBe("");
  expect(request).not.toHaveBeenCalled();
  await openMaintenance(info(id), checked, "C:/work");
  const key = "update:" + id;
  expect(request).toHaveBeenCalledWith("terminal.open", expect.objectContaining({ key, cwd: "C:/work",
    launch: { purpose: "update", owner: { harness: id }, path: probe.path, version: probe.version } }));
  expect(request.mock.calls[0]?.[1]).not.toHaveProperty("command");
  expect(useUi.getState()).toMatchObject({ panelTab: "terminal", panelOpen: true });
  expect(useTerminalLayouts.getState().layouts.new).toMatchObject({ active: key, visible: [key] });
  expect(useTerminalLayouts.getState().layouts.new?.tabs.at(-1)).toMatchObject({ key, terminalId: "t", attachOnly: true });
});

it.each(["claude", "codex"] as const)("offers the official %s instructions and installer for a missing install", async id => {
  const absent = { ...probe, installed: false, versionStatus: undefined, path: null, version: null };
  const missing = { ...absent, setup: await adapters[id].setup(absent, tool) };
  const markup = renderToStaticMarkup(createElement(CliMaintenance, { harness: info(id), probe: missing }));
  expect(markup).toContain(id === "claude" ? "https://code.claude.com/docs/en/setup" : "https://developers.openai.com/codex/cli/");
  expect(markup).toMatch(/<button[^>]*btn-gray[^>]*>Install in terminal<\/button>/);
  expect(maintenanceCommand(info(id), missing)).toEqual(id === "claude" ? ["winget", "install", "Anthropic.ClaudeCode"] : ["npm", "install", "-g", "@openai/codex"]);
});

it.each([
  ["claude", ["git"], "native Windows installer"], ["claude", ["winget"], "Install Git for Windows"],
  ["codex", ["git"], "Windows standalone installer"], ["codex", ["npm"], "Windows standalone installer"],
] as const)("shows supported instructions for %s with only %j", async (id, tools, hint) => {
  const absent = { ...probe, installed: false };
  const setup = await adapters[id].setup(absent, async name => tools.some(tool => tool === name) ? name : undefined);
  const markup = renderToStaticMarkup(createElement(CliMaintenance, { harness: info(id), probe: { ...absent, setup }, mode: "onboarding" }));
  expect(markup).toContain(hint);
  expect(markup).not.toContain("Install in terminal");
  expect(markup.includes("Get Git for Windows")).toBe(!tools.some(name => name === "git"));
});

it("offers the official standalone Codex installer when PowerShell is available without npm", async () => {
  const setup = await adapters.codex.setup({ ...probe, installed: false }, async name => name === "powershell" ? "Windows PowerShell.exe" : undefined);
  expect(setup.command).toEqual(["Windows PowerShell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
    "irm https://chatgpt.com/codex/install.ps1 | iex"]);
  expect(setup.prerequisite).toMatchObject({ required: false });
});

it.each(["claude", "codex"] as const)("directs a missing %s override back to the binary path", async id => {
  const adapter = adapters[id];
  adapter.configureCli({ executable: "missing.exe" });
  onTestFinished(() => adapter.configureCli({}));
  expect(await adapter.setup({ ...probe, installed: false, path: null }, tool)).toEqual({ hint: "Change or clear binary path." });
});

it("uses the adapter's executable policy for CLI maintenance", () => {
  const harness = info("codex");
  const cli = { executable: "configured.exe", extraArgs: "" };
  const setup = { command: ["launcher", "update"], executablePolicy: "configured-cli" as const };
  expect(maintenanceCommand(harness, { ...probe, setup }, cli)).toEqual([probe.path, "update"]);
  expect(maintenanceCommand(harness, { ...probe, setup: { command: ["codex", "update"] } }, cli)).toEqual(["codex", "update"]);
});

it("offers maintenance for a saved custom CLI within the tested version range", () => {
  const custom = { ...probe, version: "0.172.0", versionStatus: "tested" as const, testedVersions: { minimum: "0.172.0", latest: "0.172.0" }, setup: { command: ["codex", "update"], executablePolicy: "configured-cli" as const } };
  const markup = (checked: HarnessProbe) => renderToStaticMarkup(createElement(CliMaintenance, {
    harness: info("codex"), probe: checked, mode: "settings", cli: { executable: "custom.exe", extraArgs: "" },
  }));
  expect(markup(custom)).toContain("Update in terminal");
  const newer = markup({ ...custom, version: "0.173.0", versionStatus: "newer-than-tested" });
  expect(newer).toContain("Newer than tested (last tested 0.172.0)");
  expect(newer).toContain("Update in terminal");
});

it.each(["claude", "codex"] as const)("opens sign-in, install and conversation terminals in Terret for %s", async harness => {
  const client = new TerretClient({ url: "ws://localhost", token: "test", client: { kind: "test", name: "test" } });
  const request = vi.spyOn(client, "request").mockResolvedValue({ terminalId: "terminal", buffer: "", exitCode: null, title: harness });
  const connection = useConnection.getState(), ui = useUi.getState();
  onTestFinished(() => { useConnection.setState(connection, true); useUi.setState(ui, true); });
  useConnection.setState({ client, settings: { ...defaultSettings(), agents: {
    [harness]: { executable: "C:/CLI override/agent.exe", extraArgs: '--profile "profile one"' },
  } } });
  const cwd = "C:/my worktree", prefix = ["C:/CLI override/agent.exe", "--profile", "profile one"];
  const login = harness === "claude" ? ["auth", "login"] : ["login"];
  await openSignIn(info(harness), cwd);
  expect(request).toHaveBeenLastCalledWith("terminal.open", expect.objectContaining({ launch: { purpose: "maintenance", owner: { harness } }, cwd, command: [...prefix, ...login] }));
  expect(useTerminalLayouts.getState().layouts.new?.active).toBe("login:" + harness);
  const external = { ...info(harness), terminalCommands: { ...info(harness).terminalCommands, login: ["login-helper", "authorize"], loginExecutablePolicy: "command" as const } };
  await openSignIn(external, cwd);
  expect(request).toHaveBeenLastCalledWith("terminal.open", expect.objectContaining({ command: ["login-helper", "authorize"] }));
  const absent = { ...probe, installed: false };
  await openMaintenance(info(harness), { ...absent, setup: await adapters[harness].setup(absent, tool) }, cwd);
  expect(request).toHaveBeenLastCalledWith("terminal.open", expect.objectContaining({ cwd,
    command: harness === "claude" ? ["winget", "install", "Anthropic.ClaudeCode"] : ["npm", "install", "-g", "@openai/codex"] }));
  const session = SessionSummary.parse({ id: "terret-id", projectId: "p", harness, nativeId: "native-id", title: "Saved", cwd,
    status: "idle", pendingRequests: 0, createdAt: 1, updatedAt: 2, archived: false, settings: { model: null, effort: null, mode: "ask", planMode: false } });
  const modes = harness === "claude" ? [
    ["ask", false, ["--permission-mode", "default"]],
    ["auto-edit", false, ["--permission-mode", "acceptEdits"]],
    ["auto", false, ["--permission-mode", "auto"]],
    ["full-access", true, ["--permission-mode", "plan"]],
    ["bypassPermissions", false, ["--permission-mode", "bypassPermissions"]],
  ] as const : [
    ["read-only", false, ["--sandbox", "read-only", "--ask-for-approval", "on-request", "-c", "approvals_reviewer=user"]],
    ["ask", false, ["--sandbox", "workspace-write", "--ask-for-approval", "on-request", "-c", "approvals_reviewer=user"]],
    ["auto", false, ["--sandbox", "workspace-write", "--ask-for-approval", "on-request", "-c", "approvals_reviewer=auto_review"]],
    ["full-access", false, ["--sandbox", "danger-full-access", "--ask-for-approval", "never", "-c", "approvals_reviewer=user"]],
  ] as const;
  const previousWorkspace = useWorkspace.getState();
  useWorkspace.setState({ harnesses: [info(harness)] });
  onTestFinished(() => useWorkspace.setState(previousWorkspace, true));
  for (const [mode, planMode, flags] of modes) {
    const resume = adapters[harness].resumeCommand("native-id", { ...session.settings, mode, planMode }, { chat: false, mcpChoices: {} });
    request.mockResolvedValueOnce({ ...resume, cwd, policyVersion: "reviewed", executable: undefined });
    const review = await openConversation({ ...session, settings: { ...session.settings, mode, planMode } }, true);
    expect(request).toHaveBeenLastCalledWith("session.cliResumeCommand", { sessionId: "terret-id", nativeId: "native-id" });
    expect(review?.differences).toEqual(resume.differences);
    await review!.open();
    const openCall = request.mock.calls.at(-1);
    expect(openCall?.[0]).toBe("terminal.open");
    expect(openCall?.[1]).toMatchObject({ key: "resume:terret-id", cwd,
      launch: { purpose: "conversation", owner: { sessionId: "terret-id" }, nativeId: "native-id", policyVersion: "reviewed" } });
    expect(openCall?.[1]).not.toHaveProperty("command");
  }
  expect(useTerminalLayouts.getState().layouts["session:terret-id"]?.tabs.at(-1)).toMatchObject({ terminalId: "terminal", note: expect.stringContaining("one place at a time") });
  request.mockClear();
  await openConversation(session, false);
  await openConversation({ ...session, nativeId: null }, true);
  await openConversation({ ...session, nativeGone: true }, true);
  expect(request).not.toHaveBeenCalled();
});

it("carries Claude tool restrictions, settings sources and extra roots into terminal resume", () => {
  const { argv, differences } = adapters.claude.resumeCommand("native-id", {
    model: null, effort: null, mode: "dontAsk", planMode: false, extraRoots: ["C:/extra docs", "C:/fixtures"],
    permissionReport: { mode: "dontAsk", label: "Don't ask" },
    launch: { harness: "claude", tools: ["Read", "Bash"], allowedTools: ["Read"], disallowedTools: ["Bash"], settingSources: [] },
  }, { chat: true, mcpChoices: { docs: false } });
  expect(argv).toEqual(["claude", "--resume", "native-id", "--permission-mode", "dontAsk", "--add-dir", "C:/extra docs", "C:/fixtures",
    "--tools", "Read", "Bash", "--allowedTools", "Read", "--disallowedTools", "Bash", "EnterWorktree",
    "--setting-sources", "", "--settings", '{"deniedMcpServers":[{"serverName":"docs"}]}']);
  expect(differences).toEqual([]);
});

it("offers Codex setup only for actionable readiness states and opens the interactive setup instructions", async () => {
  expect(([undefined, "ready", "notConfigured", "updateRequired"] as const).map(needsSandboxSetup)).toEqual([false, false, true, true]);
  const client = new TerretClient({ url: "ws://localhost", token: "test", client: { kind: "test", name: "test" } });
  const request = vi.spyOn(client, "request").mockResolvedValue({ terminalId: "setup", buffer: "", exitCode: null, title: "Codex" });
  const connection = useConnection.getState(), ui = useUi.getState();
  onTestFinished(() => { useConnection.setState(connection, true); useUi.setState(ui, true); });
  useConnection.setState({ client });
  await openSandboxSetup(info("codex"), "C:/work", false);
  expect(request).toHaveBeenCalledWith("cli.openNative", { purpose: "setup", owner: { harness: "codex" }, command: ["codex"], cwd: "C:/work" });
  expect(useTerminalLayouts.getState().layouts.new?.tabs).toBeUndefined();
});

it("asks once before opening Codex sandbox setup in an unfamiliar draft folder", async () => {
  const client = new TerretClient({ url: "ws://localhost", token: "test", client: { kind: "test", name: "test" } });
  const connection = useConnection.getState(), workspace = useWorkspace.getState(), ui = useUi.getState();
  onTestFinished(() => {
    useConnection.setState(connection, true);
    useWorkspace.setState(workspace, true);
    useUi.setState(ui, true);
    vi.unstubAllGlobals();
  });
  useConnection.setState({ client });
  draftStore.setState({ launch: { ...draftStore.getState().launch, projectId: "draft-folder" } });
  useWorkspace.setState({ selectedSessionId: null,  });
  const path = "C:/unfamiliar";
  const confirmAddFolder = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  vi.stubGlobal("window", { terret: { confirmAddFolder } });
  let added = false;
  const request = vi.spyOn(client, "request").mockImplementation(async method => {
    if (method === "project.folderNeedsTrust") return !added;
    if (method === "project.add") { added = true; return {}; }
    return { terminalId: "setup", buffer: "", exitCode: null, title: "Codex" };
  });
  const setup = () => openSandboxSetup(info("codex"), path, true);
  await setup();
  expect(request.mock.calls).toEqual([["project.folderNeedsTrust", { path }]]);
  await setup();
  await setup();
  expect(confirmAddFolder.mock.calls).toEqual([[path], [path]]);
  expect(request.mock.calls.map(([method]) => method)).toEqual([
    "project.folderNeedsTrust", "project.folderNeedsTrust", "project.add", "cli.openNative", "project.folderNeedsTrust", "cli.openNative",
  ]);
});

it("puts a configuration terminal in the owning chat even while another chat is selected", async () => {
  const workspace = useWorkspace.getState(), connection = useConnection.getState(), ui = useUi.getState();
  onTestFinished(() => { useWorkspace.setState(workspace, true); useConnection.setState(connection, true); useUi.setState(ui, true); });
  const request = vi.fn().mockResolvedValue({ terminalId: "configuration-terminal" });
  useWorkspace.setState({ selectedSessionId: "selected", harnesses: [info("claude")] });
  useConnection.setState({ client: { request } as unknown as TerretClient });
  await openConfigurationCli("claude", "C:/owner", "owner");
  expect(request).toHaveBeenCalledWith("terminal.open", expect.objectContaining({
    launch: { purpose: "configuration", owner: { harness: "claude", sessionId: "owner" } },
  }));
  expect(useTerminalLayouts.getState().layouts["session:owner"]?.tabs.at(-1)?.terminalId).toBe("configuration-terminal");
  expect(useTerminalLayouts.getState().layouts["session:selected"]).toBeUndefined();
});

it("offers the configured OpenCode updater from Settings on a current installation", () => {
  const adapter = new OpenCodeHarness();
  const harness = describeHarness(adapter);
  const checked = { ...probe, version: "2.4.3", versionStatus: "tested" as const, setup: adapter.setup(probe) };
  expect(renderToStaticMarkup(createElement(CliMaintenance, { harness, probe: checked, mode: "settings" })))
    .toContain("Update in terminal");
  expect(maintenanceCommand(harness, checked)).toEqual([probe.path, "upgrade"]);
  expect(adapter.setup({ ...probe, installed: false }).command).toBeUndefined();
});

it("opens an agent login in the terminal without sending its command to the renderer", async () => {
  const client = new TerretClient({ url: "ws://localhost", token: "test", client: { kind: "test", name: "test" } });
  const request = vi.spyOn(client, "request").mockResolvedValue({ terminalId: "t", buffer: "", exitCode: null, title: "Sign in" });
  const connection = useConnection.getState(), ui = useUi.getState();
  onTestFinished(() => { useConnection.setState(connection, true); useUi.setState(ui, true); });
  useConnection.setState({ client });
  const agent = { ...info("codex"), id: "acp-example", terminalCommands: { login: [], interactive: [] } };
  await openSignIn(agent, "C:/work");
  expect(request).toHaveBeenCalledWith("terminal.open", expect.objectContaining({
    launch: { purpose: "login", owner: { harness: agent.id } },
  }));
  expect(request.mock.calls[0]?.[1]).not.toHaveProperty("command");
});
