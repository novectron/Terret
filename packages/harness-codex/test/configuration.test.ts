import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readVersionedText } from "@terret/harness-api";
import { expect, it, onTestFinished, vi } from "vitest";
import { connect } from "../src/connection.ts";
import { changeCodexMcp, changeCodexPreset, codexMcpConfig, codexPresets } from "../src/configuration.ts";
import { changeCodexHook, codexHooks, revealCodexHook } from "../src/hooks.ts";
import { CodexMcp } from "../src/mcp.ts";
import { configLayers, writeConfigValue } from "../src/native-settings.ts";
import { FakeCodex } from "./fake-codex.ts";

const cwd = "C:/repo";
const name = { type: "user", file: "C:/fake/config.toml", profile: null };
function folder() {
  const dir = mkdtempSync(join(tmpdir(), "terret-codex-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

it("lists the scoped MCP endpoint without its credentials and edits the existing fields atomically", async () => {
  const fake = new FakeCodex().on("config/read", () => ({ layers: [{
    name, config: { mcp_servers: {
      public: { url: "https://example.test/mcp", bearer_token_env_var: "MY_MCP_SECRET", http_headers: { Authorization: "fixture" } },
      private: { url: "https://user:password@example.test/private?token=secret" },
    } }, version: "v",
  }] })).on("config/batchWrite", () => ({ status: "ok" }));
  const { rpc } = await connect(fake.connector);
  onTestFinished(() => rpc.close());
  const view = await codexMcpConfig(rpc, cwd);
  expect(view.rows[0]).toMatchObject({ name: "public", scope: "user", endpoint: "https://example.test", credentialsSet: true });
  expect(JSON.stringify(view)).not.toMatch(/MY_MCP_SECRET|password|token=secret|\/private/);
  const run = vi.fn();
  await changeCodexMcp(rpc, run, { action: "save", scope: "user", name: "public", version: "v",
    transport: { type: "http", url: "https://other.test/mcp" } }, cwd);
  expect(fake.calls("config/batchWrite")).toEqual([{
    filePath: name.file, expectedVersion: "v", edits: [
      { keyPath: 'mcp_servers."public".url', value: "https://other.test/mcp", mergeStrategy: "replace" },
      { keyPath: 'mcp_servers."public".bearer_token_env_var', value: null, mergeStrategy: "replace" },
      { keyPath: 'mcp_servers."public".http_headers', value: null, mergeStrategy: "replace" },
    ],
  }]);
  expect(run).not.toHaveBeenCalled();
  await expect(changeCodexMcp(rpc, run, { action: "remove", scope: "user", name: "public", version: "old", confirmed: true }, cwd))
    .rejects.toThrow("changed");
});

it("binds Codex stdio arguments and environment settings to the current executable", async () => {
  const fake = new FakeCodex().on("config/read", () => ({ layers: [{
    name, config: { mcp_servers: { fixture: { command: "node", args: ["--token", "value"],
      env: { TOKEN: "value" }, env_vars: ["OTHER_TOKEN"] } } }, version: "v",
  }] })).on("config/batchWrite", () => ({ status: "ok" }));
  const { rpc } = await connect(fake.connector);
  onTestFinished(() => rpc.close());
  const save = (transport: { command?: string; args?: string[] }) => changeCodexMcp(rpc, vi.fn(),
    { action: "save", scope: "user", name: "fixture", version: "v", transport: { type: "stdio", ...transport } }, cwd);
  const edit = (key: string, value: string | string[] | null) =>
    ({ keyPath: 'mcp_servers."fixture".' + key, value, mergeStrategy: "replace" });
  await save({ command: "node" });
  await save({ command: "replacement" });
  await save({ command: "replacement", args: ["--fresh"] });
  expect(fake.calls("config/batchWrite")).toEqual([
    { filePath: name.file, expectedVersion: "v", edits: [edit("command", "node")] },
    { filePath: name.file, expectedVersion: "v", edits: [
      edit("command", "replacement"), edit("args", null), edit("env", null), edit("env_vars", null),
    ] },
    { filePath: name.file, expectedVersion: "v", edits: [
      edit("command", "replacement"), edit("args", ["--fresh"]), edit("env", null), edit("env_vars", null),
    ] },
  ]);
});

it("uses Codex’s hook identity and refuses trust for a changed or managed command", async () => {
  const dir = folder(), file = join(dir, "hooks.json"), configFile = join(dir, "config.toml");
  writeFileSync(file, '{"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"echo fixture"}]}]}}');
  const hook = {
    key: file + ":pre_tool_use:0:0", currentHash: "sha256:before", eventName: "preToolUse",
    handlerType: "command", command: "echo fixture", sourcePath: file, source: "user",
    matcher: "Bash", trustStatus: "untrusted", enabled: true, isManaged: false,
  };
  const fake = new FakeCodex().on("config/read", () => ({ layers: [{ name: { ...name, file: configFile }, config: {}, version: "file" }] }))
    .on("hooks/list", () => ({ data: [{ hooks: [hook], warnings: [], errors: [] }] }))
    .on("config/value/write", () => ({ status: "ok" }));
  const { rpc } = await connect(fake.connector);
  onTestFinished(() => rpc.close());
  const [row] = (await codexHooks(rpc, cwd, [])).rows;
  expect(row).toMatchObject({ summary: "echo", trust: "untrusted", event: "PreToolUse", canShowDetails: true });
  const action = { action: "trust", id: row!.id, version: row!.version, confirmed: true } as const;
  hook.currentHash = "sha256:after";
  await expect(changeCodexHook(rpc, cwd, action)).rejects.toThrow("changed");
  const fresh = (await codexHooks(rpc, cwd, [])).rows[0]!;
  const target = { id: fresh.id, version: fresh.version, confirmed: true } as const;
  const shown = await revealCodexHook(rpc, cwd, target);
  await changeCodexHook(rpc, cwd, { ...action, version: fresh.version, proof: shown.proof });
  expect(fake.calls("config/value/write")).toEqual([{
    filePath: configFile, expectedVersion: "file", keyPath: "hooks.state." + JSON.stringify(hook.key) + ".trusted_hash",
    value: "sha256:after", mergeStrategy: "replace",
  }]);
  hook.isManaged = true;
  await expect(changeCodexHook(rpc, cwd, { ...action, version: fresh.version })).rejects.toThrow("managed");
});

it("keeps inline and plugin hook commands with credentials out of inspection", async () => {
  const hook = { key: "C:/fake/config.toml:stop:0:0", currentHash: "native", eventName: "stop",
    handlerType: "command", command: "script --api-key cleartext-fixture", sourcePath: "C:/fake/config.toml",
    source: "user", matcher: "", enabled: true, isManaged: false, trustStatus: "untrusted" };
  const fake = new FakeCodex().on("config/read", () => ({ layers: [{ name, config: {}, version: "user" }] }))
    .on("hooks/list", () => ({ data: [{ hooks: [hook, { ...hook, key: "plugin", source: "plugin" }], errors: [], warnings: [] }] }));
  const { rpc } = await connect(fake.connector);
  onTestFinished(() => rpc.close());
  const { rows } = await codexHooks(rpc, cwd, []);
  expect(rows).toMatchObject(Array(2).fill({ nativeReview: true, canShowDetails: false, summary: "script" }));
  expect(JSON.stringify(rows)).not.toContain("cleartext-fixture");
  for (const { id, version } of rows)
    await expect(revealCodexHook(rpc, cwd, { id, version, confirmed: true })).rejects.toThrow("review in Codex");
});

it.each([
  { command: '"C:/private-directory/bin/curl.exe" -u alice:private-value https://example.test', executable: "curl.exe" },
  { command: "script", commandWindows: "script.exe --token private-value", executable: "script" },
  { command: "script https://example.test/?key=private-value", executable: "script" },
])("requires confirmation to disclose a file-backed command (%j)", async ({ executable, ...definition }) => {
  const dir = folder(), file = join(dir, "hooks.json");
  writeFileSync(file, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", ...definition }] }] } }));
  const hook = { key: file + ":stop:0:0", currentHash: "native", eventName: "stop", handlerType: "command",
    command: definition.command, sourcePath: file, source: "user", matcher: "", enabled: false, isManaged: false, trustStatus: "untrusted" };
  const fake = new FakeCodex().on("config/read", () => ({ layers: [{ name: { ...name, file: join(dir, "config.toml") }, config: {}, version: "user" }] }))
    .on("hooks/list", () => ({ data: [{ hooks: [hook], errors: [], warnings: [] }] }))
    .on("config/value/write", () => ({ status: "ok" }));
  const { rpc } = await connect(fake.connector);
  onTestFinished(() => rpc.close());
  const [row] = (await codexHooks(rpc, dir, [])).rows;
  expect(row).toMatchObject({ nativeReview: false, canShowDetails: true, summary: executable, editable: true });
  expect(row).not.toHaveProperty("definition");
  expect(row).not.toHaveProperty("review");
  expect(JSON.stringify(row)).not.toMatch(/private-value|private-directory|alice|example\.test/);
  const target = { id: row!.id, version: row!.version, confirmed: true } as const;
  await expect(changeCodexHook(rpc, dir, { ...target, action: "trust" })).rejects.toThrow("Show the hook details");
  await expect(changeCodexHook(rpc, dir, { ...target, action: "toggle", enabled: true })).rejects.toThrow("Show the hook details");
  expect(fake.calls("config/value/write")).toEqual([]);
  const shown = await revealCodexHook(rpc, dir, target);
  expect(shown.definition).toEqual({ type: "command", ...definition });
  expect(shown.review[0]).toContain("private-value");
  await changeCodexHook(rpc, dir, { ...target, action: "trust", proof: shown.proof });
  await changeCodexHook(rpc, dir, { ...target, action: "toggle", enabled: true, proof: shown.proof });
  expect(fake.calls("config/value/write")).toMatchObject([{ value: "native" }, { value: true }]);
});

it("adds, edits and reviews Codex MCP tool hooks in hooks.json", async () => {
  const dir = folder(), file = join(dir, "hooks.json");
  const definition = { type: "mcp_tool", server: "docs", tool: "lookup", timeout: 30 } as const;
  const hook = { key: file + ":post_tool_use:0:0", currentHash: "before", eventName: "postToolUse",
    handlerType: "mcpTool", server: "docs", tool: "lookup", sourcePath: file, source: "user",
    matcher: "", trustStatus: "untrusted", enabled: true, isManaged: false };
  const fake = new FakeCodex().on("config/read", () => ({ layers: [
    { name: { ...name, file: join(dir, "config.toml") }, config: {}, version: "file" },
  ] })).on("hooks/list", () => ({ data: [{ hooks: hook.currentHash ? [hook] : [], warnings: [], errors: [] }] }))
    .on("config/value/write", () => ({ status: "ok" }));
  const { rpc } = await connect(fake.connector);
  onTestFinished(() => rpc.close());
  const save = { action: "save", event: "PostToolUse", scope: "user", matcher: "", confirmed: true, definition } as const;
  hook.currentHash = "";
  await changeCodexHook(rpc, dir, save);
  writeFileSync(file, readFileSync(file, "utf8").replace('"timeout":', '"input": {"query": "private fixture"}, /* Explanation for timeout */ "timeout":'));
  hook.currentHash = "before";
  const inventory = await codexHooks(rpc, dir, []);
  const [row] = inventory.rows;
  expect(inventory.types).toEqual(["command", "mcp_tool"]);
  expect(row).toMatchObject({ editable: true, canShowDetails: true, trust: "untrusted" });
  expect(JSON.stringify(inventory)).not.toContain("private fixture");
  const target = { id: row!.id, version: row!.version, confirmed: true } as const;
  const shown = await revealCodexHook(rpc, dir, target);
  expect(shown.review[0]).toContain("private fixture");
  expect(shown.definition).toEqual(definition);
  const edited = { ...definition, timeout: 45 };
  await changeCodexHook(rpc, dir, { ...save, ...target, definition: edited, proof: shown.proof });
  const updated = readFileSync(file, "utf8");
  expect(updated).toContain("/* Explanation for timeout */");
  expect(JSON.parse(updated.replace("/* Explanation for timeout */", "")).hooks.PostToolUse[0].hooks).toEqual([{ ...edited, input: { query: "private fixture" } }]);
  hook.currentHash = "after";
  const trust = { action: "trust", id: hook.key, version: "before", confirmed: true } as const;
  await expect(changeCodexHook(rpc, dir, trust)).rejects.toThrow("changed");
  const version = (await codexHooks(rpc, dir, [])).rows[0]!.version;
  const reviewed = await revealCodexHook(rpc, dir, { ...target, version });
  await changeCodexHook(rpc, dir, { ...trust, version, proof: reviewed.proof });
  expect(fake.calls("config/value/write")).toMatchObject([{ value: "after" }]);
});

it.each([
  'memories = { use_memories = true }\nmcp_servers = { docs = { url = "https://example.test/mcp" } }\n',
  'memories.use_memories = true\nmcp_servers.docs.url = "https://example.test/mcp"\n',
  'memories.use_memories = true\n[mcp_servers]\ndocs.url = "https://example.test/mcp"\n',
])("shows unsafe project TOML as read-only with its native file", async source => {
  const dir = folder(), file = join(dir, "config.toml");
  writeFileSync(file, source);
  const fake = new FakeCodex().on("config/read", () => ({ layers: [{
    name: { type: "project", dotCodexFolder: dir }, version: "native",
    config: { memories: { use_memories: true }, mcp_servers: { docs: { url: "https://example.test/mcp" } } },
  }], origins: {} }));
  const { rpc } = await connect(fake.connector);
  onTestFinished(() => rpc.close());
  const [row] = (await codexMcpConfig(rpc, dir)).rows;
  expect(row).toMatchObject({ name: "docs", file, editable: false, version: undefined });
  const [layer] = await configLayers(rpc, dir);
  expect(layer).toMatchObject({ file, version: undefined, values: { "memories.use_memories": "true" } });
  const { version } = readVersionedText(file);
  await expect(changeCodexMcp(rpc, vi.fn(), { action: "remove", name: "docs", scope: "project", layerFile: file, version, confirmed: true }, dir))
    .rejects.toThrow("Open the configuration file");
  await expect(writeConfigValue(rpc, dir, { scope: "project", file, version, key: "memories.use_memories", value: "false" }))
    .rejects.toThrow("Open the configuration file");
  expect(readFileSync(file, "utf8")).toBe(source);
});

it("reads and writes native Codex preset slots", async () => {
  const fake = new FakeCodex().on("config/read", () => ({ layers: [
    { name, version: "preset-config", config: { tui: { quick_dials: { "3": { input: "/compact", label: "Compact" } } } } },
  ] })).on("config/value/write", () => ({ status: "ok" }));
  const { rpc } = await connect(fake.connector);
  onTestFinished(() => rpc.close());
  expect(await codexPresets(rpc)).toEqual({ version: "preset-config", presets: [{ slot: 3, input: "/compact", label: "Compact" }] });
  await changeCodexPreset(rpc, { slot: 3, preset: null, version: "preset-config" });
  expect(fake.calls("config/value/write")[0]).toMatchObject({ keyPath: 'tui.quick_dials."3"', value: null, expectedVersion: "preset-config" });
});

it("pages MCP inventory for the selected thread and returns names without URIs", async () => {
  const fake = new FakeCodex().on("mcpServerStatus/list", ({ cursor }) => !cursor ? { nextCursor: "more", data: [{ name: "local" }] }
    : ({ nextCursor: null, data: [{
    name: "docs", tools: { look_up: { description: "Find a page" } },
    resources: [{ name: "public", uri: "file:///docs" }, { name: "private", uri: "https://example.test/mcp/s3cr3t" },
      { name: "echoes uri", uri: "https://example.test/mcp/short", description: "See https://example.test/mcp/short" },
      { name: "example:credential", uri: "example:credential" },
      { name: "https://example.test/docs/short", uri: "file:///docs/internal" }],
    resourceTemplates: [{ name: "page", uriTemplate: "https://example.test/{page}/token" }],
  }] }));
  const { rpc } = await connect(fake.connector);
  onTestFinished(() => rpc.close());
  const mcp = new CodexMcp();
  await expect(mcp.status(rpc, "thr")).resolves.toMatchObject([{ name: "local" }, { name: "docs" }]);
  const inventory = await mcp.details(rpc, "thr", "docs");
  expect(inventory.tools).toEqual([{ name: "look_up", description: "Find a page" }]);
  expect(inventory.resources).toEqual([{ name: "public" }, { name: "private" },
    { name: "echoes uri", description: "See [hidden]" }, { name: "page", template: true }]);
  expect(JSON.stringify(inventory)).not.toMatch(/s3cr3t|example.test|file:\/\/\/|example:credential/);
  expect(fake.calls("mcpServerStatus/list")).toEqual([
    ...[null, "more"].map(cursor => ({ threadId: "thr", detail: "toolsAndAuthOnly", cursor })),
    ...[null, "more"].map(cursor => ({ threadId: "thr", serverName: "docs", detail: "full", cursor })),
  ]);
});

it("refuses inline and plugin MCP hook trust when the native inventory omits the input", async () => {
  const hook = { key: "C:/fake/config.toml:stop:0:0", currentHash: "native", eventName: "stop",
    handlerType: "mcpTool", server: "docs", tool: "lookup", sourcePath: "C:/fake/config.toml", source: "user",
    matcher: "", enabled: false, isManaged: false, trustStatus: "untrusted" };
  const fake = new FakeCodex().on("config/read", () => ({ layers: [{ name, config: {}, version: "user" }] }))
    .on("hooks/list", () => ({ data: [{ hooks: [hook, { ...hook, key: "plugin", source: "plugin" }], errors: [], warnings: [] }] }));
  const { rpc } = await connect(fake.connector);
  onTestFinished(() => rpc.close());
  const { rows } = await codexHooks(rpc, cwd, []);
  for (const row of rows) {
    expect(row.nativeReview).toBe(true);
    await expect(changeCodexHook(rpc, cwd, { action: "trust", id: row.id, version: row.version, confirmed: true })).rejects.toThrow("full definition");
    await expect(changeCodexHook(rpc, cwd, { action: "toggle", id: row.id, version: row.version,
      enabled: true, confirmed: true })).rejects.toThrow("full definition");
  }
  expect(fake.calls("config/value/write")).toEqual([]);
});

it("uses the exact Codex MCP layer and removes nested credential tables in the same replacement", async () => {
  const root = folder(), outer = join(root, ".codex"), inner = join(root, "nested", ".codex");
  const source = '[mcp_servers.docs]\nurl = "https://example.test/mcp"\n[mcp_servers.docs.http_headers]\nAuthorization = "private"\n';
  for (const dir of [outer, inner]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.toml"), source);
  }
  const fake = new FakeCodex().on("config/read", () => ({ layers: [outer, inner].map(dotCodexFolder => ({
    name: { type: "project", dotCodexFolder }, config: { mcp_servers: { docs: { url: "https://example.test/mcp",
      http_headers: { Authorization: "private" } } } }, version: "same",
  })) }));
  const { rpc } = await connect(fake.connector);
  onTestFinished(() => rpc.close());
  const layerFile = join(inner, "config.toml");
  const row = (await codexMcpConfig(rpc, root)).rows.find(row => row.layerFile === layerFile)!;
  await changeCodexMcp(rpc, vi.fn(), { action: "save", name: "docs", scope: "project", layerFile, version: row.version,
    transport: { type: "http", url: "https://example.test/new-path" } }, root);
  expect(readFileSync(join(outer, "config.toml"), "utf8")).toBe(source);
  expect(readFileSync(layerFile, "utf8")).toBe('[mcp_servers.docs]\nurl = "https://example.test/new-path"\n');
});

it("removes Codex stdio credentials from project TOML and keeps explicitly re-entered arguments", async () => {
  const dir = folder(), file = join(dir, "config.toml");
  writeFileSync(file, '[mcp_servers.fixture]\ncommand = "old"\nargs = ["old-arg"]\nenv_vars = ["TOKEN"]\nstartup_timeout_sec = 10\n' +
    '[mcp_servers.fixture.env]\nTOKEN = "old-value"\n');
  const fake = new FakeCodex().on("config/read", () => ({ layers: [{
    name: { type: "project", dotCodexFolder: dir }, version: "native",
    config: { mcp_servers: { fixture: { command: "old", args: ["old-arg"], env_vars: ["TOKEN"], env: { TOKEN: "old-value" } } } },
  }] }));
  const { rpc } = await connect(fake.connector);
  onTestFinished(() => rpc.close());
  const [row] = (await codexMcpConfig(rpc, dir)).rows;
  await changeCodexMcp(rpc, vi.fn(), { action: "save", name: "fixture", scope: "project", layerFile: file, version: row!.version,
    transport: { type: "stdio", command: "new", args: ["new-arg"] } }, dir);
  expect(readFileSync(file, "utf8")).toBe('[mcp_servers.fixture]\ncommand = "new"\nargs = ["new-arg"]\nstartup_timeout_sec = 10\n');
});
