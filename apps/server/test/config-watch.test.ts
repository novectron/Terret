import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventChannel } from "@terret/harness-api";
import { TerretClient } from "@terret/client-sdk";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { fakeQueryFactory } from "../../../packages/harness-claude/test/fake-query.ts";
import { ConfigWatcher } from "../src/config-watch.ts";
import { configWatchRules as claudeRules } from "../../../packages/harness-claude/src/config-watch.ts";
import { configWatchRules as codexRules } from "../../../packages/harness-codex/src/config-watch.ts";

function defaultRules(home: string, env: NodeJS.ProcessEnv) {
  return [...claudeRules(home, env).map(rule => ({ ...rule, harness: "claude" })),
    ...codexRules(home, env).map(rule => ({ ...rule, harness: "codex" }))];
}
import { silentLogger } from "../src/log.ts";
import { TerretServer } from "../src/server.ts";
import { stopTestServer } from "./terminal-cleanup.ts";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

describe("ConfigWatcher", () => {
  it("refreshes only the edited project's cached model before notifying an open draft", async () => {
    const root = mkdtempSync(join(tmpdir(), "mgr-catalog-watch-"));
    const cwd = join(root, "project"), other = join(root, "other"), dataDir = join(root, "server");
    mkdirSync(join(cwd, ".claude"), { recursive: true });
    mkdirSync(other);
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(root, "user"));
    vi.stubEnv("CODEX_HOME", join(root, "codex"));
    const file = join(cwd, ".claude", "settings.json");
    let model = "first";
    writeFileSync(file, JSON.stringify({ model }));
    const initialize = vi.fn(async () => ({ models: [], commands: [], configuredModel: model }) as never);
    const harness = new ClaudeHarness({ log() {} }, { initialize });
    const server = new TerretServer({ dataDir, harnesses: [harness], watchConfig: true, logger: silentLogger });
    let client: TerretClient | undefined;
    try {
      await server.start();
      client = new TerretClient({ url: `ws://127.0.0.1:${server.port}`, token: server.token, client: { kind: "test", name: "draft" } });
      await client.connect();
      const catalog = (dir: string) => client!.request("harness.catalog", { harness: "claude", cwd: dir });
      await client.request("project.add", { path: cwd, pin: false });
      await client.request("project.add", { path: other, pin: false });
      await client.request("harness.defaultMode", { harness: "claude", cwd });
      expect((await catalog(cwd)).configuredModel).toBe("first");
      await catalog(other);
      const changed = vi.fn();
      client.on("harness.changed", changed);
      model = "second";
      writeFileSync(file, JSON.stringify({ model }));
      await vi.waitFor(() => expect(changed).toHaveBeenCalledWith({ harness: "claude", cwd }), { timeout: 5000 });
      expect((await catalog(cwd)).configuredModel).toBe("second");
      expect((await catalog(other)).configuredModel).toBe("first");
      expect(initialize).toHaveBeenCalledTimes(3);
    } finally {
      client?.close();
      await stopTestServer(server, dataDir);
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([false, true])("reports the first user settings file when the config directory starts absent (custom: %s)", async custom => {
    const home = mkdtempSync(join(tmpdir(), "mgr-home-"));
    const dir = join(home, custom ? "profile" : ".claude");
    const changed = vi.fn();
    const watcher = new ConfigWatcher(defaultRules(home, custom ? { CLAUDE_CONFIG_DIR: dir } : {}), changed, silentLogger, 40);
    cleanups.push(() => { watcher.close(); rmSync(home, { recursive: true, force: true }); });
    mkdirSync(dir);
    writeFileSync(join(dir, "settings.json"), '{"permissions":{"defaultMode":"dontAsk"}}');
    await vi.waitFor(() => expect(changed).toHaveBeenCalledWith("claude"), { timeout: 3500 });
  });

  it("detects a settings directory created before the first poll and stops polling after discovery", () => {
    const home = mkdtempSync(join(tmpdir(), "mgr-first-config-"));
    const dir = join(home, "settings");
    const changed = vi.fn();
    vi.useFakeTimers();
    try {
      const watcher = new ConfigWatcher([{ harness: "sample", dir, recursive: false, match: () => true }], changed, silentLogger, 40);
      try {
        mkdirSync(dir);
        writeFileSync(join(dir, "settings.json"), "{}");
        vi.advanceTimersByTime(4000);
        expect(changed).toHaveBeenCalledExactlyOnceWith("sample");
        expect(vi.getTimerCount()).toBe(0);
      } finally { watcher.close(); }
    } finally {
      vi.useRealTimers();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("reports config edits per harness and ignores transcripts", async () => {
    const home = mkdtempSync(join(tmpdir(), "mgr-home-"));
    mkdirSync(join(home, ".claude", "projects"), { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });
    const changed: string[] = [];
    const w = new ConfigWatcher(defaultRules(home, {}), (h) => changed.push(h), silentLogger, 50);
    cleanups.push(() => {
      w.close();
      rmSync(home, { recursive: true, force: true });
    });

    writeFileSync(join(home, ".claude", "projects", "x.jsonl"), "{}\n");
    await new Promise((r) => setTimeout(r, 300));
    expect(changed).toEqual([]);

    writeFileSync(join(home, ".claude", "settings.json"), "{}");
    writeFileSync(join(home, ".codex", "config.toml"), "model = 'x'\n");
    await vi.waitFor(() => expect(changed.sort()).toEqual(["claude", "codex"]));
  });

  it("does not reload when catalog startup rewrites Claude bookkeeping, but still reloads for MCP and settings edits", async () => {
    const profile = mkdtempSync(join(tmpdir(), "mgr-home-"));
    const config = join(profile, ".claude");
    mkdirSync(config);
    const file = join(profile, ".claude.json");
    const data = { mcpServers: { global: { command: "global", args: ["start"] } },
      projects: { work: { mcpServers: { local: { command: "local" } } } } };
    writeFileSync(file, JSON.stringify(data));
    const sdk = fakeQueryFactory();
    const harness = new ClaudeHarness({ log() {} }, {
      initialize: async cwd => {
        const prompt = new EventChannel<never>();
        const query = sdk.factory({ prompt, options: { cwd, persistSession: false } });
        const { mcpServers, projects } = data;
        writeFileSync(file, JSON.stringify({ numStartups: sdk.queries.length, mcpServers,
          projects: { work: { lastUsed: sdk.queries.length, ...projects.work }, other: { lastUsed: 1 } } }));
        prompt.close();
        query.close();
        return { models: [], commands: [] } as never;
      },
    });
    const fetch = vi.fn(() => harness.catalog(profile));
    const watcher = new ConfigWatcher(defaultRules(profile, {}), () => {
      harness.invalidate();
      void fetch();
    }, silentLogger, 40);
    cleanups.push(() => { watcher.close(); rmSync(profile, { recursive: true, force: true }); });

    await fetch();
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sdk.queries).toHaveLength(1);

    data.projects.work.mcpServers.local.command = "updated-local";
    const replacement = join(profile, ".claude-replacement");
    writeFileSync(replacement, JSON.stringify(data));
    renameSync(replacement, file);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));

    data.mcpServers.global.args.push("--verbose");
    writeFileSync(file, JSON.stringify(data));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));

    const settingsFile = join(config, "settings.local.json");
    writeFileSync(settingsFile, '{"model":"sonnet"}');
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));
    writeFileSync(settingsFile, '{"model":"sonnet"}');
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(fetch).toHaveBeenCalledTimes(4);

    const skills = join(config, "skills", "test");
    mkdirSync(skills, { recursive: true });
    writeFileSync(join(skills, "SKILL.md"), "Test skill");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(5));
  });

  it("tracks each project MCP toggle list and the output styles tree", async () => {
    const home = mkdtempSync(join(tmpdir(), "mgr-home-"));
    const styles = join(home, ".claude", "output-styles", "project");
    mkdirSync(styles, { recursive: true });
    const file = join(home, ".claude.json");
    writeFileSync(file, "{}");
    const changed = vi.fn();
    const watcher = new ConfigWatcher(defaultRules(home, {}), changed, silentLogger, 40);
    cleanups.push(() => { watcher.close(); rmSync(home, { recursive: true, force: true }); });
    const project: Record<string, string[]> = {};
    for (const [index, key] of ["disabledMcpServers", "enabledMcpjsonServers", "disabledMcpjsonServers"].entries()) {
      project[key] = ["calendar"];
      writeFileSync(file, JSON.stringify({ projects: { work: project } }));
      await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(index + 1));
    }
    writeFileSync(join(styles, "concise.md"), "Be concise.");
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(4));
    expect(changed.mock.calls).toEqual(Array.from({ length: 4 }, () => ["claude"]));
  });

  it("retries an unreadable fingerprint once without another filesystem event", async () => {
    const home = mkdtempSync(join(tmpdir(), "mgr-home-"));
    const fingerprint = vi.fn(() => "before")
      .mockImplementationOnce(() => "before")
      .mockImplementationOnce(() => { throw new SyntaxError("Partial write"); })
      .mockImplementationOnce(() => "after");
    const changed = vi.fn();
    const watcher = new ConfigWatcher([{ harness: "claude", dir: home, recursive: false,
      match: r => r === ".claude.json", fingerprint }], changed, silentLogger, 50);
    cleanups.push(() => { watcher.close(); rmSync(home, { recursive: true, force: true }); });
    writeFileSync(join(home, ".claude.json"), "{}");
    await vi.waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith("claude"));
    expect(fingerprint).toHaveBeenCalledTimes(3);

    fingerprint.mockImplementation(() => { throw new SyntaxError("Still unreadable"); });
    writeFileSync(join(home, ".claude.json"), "{");
    await vi.waitFor(() => expect(fingerprint).toHaveBeenCalledTimes(5));
    await new Promise(resolve => setTimeout(resolve, 125));
    expect(fingerprint).toHaveBeenCalledTimes(5);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("ignores Claude's plugin bookkeeping and identical rewrites, but reloads for a real plugin change", async () => {
    const home = mkdtempSync(join(tmpdir(), "mgr-home-"));
    const plugins = join(home, ".claude", "plugins");
    const synced = join(plugins, "synced", "account");
    mkdirSync(join(plugins, "store"), { recursive: true });
    mkdirSync(join(plugins, "marketplaces", "official", ".git"), { recursive: true });
    mkdirSync(synced, { recursive: true });
    writeFileSync(join(plugins, "known_marketplaces.json"), '{"official":{}}');
    writeFileSync(join(synced, ".marketplaces.json"), '{"a":1}');
    const changed: string[] = [];
    const w = new ConfigWatcher(defaultRules(home, {}), (h) => changed.push(h), silentLogger, 50);
    cleanups.push(() => {
      w.close();
      rmSync(home, { recursive: true, force: true });
    });

    // What Claude Code 2.1.335 rewrites on every start or sync round.
    writeFileSync(join(plugins, "store", "builtin.json"), `{"at":${Date.now()}}`);
    writeFileSync(join(plugins, "plugin-directory-cache-v2.json"), `{"at":${Date.now()}}`);
    writeFileSync(join(synced, ".last-complete-round"), String(Date.now()));
    writeFileSync(join(synced, ".marketplaces.json"), '{"a":1}');
    writeFileSync(join(plugins, "marketplaces", "official", ".git", "FETCH_HEAD"), String(Date.now()));
    await new Promise((r) => setTimeout(r, 400));
    expect(changed).toEqual([]);

    writeFileSync(join(plugins, "known_marketplaces.json"), '{"official":{},"team":{}}');
    await vi.waitFor(() => expect(changed).toEqual(["claude"]));
  });
});

it("reports a settings edit for the watched Claude draft project, including a newly created .claude folder", async () => {
  const home = mkdtempSync(join(tmpdir(), "mgr-draft-"));
  const cwd = join(home, "project");
  mkdirSync(cwd);
  const changed = vi.fn();
  const watcher = new ConfigWatcher(defaultRules(home, {}), changed, silentLogger, 40);
  cleanups.push(() => { watcher.close(); rmSync(home, { recursive: true, force: true }); });
  watcher.watchProject(new ClaudeHarness({ log: () => {} }), cwd);
  mkdirSync(join(cwd, ".claude"));
  writeFileSync(join(cwd, ".claude", "settings.local.json"), '{"permissions":{"defaultMode":"acceptEdits"}}');
  await vi.waitFor(() => expect(changed).toHaveBeenCalledWith("claude", cwd), { timeout: 3500 });
});
