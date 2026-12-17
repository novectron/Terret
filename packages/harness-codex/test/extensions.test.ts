import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { CodexHarness } from "../src/harness.ts";
import { FakeCodex } from "./fake-codex.ts";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "terret-codex-extensions-"));
  const fake = new FakeCodex().on("initialize", () => ({ codexHome: root }));
  const cli = new CodexHarness({ log() {} }, { connector: fake.connector });
  onTestFinished(async () => { await cli.dispose(); rmSync(root, { recursive: true, force: true }); });
  return { cli, fake, root };
}

it("shows standalone and configured roles, imports only detected subagents", async () => {
  const { cli, fake, root } = setup();
  mkdirSync(join(root, "agents"));
  writeFileSync(join(root, "agents", "fixture.toml"), 'name = "custom"\ndescription = "Fixture"\ndeveloper_instructions = "Inspect fixtures."\n');
  const item = { itemType: "SUBAGENTS", cwd: null, description: "", details: { subagents: [{ name: "reviewer" }] } };
  fake.on("config/read", () => ({ layers: [{ name: { type: "user", file: join(root, "config.toml") }, version: "v",
    config: { agents: { max_threads: 4, legacy: { config_file: "legacy.toml" } } } }] }));
  fake.on("externalAgentConfig/detect", () => ({ items: [item, { itemType: "CONFIG", cwd: null }] }));
  fake.on("externalAgentConfig/import", () => {
    fake.notify("externalAgentConfig/import/completed", { importId: "test",
      itemTypeResults: [{ itemType: "SUBAGENTS", successes: [{ target: "reviewer" }], failures: [] }] });
    return { importId: "test" };
  });
  const list = await cli.extensions("agents");
  expect(list.rows.map(r => r.name)).toEqual(["default", "worker", "explorer", "legacy", "custom"]);
  expect(list.rows.at(-1)).toMatchObject({ file: join(root, "agents", "fixture.toml"), scope: "user" });
  expect(list.imports).toEqual([{ scope: "user", names: ["reviewer"] }]);
  expect(await cli.changeExtension({ type: "import", scope: "user", names: ["reviewer"] })).toContain("Imported 1");
  expect(fake.calls("externalAgentConfig/import").at(-1)).toEqual({ migrationItems: [item] });
  await expect(cli.changeExtension({ type: "import", scope: "user", names: ["other"] })).rejects.toThrow("changed");
  expect(fake.calls("config/value/write")).toEqual([]);
});

it("gates Codex plugin actions, pins confirmation to the marketplace and checks the file version", async () => {
  const { cli, fake, root } = setup(), file = join(root, "config.toml");
  const plugin = { name: "helper", id: "helper@fixture", enabled: false, installed: false, availability: "AVAILABLE", installPolicy: "AVAILABLE",
    source: { type: "git", url: "https://alice:private@example.test/token-path?key=secret#fragment" } };
  fake.on("plugin/list", () => ({ marketplaces: [{ name: "fixture", path: null, plugins: [plugin] }] }));
  expect(await cli.extensions("plugins")).toMatchObject({ rows: [{ install: true }] });
  fake.on("plugin/install", () => ({}));
  const row = (await cli.extensions("plugins")).rows[0]!;
  const install = { type: "install", name: row.name, id: row.id, sourceFingerprint: row.sourceFingerprint!, confirmed: true } as const;
  expect(row.source).toBe("fixture (git)");
  expect(JSON.stringify(row)).not.toMatch(/alice|private|example\.test|token-path|secret|fragment/);
  expect(row.sourceFingerprint).toMatch(/^[a-f0-9]{64}$/);
  plugin.source.url += "-changed";
  await expect(cli.changeExtension(install)).rejects.toThrow("Confirm");
  plugin.source.url = plugin.source.url.replace(/-changed$/, "");
  expect(await cli.changeExtension(install)).toContain("next start");
  expect(fake.calls("plugin/install")).toEqual([{ pluginName: "helper", remoteMarketplaceName: "fixture" }]);

  plugin.installed = true;
  fake.on("config/read", () => ({ layers: [{ name: { type: "user", file }, version: "v", config: {} }], origins: {} }));
  fake.on("config/value/write", () => ({ status: "ok" }));
  const toggle = { id: row.id, scope: "user", type: "toggle", kind: "plugins", enabled: true, version: "v" } as const;
  await expect(cli.changeExtension({ ...toggle, version: "old" })).rejects.toThrow("changed");
  for (const enabled of [true, false]) {
    expect(await cli.changeExtension({ ...toggle, enabled })).toContain("next start");
    expect(fake.calls("config/value/write").at(-1)).toEqual({ filePath: file, expectedVersion: "v",
      keyPath: 'plugins."helper@fixture".enabled', mergeStrategy: "replace", value: enabled });
  }
});

it("pins Codex updates to the selected source and treats a managed catalog path as read-only", async () => {
  const { cli, fake, root } = setup(), file = join(root, "config.toml"), path = join(root, "marketplace.json");
  const plugin = { name: "helper", id: "helper@fixture", enabled: true, installed: true, availability: "AVAILABLE",
    installPolicy: "AVAILABLE", source: { type: "git", url: "https://example.test/repo", path: "plugins/one", refName: "main" } };
  fake.on("config/read", () => ({ layers: [
    { name: { type: "user", file }, version: "v", config: {} },
    { name: { type: "system", file: join(root, "system.toml") }, config: { marketplaces: { fixture: { source: "fixture", source_type: "git" } } } },
  ], origins: {} }));
  fake.on("plugin/list", () => ({ marketplaces: [{ name: "fixture", path, plugins: [plugin] }] }));
  fake.on("plugin/read", () => ({ plugin: { marketplaceName: "fixture", marketplacePath: path, summary: plugin } }));
  fake.on("plugin/install", () => ({}));
  fake.on("marketplace/upgrade", () => { plugin.source.path = "plugins/replacement"; return { errors: [] }; });
  const inventory = await cli.extensions("plugins");
  expect(inventory.marketplaces).toMatchObject([{ name: "fixture", scope: "system", editable: false }]);
  const row = inventory.rows[0]!;
  await expect(cli.changeExtension({ type: "pluginUpdate", id: row.id, scope: "user", confirmed: true,
    sourceFingerprint: row.sourceFingerprint })).rejects.toThrow("different source");
  expect(fake.calls("plugin/install")).toEqual([]);
});

it("selects skills by native path and reflects the effective preference", async () => {
  const { cli, fake, root } = setup();
  const path = join(root, "demo", "SKILL.md");
  fake.on("skills/list", () => ({ data: [{ skills: [{ path, name: "demo", scope: "user", enabled: false }] }] }));
  expect((await cli.extensions("skills")).rows).toMatchObject([{ id: path, enabled: false, toggle: true }]);
  fake.on("skills/config/write", p => ({ effectiveEnabled: p.enabled }));
  for (const enabled of [true, false]) {
    expect(await cli.changeExtension({ type: "toggle", kind: "skills", id: path, scope: "user", enabled })).toContain("next start");
    expect(fake.calls("skills/config/write").at(-1)).toEqual({ enabled, path });
  }
  fake.on("skills/config/write", () => ({ effectiveEnabled: false }));
  expect(await cli.changeExtension({ type: "toggle", kind: "skills", id: path, scope: "user", enabled: true })).toMatch(/precedence on next start/i);
  await expect(cli.changeExtension({ type: "toggle", kind: "skills", id: "other", scope: "user", enabled: true })).rejects.toThrow("catalog");
});

it("reads and saves project agents directly and resolves user agents from the writable user layer", async () => {
  const { cli, fake, root } = setup();
  const project = join(root, "project");
  mkdirSync(join(project, ".codex", "agents"), { recursive: true });
  mkdirSync(join(root, "agents"));
  const filename = "reviewer.toml";
  const text = 'name = "reviewer"\ndescription = "Check work"\ndeveloper_instructions = "Review carefully."\n';
  writeFileSync(join(project, ".codex", "agents", filename), text);
  writeFileSync(join(root, "agents", filename), text);
  fake.on("config/read", () => { throw new Error("No native config available"); });
  const projectAgent = await cli.agentFiles.read("project", project, filename);
  expect(projectAgent.text).toBe(text);
  await cli.agentFiles.save("project", project, filename, projectAgent.version, text.replace("Check work", "Check edits"));
  expect((await cli.agentFiles.read("project", project, filename)).text).toContain("Check edits");
  expect(fake.calls("config/read")).toEqual([]);
  fake.on("config/read", () => ({ layers: [{ name: { type: "user", file: join(root, "config.toml") } }] }));
  expect((await cli.agentFiles.read("user", project, filename)).text).toBe(text);
  expect(fake.calls("config/read")).toEqual([{ cwd: project, includeLayers: true }]);
  expect(fake.calls("configRequirements/read")).toEqual([]);
});

it("reports whether the inspector app has a boolean setting, returns its version, and checks version on configure", async () => {
  const { cli, fake, root } = setup();
  const plugin = { name: "helper", id: "helper@fixture", enabled: true, installed: true, availability: "AVAILABLE" };
  fake.on("plugin/list", () => ({ marketplaces: [{ name: "fixture", plugins: [plugin] }] }));
  fake.on("config/read", () => ({ layers: [{ name: { type: "user", file: join(root, "config.toml") }, version: "v",
    config: { apps: { search: { enabled: false, unrelated: "private" } } } }] }));
  fake.on("plugin/read", () => ({ plugin: { skills: [], hooks: [], mcpServers: [], apps: [{ id: "search", name: "Search" }, { id: "calendar", name: "Calendar" }] } }));
  fake.on("config/value/write", () => ({ status: "ok" }));
  const { rows: [row] } = await cli.extensions("plugins");
  expect(await cli.inspectExtension(row!.id, "user")).toMatchObject({
    version: "v",
    options: [
      { key: "search", label: "Search", choices: ["on", "off"], configured: true, value: "off" },
      { key: "calendar", label: "Calendar", choices: ["on", "off"], configured: false },
    ],
  });
  await expect(cli.changeExtension({ type: "pluginConfigure", id: row!.id, scope: "user", key: "search", value: "on" }))
    .rejects.toThrow("user config changed");
  await expect(cli.changeExtension({ type: "pluginConfigure", id: row!.id, scope: "user", key: "search", value: "on", version: "stale" }))
    .rejects.toThrow("user config changed");
  await cli.changeExtension({ type: "pluginConfigure", id: row!.id, scope: "user", key: "search", value: "on", version: "v" });
  expect(fake.calls("config/value/write").at(-1)).toMatchObject({
    filePath: join(root, "config.toml"), expectedVersion: "v", keyPath: 'apps."search".enabled', value: true,
  });
});
