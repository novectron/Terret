import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import * as claudeSdk from "@anthropic-ai/claude-agent-sdk";
import { HookChange } from "@terret/protocol";
import { changeClaudeMcp, claudeMcpConfig } from "../src/configuration.ts";
import { changeClaudeHook, claudeHooks, revealClaudeHook, type ClaudeHookQuery } from "../src/hooks.ts";
import { mcpDetails } from "../src/mcp.ts";
import { FakeQuery, fakeQueryFactory } from "./fake-query.ts";
import { ClaudeHarness } from "../src/harness.ts";
import { configWatchRules } from "../src/config-watch.ts";
import { claudeLayers } from "../src/settings-files.ts";
import type { QueryLike } from "../src/query-types.ts";
import { claudeLiveLayers } from "../src/workspace.ts";

it("keeps confirmed mode, sandbox and permission rules when effective settings are unavailable", async () => {
  const sdk: QueryLike = new FakeQuery((async function* () {})(), {}, []);
  vi.spyOn(sdk, "getSettings").mockRejectedValueOnce(new Error("settings unavailable"));
  vi.spyOn(sdk, "reinitialize").mockResolvedValueOnce({
    current_permission_mode: "acceptEdits", sandbox_enabled: true,
    output_style: "default", available_output_styles: [],
  });
  vi.spyOn(sdk, "listPermissionRules").mockResolvedValueOnce({
    state: { originalCwd: ".", workspaceDirectories: [], rules: [{ source: "user", behavior: "deny", rule: "Bash(example)" }] },
  });
  const layers = await claudeLiveLayers(sdk);
  expect(layers).toMatchObject([
    { kind: "effective", values: { "Active mode": "acceptEdits", "Active sandbox": "Enabled" }, note: expect.stringContaining("effective settings") },
    { label: "Rules reported by Claude Code", values: { User: ["deny \u00b7 Bash(example)"] } },
  ]);
});

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const folder = () => {
  const cwd = mkdtempSync(join(tmpdir(), "claude-configuration-"));
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(cwd, { recursive: true, force: true }); });
  vi.stubEnv("CLAUDE_CONFIG_DIR", cwd);
  return cwd;
};

it("rejects a permission rule edit when managed policy changes after the settings view opens", async () => {
  const cwd = folder(), file = join(cwd, "settings.json");
  const resolve = vi.mocked(claudeSdk.resolveSettings);
  onTestFinished(() => { resolve.mockReset(); });
  resolve.mockResolvedValueOnce({ effective: {}, provenance: {}, sources: [] });
  resolve.mockResolvedValue({ effective: { allowManagedPermissionRulesOnly: true }, provenance: {},
    sources: [{ source: "managed", settings: { allowManagedPermissionRulesOnly: true } }] });
  const harness = new ClaudeHarness({ log: () => {} });
  const initial = await harness.configuration.layers(cwd);
  const user = initial.find(layer => layer.scope === "user")!;
  const edit = { key: "permissions.allow", value: "Read", ruleAction: "add", file, scope: "user", version: user.version! } as const;
  const context = { chatDirectory: cwd, readLayers: async () => initial, applyLive: async () => false };
  await expect(harness.configuration.write(cwd, edit, context)).rejects.toThrow(/controlled by your organization/);
  const current = (await harness.configuration.layers(cwd)).find(layer => layer.scope === "user");
  expect(current?.editableKeys).toContain("model");
  expect(current?.editableKeys).not.toContain("permissions.allow");
});

it("clears Claude HTTP credentials on endpoint changes and retains unrelated properties", async () => {
  const cwd = folder(), file = join(cwd, ".mcp.json");
  writeFileSync(file, JSON.stringify({ mcpServers: { docs: {
    type: "http", url: "https://example.test/mcp", headers: { Authorization: "must-not-be-shown" }, future: 75,
  } } }));
  const run = vi.fn(async () => "--web");
  const list = await claudeMcpConfig(run, cwd);
  expect(list).toMatchObject({ web: true, scopes: ["user", "project", "local"] });
  const row = list.rows.find(row => row.scope === "project")!;
  expect(row).toMatchObject({ endpoint: "https://example.test", credentialsSet: true, editable: true });
  expect(JSON.stringify(list)).not.toContain("must-not-be-shown");
  await changeClaudeMcp(run, { action: "save", name: "docs", scope: "project", version: row.version,
    transport: { type: "http", url: "https://other.test/mcp" } }, cwd);
  expect(JSON.parse(readFileSync(file, "utf8")).mcpServers.docs).toEqual({
    type: "http", url: "https://other.test/mcp", future: 75,
  });
  await changeClaudeMcp(run, { action: "save", name: "tool", scope: "local", transport: { type: "stdio", command: "node", args: ["file.js"] } }, cwd);
  expect(run.mock.calls).toContainEqual([["mcp", "add", "--scope", "local", "--transport", "stdio", "--", "tool", "node", "file.js"]]);
});

it("keeps untouched stdio fields and clears arguments and credentials when the executable changes", async () => {
  const cwd = folder(), file = join(cwd, ".mcp.json");
  writeFileSync(file, '{"mcpServers":{"fixture":{"command":"node","args":["$TOKEN"],"env":{"TOKEN":"private"},"future":75}}}');
  const run = vi.fn(async () => "");
  const change = { name: "fixture", scope: "project" } as const;
  const version = async () => (await claudeMcpConfig(run, cwd)).rows[0]!.version!;
  const before = await version();
  const entry = () => JSON.parse(readFileSync(file, "utf8")).mcpServers.fixture;
  await changeClaudeMcp(run, { ...change, action: "save", version: before, transport: { type: "stdio", command: "node" } }, cwd);
  expect(entry()).toMatchObject({ args: ["$TOKEN"], env: { TOKEN: "private" } });
  await changeClaudeMcp(run, { ...change, action: "save", version: before, transport: { type: "stdio", command: "node.exe" } }, cwd);
  expect(entry()).toEqual({ command: "node.exe", future: 75 });
  await changeClaudeMcp(run, { ...change, action: "save", version: await version(),
    transport: { type: "stdio", command: "tool.exe", args: ["--new"] } }, cwd);
  expect(entry()).toEqual({ command: "tool.exe", args: ["--new"], future: 75 });
  await expect(changeClaudeMcp(run, { ...change, action: "remove", version: before, confirmed: true }, cwd)).rejects.toThrow("changed");
  await changeClaudeMcp(run, { ...change, action: "save", version: await version(), transport: { type: "stdio", args: [] } }, cwd);
  expect(JSON.parse(readFileSync(file, "utf8")).mcpServers.fixture.args).toEqual([]);
  await changeClaudeMcp(run, { ...change, action: "remove", version: await version(), confirmed: true }, cwd);
  expect(JSON.parse(readFileSync(file, "utf8")).mcpServers).toEqual({});
  expect(run.mock.calls).not.toContainEqual([["mcp", "remove"]]);
});

it("reads dormant hook files and launches with all normal sources after a project edit", async () => {
  const home = folder(), cwd = join(home, "project");
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  const projectFile = join(cwd, ".claude", "settings.json");
  writeFileSync(projectFile, '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"echo fixture"}]}]}}');
  const fake = fakeQueryFactory();
  const cli = new ClaudeHarness({ log() {} }, { executable: process.execPath, query: fake.factory, getSessionInfo: fake.getSessionInfo });
  onTestFinished(() => cli.dispose());
  const [row] = (await cli.configuration.hooks(cwd)).rows;
  expect(row).toMatchObject({ event: "SessionStart", summary: "echo", canShowDetails: true });
  expect(row).not.toHaveProperty("definition");
  expect(await cli.configuration.revealHook(cwd, { id: row!.id, version: row!.version, confirmed: true }))
    .toMatchObject({ definition: { command: "echo fixture" } });
  expect(fake.queries).toHaveLength(0);
  const first = await cli.createSession({ cwd, mode: "default" });
  expect(fake.last().options.settingSources).toEqual(["user", "project", "local"]);
  expect(fake.last().options.hooks).not.toHaveProperty("ConfigChange");
  await first.close();
  writeFileSync(projectFile, "{}");
  const next = await cli.createSession({ cwd, mode: "default" });
  expect(fake.last().options.settingSources).toEqual(["user", "project", "local"]);
  await next.close();
});

it("reports Claude MCP tools without turning tool UI metadata into a resource catalog", async () => {
  const sdk = new FakeQuery((async function* () {})(), {}, []);
  const query = Object.assign(sdk, { mcpServerStatus: async () => [{
    name: "docs", status: "connected" as const, tools: [{
      name: "preview", _meta: { ui: { resourceUri: "ui://docs/readme" } },
    }, {
      name: "private", _meta: { ui: { resourceUri: "ui://docs/example?access_token=secret" } },
    }],
  }] });
  expect(await mcpDetails(query, "docs")).toEqual({ tools: [{ name: "preview" }, { name: "private" }] });
});

it("submits the reviewed Claude hook to the CLI editor, preserving its existing definition", async () => {
  const cwd = folder(), sdk = new FakeQuery((async function* () {})(), {}, []);
  const hook = { type: "command", command: "curl -u alice:private-value https://example.test", timeout: 15 };
  const listing = {
    hooks: [{ event: "PreToolUse", matcher: "Bash", type: "command", source: "projectSettings", sourceLabel: "Project",
      commandText: hook.command, editable: { matcher: "Bash", config: hook } },
    { event: "PreToolUse", matcher: "", type: "command", source: "pluginHook", sourceLabel: "Plugin",
      commandText: "script plugin-private-value" }],
    eventCatalog: [{ name: "PreToolUse", supportsMatcher: true }], policy: {},
  };
  const query: ClaudeHookQuery = Object.assign(sdk, { getHooksListing: async () => listing });
  const inventory = await claudeHooks(query, cwd, []);
  const [row, plugin] = inventory.rows;
  expect(row).toMatchObject({ summary: "curl", canShowDetails: true, editable: true, scope: "project" });
  expect(plugin).toMatchObject({ summary: "script", canShowDetails: false, nativeReview: true });
  expect(JSON.stringify(inventory)).not.toMatch(/private-value|alice|example\.test/);
  expect(row).not.toHaveProperty("definition");
  const target = { id: row!.id, version: row!.version, confirmed: true } as const;
  const shown = await revealClaudeHook(query, cwd, target);
  expect(shown.definition).toEqual(hook);
  expect(shown.review[0]).toContain(hook.command);
  await expect(revealClaudeHook(query, cwd, { id: plugin!.id, version: plugin!.version, confirmed: true }))
    .rejects.toThrow("requires review in Claude Code");
  const change = { action: "save", id: row!.id, version: row!.version, scope: "project", event: "PreToolUse", matcher: "Bash",
    definition: { ...hook, type: "command", command: "echo after" }, proof: shown.proof, confirmed: true } as const;
  const run = vi.fn(async () => '{"ok":true}');
  await changeClaudeHook(query, run, cwd, change);
  expect(run).toHaveBeenCalledWith(["edit-hook", "--json"], JSON.stringify({
    op: "replace", source: "projectSettings", event: "PreToolUse", matcher: "Bash", hook: { ...hook, command: "echo after" },
    target: { event: "PreToolUse", matcher: "Bash", hook },
  }));
  listing.hooks[0]!.commandText = "echo externally changed";
  await expect(revealClaudeHook(query, cwd, target)).rejects.toThrow("changed");
  await expect(changeClaudeHook(query, run, cwd, change)).rejects.toThrow("changed");
  expect(run).toHaveBeenCalledTimes(1);
});

it.each([
  { type: "prompt", prompt: "Review the outcome", model: "haiku" },
  { type: "agent", prompt: "Inspect the outcome", timeout: 60 },
  { type: "mcp_tool", server: "docs", tool: "lookup" },
] as const)("reviews and saves a Claude $type definition", async definition => {
  const cwd = folder(), sdk = new FakeQuery((async function* () {})(), {}, []);
  const query = Object.assign(sdk, { getHooksListing: async () => ({
    hooks: [], eventCatalog: [{ name: "Stop", supportsMatcher: true }], policy: {},
  }) });
  const run = vi.fn(async (_args: string[], _body?: string) => '{"ok":true}');
  const form = { action: "save", event: "Stop", scope: "project", matcher: "", definition };
  expect(HookChange.safeParse({ ...form, confirmed: false }).success).toBe(false);
  expect((await claudeHooks(query, cwd, [])).types).toContain(definition.type);
  await changeClaudeHook(query, run, cwd, HookChange.parse({ ...form, confirmed: true }));
  expect(run).toHaveBeenCalledExactlyOnceWith(["edit-hook", "--json"], expect.any(String));
  expect(JSON.parse(run.mock.calls[0]![1]!)).toEqual({
    op: "add", source: "projectSettings", event: "Stop", matcher: "", hook: definition,
  });
});

it("keeps hidden Claude HTTP credentials with their current endpoint", async () => {
  const cwd = folder(), sdk = new FakeQuery((async function* () {})(), {}, []);
  const config = { type: "http", url: "https://alice:private@example.test/hook?key=private", headers: { Authorization: "" } };
  const query = Object.assign(sdk, { getHooksListing: async () => ({
    hooks: [{ event: "PreToolUse", matcher: "", type: "http", source: "projectSettings",
      sourceLabel: "Project", commandText: config.url, editable: { matcher: "", config, headersRedacted: true } }],
    eventCatalog: [{ name: "PreToolUse", supportsMatcher: true }], policy: {},
  }) });
  const [row] = (await claudeHooks(query, cwd, [])).rows;
  expect(row).toMatchObject({ editable: true, canShowDetails: true });
  expect(JSON.stringify(row)).not.toMatch(/alice|private|example\.test|Authorization/);
  const target = { id: row!.id, version: row!.version, confirmed: true } as const;
  const shown = await revealClaudeHook(query, cwd, target);
  expect(JSON.stringify(shown)).not.toMatch(/alice|private|example\.test|Authorization/);
  const run = vi.fn(async () => '{"ok":true}');
  const form = { ...target, action: "save", scope: "project", event: "PreToolUse",
    matcher: "", proof: shown.proof, definition: { type: "http", timeout: 10 } } as const;
  for (const credential of [{ url: config.url }, { headers: { Authorization: "private" } }, { apiKey: "private" }]) {
    expect(HookChange.safeParse({ ...form, definition: { ...form.definition, ...credential } }).success).toBe(false);
  }
  await changeClaudeHook(query, run, cwd, form);
  expect(run.mock.calls).toEqual([[["edit-hook", "--json"], JSON.stringify({
    op: "replace", source: "projectSettings", event: "PreToolUse", matcher: "", hook: { url: config.url, ...form.definition },
    target: { event: "PreToolUse", matcher: "", hook: config },
  })]]);
});

it("omits header names, versions settings changes and refuses to enable the user-wide switch from a project", async () => {
  const cwd = folder(), path = join(cwd, ".claude", "settings.json"), user = join(cwd, "settings.json");
  mkdirSync(join(cwd, ".claude"));
  writeFileSync(user, '{"disableAllHooks":true}');
  const write = (secret: string) => writeFileSync(path, JSON.stringify({ hooks: { Stop: [{ hooks: [{
    type: "http", url: "https://example.test/hook", headers: { Authorization: secret },
  }] }] } }));
  const sdk = new FakeQuery((async function* () {})(), {}, []);
  const query = Object.assign(sdk, { allSettingSources: true, getHooksListing: async () => ({
    hooks: [{ event: "Stop", matcher: "", type: "http", source: "projectSettings", sourceLabel: "Project",
      commandText: "https://example.test/hook", editable: { matcher: "", headersRedacted: true,
        config: { type: "http", url: "https://example.test/hook", headers: { Authorization: "" } } } }],
    eventCatalog: [{ name: "Stop", supportsMatcher: true }], policy: {},
  }) });
  write("fixture-before");
  const before = await claudeHooks(query, cwd, []);
  expect(JSON.stringify(before)).not.toMatch(/Authorization|example\.test/);
  expect(JSON.stringify(before)).not.toContain("fixture-before");
  write("fixture-after");
  const after = await claudeHooks(query, cwd, []);
  expect(after.rows[0]?.version).not.toBe(before.rows[0]?.version);
  expect(after.reviewVersion).not.toBe(before.reviewVersion);
  expect(JSON.stringify(after)).not.toContain("fixture-after");
  await expect(changeClaudeHook(query, vi.fn(), cwd, { action: "scope", scope: "user", enabled: true, confirmed: true,
    version: after.reviewVersion })).rejects.toThrow("affected hooks");
  expect(readFileSync(user, "utf8")).toBe('{"disableAllHooks":true}');
});

it("reviews disabled project hooks from files even when the live listing only shows user hooks", async () => {
  const cwd = folder(), path = join(cwd, ".claude", "settings.json");
  mkdirSync(join(cwd, ".claude"));
  const write = (command: string) => writeFileSync(path, JSON.stringify({ disableAllHooks: true,
    hooks: { Stop: [{ hooks: [{ type: "command", command, args: ["--token", "split-value", "--api-key=inline-value", "--verbose"] }] }] },
  }));
  const config = { type: "command", command: "echo user hook" };
  const sdk = new FakeQuery((async function* () {})(), {}, []);
  const query = Object.assign(sdk, { allSettingSources: true, getHooksListing: async () => ({
    hooks: [{ event: "Stop", matcher: "", type: "command", source: "userSettings",
      sourceLabel: "User", commandText: config.command, editable: { matcher: "", config } }],
    eventCatalog: [{ name: "Stop", supportsMatcher: true }], policy: {},
  }) });
  write("echo project before");
  const before = await claudeHooks(query, cwd, []);
  expect(before.rows.map(row => row.scope)).toEqual(["user"]);
  expect(before.reviewableScopes).toContain("project");
  expect(before.scopeReview).toEqual(["echo", "echo"]);
  expect(before.scopeHasDetails).toBe(true);
  expect(JSON.stringify(before)).not.toMatch(/project before|user hook|split-value|inline-value/);
  const action = { action: "scope", scope: "project", enabled: true, confirmed: true } as const;
  write("echo project after");
  await expect(changeClaudeHook(query, vi.fn(), cwd, { ...action, version: before.reviewVersion })).rejects.toThrow("current hooks");
  const after = await claudeHooks(undefined, cwd, []);
  expect(after.scopeReview).toEqual(["echo"]);
  expect(after.reviewableScopes).toEqual([]);
  await expect(changeClaudeHook(undefined, vi.fn(), cwd, { ...action, version: after.reviewVersion })).rejects.toThrow("Review all affected hooks");
  expect(JSON.parse(readFileSync(path, "utf8"))).toHaveProperty("disableAllHooks", true);
  const live = await claudeHooks(query, cwd, []);
  await expect(changeClaudeHook(query, vi.fn(), cwd, { ...action, version: live.reviewVersion })).rejects.toThrow("Show the hook details");
  const shown = await revealClaudeHook(query, cwd, { scope: "project", version: live.reviewVersion!, confirmed: true });
  expect(shown.review).toEqual([expect.stringContaining("echo project after"), expect.stringContaining("echo user hook")]);
  expect(shown.review[0]).toContain("split-value");
  expect(shown.review[0]).toContain("inline-value");
  await changeClaudeHook(query, vi.fn(), cwd, { ...action, version: live.reviewVersion, proof: shown.proof });
  expect(JSON.parse(readFileSync(path, "utf8"))).not.toHaveProperty("disableAllHooks");
});

it.each([
  { name: "complete", sources: undefined, listing: { errors: [] } },
  { name: "missing setting source", sources: ["user", "local"] as const, listing: {} },
  { name: "bare mode", sources: undefined, listing: { bareMode: { exitHint: "Leave bare mode." } } },
  { name: "settings parse error", sources: undefined, listing: { errors: [{ path: "settings.json" }] } },
])("requires a complete Claude live listing before enabling hooks ($name)", async ({ name, sources, listing }) => {
  const cwd = folder(), path = join(cwd, ".claude", "settings.json");
  mkdirSync(join(cwd, ".claude"));
  writeFileSync(path, '{"disableAllHooks":true}');
  const fake = fakeQueryFactory();
  const cli = new ClaudeHarness({ log() {} }, { executable: process.execPath, query: fake.factory, getSessionInfo: fake.getSessionInfo });
  onTestFinished(() => cli.dispose());
  const session = await cli.createSession({ cwd, mode: "default", options: { launch: sources && { harness: "claude", settingSources: [...sources] } } });
  onTestFinished(() => session.close());
  Object.assign(fake.last(), { getHooksListing: async () => ({ hooks: [], eventCatalog: [], policy: { allDisabled: true }, ...listing }) });
  const listed = await session.configuration!.hooks!();
  const enable = session.configuration!.changeHook!({ action: "scope", scope: "project", enabled: true, confirmed: true, version: listed.reviewVersion });
  if (name !== "complete") {
    expect(listed.reviewableScopes).toEqual([]);
    await expect(enable).rejects.toThrow("Review all affected hooks in Claude Code");
    await expect(session.configuration!.revealHook!({ scope: "project", version: listed.reviewVersion!, confirmed: true }))
      .rejects.toThrow("require review in Claude Code");
  } else {
    expect(listed.reviewableScopes).toContain("project");
    await enable;
  }
  expect(JSON.parse(readFileSync(path, "utf8")).disableAllHooks).toBe(name === "complete" ? undefined : true);
});

it("fingerprints MCP changes to the same overridden config file the editor uses", async () => {
  const configDir = folder();
  const home = join(configDir, "home");
  mkdirSync(home);
  const file = join(configDir, ".claude.json");
  const servers = { docs: { type: "http", url: "https://example.test/mcp", headers: { Authorization: "private" } } };
  writeFileSync(file, JSON.stringify({ mcpServers: servers, launches: 1 }));
  const watch = configWatchRules(home, { CLAUDE_CONFIG_DIR: configDir }).find(rule => rule.match(".claude.json"))!;
  expect(watch.dir).toBe(configDir);
  const before = watch.fingerprint!();
  expect(before).toMatch(/^[0-9a-f]{64}$/);
  writeFileSync(file, JSON.stringify({ launches: 2, mcpServers: servers }));
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { another: {} } }));
  expect(watch.fingerprint!()).toBe(before);
  const cli = vi.fn(async () => "");
  const [row] = (await claudeMcpConfig(cli)).rows;
  await changeClaudeMcp(cli, { action: "remove", name: row!.name, scope: "user", version: row!.version!, confirmed: true });
  expect(watch.fingerprint!()).not.toBe(before);
});

it("shows numeric compaction settings in file, effective, and live source layers", async () => {
  const cwd = folder();
  const settings = { autoCompactWindow: 24_000 };
  writeFileSync(join(cwd, "settings.json"), JSON.stringify(settings));
  const sdk = new FakeQuery((async function* () {})(), {}, []);
  sdk.reportedSettings = { effective: settings, sources: [{ source: "user", settings }] };
  expect(claudeLayers()[0]?.values).toMatchObject({ autoCompactWindow: "24000" });
  expect((await claudeLiveLayers(sdk)).slice(0, 2)).toMatchObject([
    { values: { autoCompactWindow: "24000" } }, { values: { autoCompactWindow: "24000" } },
  ]);
});
