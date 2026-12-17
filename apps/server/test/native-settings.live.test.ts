import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { resolveClaude } from "../../../packages/harness-claude/src/resolve.ts";
import { CodexHarness } from "../../../packages/harness-codex/src/harness.ts";
import { resolveCodex } from "../../../packages/harness-codex/src/resolve.ts";
import { connect, processConnector } from "../../../packages/harness-codex/src/connection.ts";
import type { ConfigReadResponse } from "../../../packages/harness-codex/src/generated/protocol.ts";
import { describe, expect, it, onTestFinished, vi } from "vitest";

/** No prompts or sign-in. All CLI files, including caches, belong to the fixture. */
function folders() {
  const root = mkdtempSync(join(tmpdir(), "mgr-configuration-"));
  for (const key of ["HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"])
    vi.stubEnv(key, root);
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(root, "claude-home"));
  vi.stubEnv("CODEX_HOME", join(root, "codex-home"));
  vi.stubEnv("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");
  const cwd = join(root, "project");
  for (const dir of [cwd, process.env.CLAUDE_CONFIG_DIR!, process.env.CODEX_HOME!]) mkdirSync(dir);
  onTestFinished(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true, maxRetries: 12 }); });
  return { cwd, root, ctx: { log() {} } };
}

describe.skipIf(process.env.TERRET_LIVE !== "1")("Native settings in isolated CLI homes", () => {
  it("reads Codex layers and saves a versioned user default to the reported TOML file", async () => {
    const executable = resolveCodex()?.file;
    const { cwd, ctx } = folders();
    const file = join(process.env.CODEX_HOME!, "config.toml");
    writeFileSync(file, 'model_reasoning_effort = "low"\n');
    const cli = new CodexHarness(ctx, { executable });
    try {
      const layer = (await cli.configuration.layers(cwd)).find(l => l.scope === "user")!;
      expect(layer).toMatchObject({ version: expect.any(String), values: { model_reasoning_effort: "low" } });
      const edit = { file: layer.file!, scope: "user", version: layer.version!, key: "model_reasoning_effort", value: "high" } as const;
      await cli.configuration.write(cwd, edit);
      expect(readFileSync(file, "utf8")).toContain('"high"');
      await expect(cli.configuration.write(cwd, { ...edit, value: "medium" })).rejects.toThrow("changed");
      const fresh = (await cli.configuration.layers(cwd)).find(l => l.scope === "user")!;
      expect(fresh.values.model_reasoning_effort).toBe("high");
      await cli.configuration.write(cwd, { ...edit, value: null, version: fresh.version! });
      expect(readFileSync(file, "utf8")).not.toContain("model_reasoning_effort");
    } finally { await cli.dispose(); }
  }, 90_000);

  it("reads a trusted Codex project override and checks the native project's write support", async () => {
    const launch = resolveCodex()!;
    const { cwd, ctx } = folders();
    execFileSync("git", ["init", "--quiet"], { cwd });
    mkdirSync(join(cwd, ".codex"));
    const projectFile = join(cwd, ".codex", "config.toml");
    writeFileSync(projectFile, 'model_reasoning_effort = "medium"\n');
    const userFile = join(process.env.CODEX_HOME!, "config.toml");
    const user = 'model_reasoning_effort = "low"\n[projects.' + JSON.stringify(cwd) + ']\ntrust_level = "trusted"\n';
    writeFileSync(userFile, user);
    const cli = new CodexHarness(ctx, { executable: launch.file });
    try {
      const layers = await cli.configuration.layers(cwd);
      const project = layers.find(l => l.scope === "project" && l.values.model_reasoning_effort)!;
      expect(layers.find(l => l.scope === "user")?.overridden.model_reasoning_effort).toBe(project.label);
      expect(project).toMatchObject({ note: expect.stringContaining("Memory uses this project"), version: expect.any(String) });
      const connection = await connect(processConnector(launch));
      try {
        const { layers: nativeLayers } = await connection.rpc.request<ConfigReadResponse>("config/read", { cwd, includeLayers: true });
        const expectedVersion = nativeLayers!.find(l => l.name.type === "project" && join(l.name.dotCodexFolder, "config.toml") === project.file)?.version;
        expect(expectedVersion).toBeTypeOf("string");
        const edit = { keyPath: "model_reasoning_effort", value: "high", mergeStrategy: "replace" };
        const target = { filePath: project.file, expectedVersion };
        await expect(connection.rpc.request("config/value/write", { ...edit, ...target })).rejects.toThrow(/user config/i);
        await expect(connection.rpc.request("config/batchWrite", { edits: [edit], ...target })).rejects.toThrow(/user config/i);
      } finally { await connection.rpc.close(); }
      expect(readFileSync(projectFile, "utf8")).toContain('"medium"');
      expect(readFileSync(userFile, "utf8")).toBe(user);
    } finally { await cli.dispose(); }
  }, 90_000);

  it("saves local output style and per-model user effort through Claude's own writer", async () => {
    const executable = resolveClaude();
    if (!executable) throw new Error("Missing installed Claude Code executable");
    const { cwd, ctx } = folders();
    const cli = new ClaudeHarness(ctx, { executable });
    const local = join(cwd, ".claude", "settings.local.json"), user = join(process.env.CLAUDE_CONFIG_DIR!, "settings.json");
    await cli.configuration.write(cwd, { scope: "local", key: "outputStyle", file: local, version: "missing", value: "Learning" }, {
      chatDirectory: cwd, readLayers: () => cli.configuration.layers(cwd), applyLive: async () => false,
    });
    expect(JSON.parse(readFileSync(local, "utf8")).outputStyle).toBe("Learning");
    await cli.configuration.write(cwd, { scope: "user", key: "modelEffort", model: "sonnet", file: user, version: "missing", value: "high" }, {
      chatDirectory: cwd, readLayers: () => cli.configuration.layers(cwd), applyLive: async () => false,
    });
    expect(Object.values(JSON.parse(readFileSync(user, "utf8")).modelSettings)).toContainEqual(expect.objectContaining({ effortLevel: "high" }));
  }, 120_000);
});
