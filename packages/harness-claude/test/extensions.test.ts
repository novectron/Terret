import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { ClaudeHarness } from "../src/harness.ts";
import { changePlugin, listPlugins } from "../src/extensions.ts";
import { fakeQueryFactory } from "./fake-query.ts";

it("discovers native subagents and skills without a prompt, and reloads the running query", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "extension-discovery-"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(cwd, "cli"));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  });
  const fake = fakeQueryFactory();
  const supportedAgents = vi.fn(async () => [{ name: "Explore", description: "Search" }, { name: "acme:review", description: "Review" }]);
  const reloadPlugins = vi.fn(async () => ({ error_count: 0 }));
  const reloadSkills = vi.fn(async () => ({ skills: [{ name: "polish", description: "Polish" }] }));
  const cli = new ClaudeHarness({ log() {} }, { executable: process.execPath,
    query: params => Object.assign(fake.factory(params), { supportedAgents, reloadPlugins, reloadSkills }) });
  expect((await cli.extensions("agents", cwd, cwd)).rows).toMatchObject([
    { name: "Explore", scope: "Built-in" }, { name: "acme:review", source: "acme", scope: "Plugin" },
  ]);
  expect(fake.last().inputs).toEqual([]);
  expect(fake.last().closed).toBe(true);
  expect((await cli.extensions("skills", undefined, cwd)).rows).toMatchObject([{ name: "polish", enabled: true }]);
  const live = await cli.createSession({ cwd: ".", mode: "default" });
  onTestFinished(() => live.close());
  expect(await live.reloadExtensions!("plugins")).toBe(true);
  expect(await live.reloadExtensions!("skills")).toBe(true);
  expect(reloadPlugins).toHaveBeenCalledOnce();
  expect(reloadSkills).toHaveBeenCalledTimes(2);
  expect(fake.last().inputs).toEqual([]);
});

it("passes separate command arguments, checks the selected source, and hides unsupported actions", async () => {
  const installed = { id: "old@local", scope: "user", enabled: false };
  const available = { pluginId: "helper@local", marketplaceName: "local", name: "helper", source: { url: "https://alice:secret@example.test" } };
  let help = "  list [options]\n  marketplace   Manage sources\n  install|i <plugin>\n  enable <plugin>\n  disable [plugin]";
  const run = vi.fn(async (args: string[]) => {
    if (args[0] === "--help") return help;
    if (args[1] === "--help") return args[0] === "marketplace" ? "  add [options] <source>" : "  --available";
    if (args[0] === "list") return JSON.stringify({ installed: [installed], available: [available] });
    return "OK";
  });
  const list = await listPlugins(run);
  expect(JSON.stringify(list)).not.toContain("secret");
  expect(list).toMatchObject({ rows: [{ enabled: false, toggle: true }, { install: true, source: "local" }] });
  const install = { type: "install", id: available.pluginId, name: "helper", sourceFingerprint: list.rows[1]!.sourceFingerprint!, confirmed: true } as const;
  await expect(changePlugin(run, { ...install, sourceFingerprint: "0".repeat(64) })).rejects.toThrow("Confirm");
  expect(run.mock.calls.some(([args]) => args[0] === "install")).toBe(false);
  await changePlugin(run, install, "project");
  expect(run).toHaveBeenCalledWith(["install", "--scope", "project", "--", "helper@local"]);
  for (const enabled of [true, false]) {
    installed.enabled = !enabled;
    await changePlugin(run, { type: "toggle", id: installed.id, scope: "user", kind: "plugins", enabled });
    expect(run).toHaveBeenCalledWith([enabled ? "enable" : "disable", "--scope", "user", "--", "old@local"]);
  }
  help = "  list [options]";
  expect((await listPlugins(run)).rows).toMatchObject([{ toggle: false }, { install: false }]);
});

it("requires a reported scope for Claude marketplace removal and passes that same scope to the CLI", async () => {
  const run = vi.fn(async (args: string[]) => {
    if (args[0] === "--help") return "  list [options]\n  marketplace   Manage sources";
    if (args[1] === "--help") return args[0] === "marketplace" ? "  list [options]" : "  --json";
    if (args[0] === "list") return "[]";
    if (args[1] === "list") return JSON.stringify([{ name: "unknown" }, { name: "work", scope: "project" }]);
    return "OK";
  });
  expect((await listPlugins(run, "project")).marketplaces).toMatchObject([
    { name: "unknown", editable: false }, { name: "work", scope: "project", editable: true },
  ]);
  expect(run).toHaveBeenCalledWith(["list", "--json"]);
  expect(run).not.toHaveBeenCalledWith(["list", "--json", "--available"]);
  await expect(changePlugin(run, { type: "marketRemove", name: "unknown", confirmed: true })).rejects.toThrow("writable");
  await changePlugin(run, { type: "marketRemove", name: "work", scope: "project", confirmed: true }, "project");
  expect(run).toHaveBeenCalledWith(["marketplace", "remove", "--scope", "project", "--", "work"]);
});

it.each(["execution", "JSON"])("surfaces plugin inventory %s errors without retrying another command", async failure => {
  const run = vi.fn(async (args: string[]) => {
    if (args[0] === "--help") return "  list [options]";
    if (args[1] === "--help") return "  --available  Include marketplace plugins";
    if (!args.includes("--available")) return "[]";
    if (failure === "execution") throw new Error("Plugin inventory failed");
    return "invalid JSON";
  });
  await expect(listPlugins(run)).rejects.toThrow(failure === "execution" ? Error : SyntaxError);
  expect(run).toHaveBeenCalledWith(["list", "--json", "--available"]);
  expect(run).not.toHaveBeenCalledWith(["list", "--json"]);
});
