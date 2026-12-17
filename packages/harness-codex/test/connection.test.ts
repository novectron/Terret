import type { SessionConfig } from "@terret/harness-api";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { codexUpdate } from "../src/updates.ts";
import { CodexHarness } from "../src/index.ts";
import { httpMcpServerArgs } from "../src/connection.ts";
import * as resolve from "../src/resolve.ts";
import type { LineTransport, ProcessTransport } from "../src/rpc.ts";
import { FakeCodex } from "./fake-codex.ts";

const fakeLaunch = { file: process.execPath, env: {} };
const versionArgs = ["-e", "console.log('codex-cli 0.172.0')", "--"];

const { launch } = vi.hoisted(() => ({ launch: vi.fn<(...args: ConstructorParameters<typeof ProcessTransport>) => LineTransport>() }));
vi.mock("../src/rpc.ts", async (original) => ({
  ...await original<typeof import("../src/rpc.ts")>(),
  ProcessTransport: class {
    constructor(...args: ConstructorParameters<typeof ProcessTransport>) { return launch(...args); }
  },
}));

afterEach(() => {
  launch.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("shares a single replacement when concurrent utility callers discover a closed connection", async () => {
  const fake = new FakeCodex();
  const harness = new CodexHarness({ log() {} }, { connector: fake.connector });
  onTestFinished(() => harness.dispose());
  const handle = { cwd: "C:/work", harness: "codex", nativeId: "thr" };
  await harness.history.rename(handle, "Original");
  fake.crash();
  await Promise.all(["One", "Two", "Three"].map(name => harness.history.rename(handle, name)));
  expect(fake.connections).toBe(2);
  expect(fake.calls("thread/name/set").map(call => call.name)).toEqual(["Original", "One", "Two", "Three"]);
});

describe("Codex session launch", () => {
  it("uses the exact WinGet package instead of the standalone command for a managed CLI", async () => {
    const help = vi.fn(async () => " update   Update Codex");
    const installed = { file: "C:/Microsoft/WinGet/Links/codex.exe", env: {} };
    const url = "https://example.invalid/";
    expect(await codexUpdate(installed, async name => name, help, url)).toMatchObject({
      route: "winget", source: { kind: "winget", id: "OpenAI.Codex" },
      action: { command: ["winget", "upgrade", "--id", "OpenAI.Codex", "--exact", "--source", "winget"] },
    });
    const missing = await codexUpdate(installed, async () => undefined, help, url);
    expect(missing.action?.command).toBeUndefined();
    expect(missing.action?.updateUrl).toBe(url);
    expect(missing.source).toBeUndefined();
    expect(help).not.toHaveBeenCalled();
  });

  it("uses npm for a confirmed npm CLI and leaves desktop upgrades with the app", async () => {
    const fake = new FakeCodex().on("account/read", () => ({ account: null, requiresOpenaiAuth: false }));
    vi.spyOn(resolve, "resolveCodex").mockReturnValue({ file: process.execPath, env: {
      CODEX_MANAGED_BY_NPM: "1", CODEX_MANAGED_PACKAGE_ROOT: "C:/prefix/node_modules/@openai/codex",
    } });
    const harness = new CodexHarness({ log() {} }, { connector: fake.connector, extraArgs: versionArgs });
    onTestFinished(() => harness.dispose());
    const update = await harness.updates.probe(async name => name);
    expect(update).toMatchObject({ version: "0.172.0", route: "npm",
      source: { kind: "npm", executable: "npm", package: "@openai/codex", tag: "latest" },
      action: { command: ["npm", "install", "-g", "@openai/codex", "--prefix", "C:/prefix"] } });
    const missing = await harness.updates.probe(async () => undefined);
    expect(missing?.source).toBeUndefined();
    expect(missing?.action?.command).toBeUndefined();
    expect(fake.connections).toBe(0);
    const installed = await harness.probe();
    expect((await harness.setup(installed, async name => name)).command).toBeUndefined();
    vi.mocked(resolve.resolveCodex).mockReturnValue({ file: "C:/Program Files/WindowsApps/OpenAI.Codex_1/app/resources/codex.exe", env: {} });
    const desktop = await harness.updates.probe(async name => name);
    expect(desktop?.action?.command).toBeUndefined();
    expect(desktop?.action?.hint).toContain("desktop app");
  });

  it("uses the configured executable and global argv for the version probe, account reader and session", async () => {
    const fake = new FakeCodex().on("account/read", () => ({ account: null, requiresOpenaiAuth: false }));
    launch.mockImplementation(fake.connector);
    const harness = new CodexHarness({ log() {} });
    const extraArgs = ["-e", "if(process.argv[1] === '--version') console.log('codex-cli 0.172.0')", "--"];
    harness.configureCli({ executable: process.execPath, extraArgs });
    onTestFinished(() => harness.dispose());
    expect(await harness.probe()).toMatchObject({ path: process.execPath, version: "0.172.0", auth: { state: "signed-in" } });
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask", extraArgs: ["-c", "profile=true"] });
    onTestFinished(() => session.close());
    const args = [...extraArgs, "app-server", "-c", "thread_unload_delay_secs=0"];
    expect(launch.mock.calls.map(([file, argv]) => [file, argv])).toEqual([
      [process.execPath, args], [process.execPath, [...args, "-c", "profile=true"]],
    ]);
  });

  it("uses the app-server handshake independently of team support", async () => {
    const harness = new CodexHarness({ log() {} });
    const fake = new FakeCodex().on("account/read", () => ({ account: null, requiresOpenaiAuth: false }));
    launch.mockImplementation(fake.connector);
    harness.configureCli({ executable: process.execPath, extraArgs: ["-e", "console.log('codex-cli 0.171.9')", "--"] });
    onTestFinished(() => harness.dispose());
    const probe = await harness.probe();
    expect(probe).toMatchObject({ installed: true, version: "0.171.9", auth: { state: "signed-in" },
      team: { capable: false, reason: expect.stringContaining("team instructions") } });
    expect(probe.error).toBeNull();
    const session = await harness.createSession({ cwd: "C:/work", mode: "ask" });
    await session.close();
  });

  it.each([true, false])("offers a standalone update only if the installed CLI advertises it (%s)", async advertised => {
    const fake = new FakeCodex().on("account/read", () => ({ account: null, requiresOpenaiAuth: false }));
    const harness = new CodexHarness({ log() {} }, { connector: fake.connector,
      executable: process.execPath, extraArgs: ["-e", `process.stdout.write(process.argv[1] === '--help' ?
        ${JSON.stringify(advertised ? "  update   Update Codex" : "  login    Sign in")} : 'codex-cli 0.173.0')`, "--"] });
    onTestFinished(() => harness.dispose());
    const setup = await harness.setup(await harness.probe(), async () => undefined);
    const update = await harness.updates.probe(async () => undefined);
    expect(update?.action?.command).toEqual(advertised ? ["codex", "update"] : undefined);
    expect(setup.prerequisite).toMatchObject({ required: false });
  });

  it.each(["config/read", "thread/start", "thread/resume"])("releases the credential if %s fails during launch", async method => {
    const fake = new FakeCodex().on(method, () => { throw new Error("launch failed"); });
    const harness = new CodexHarness({ log: () => {} }, { connector: fake.connector });
    const revoke = vi.fn();
    const config: SessionConfig = { cwd: "C:/work", mode: "ask", toolServers: [{
      kind: "http", name: "terret", url: "http://127.0.0.1/terret/mcp", tokenEnvVar: "TEST_TERRET_TOKEN", token: "secret", revoke,
    }] };
    const opening = method === "thread/resume" ? harness.resumeSession({ cwd: config.cwd, harness: "codex", nativeId: "thr_1" }, config)
      : harness.createSession(config);
    await expect(opening).rejects.toThrow("launch failed");
    expect(revoke).toHaveBeenCalledOnce();
    if (method === "config/read") expect(fake.connections).toBe(1);
  });

  it.each(["create", "resume"])("applies HTTP tool servers to the child env on %s and refreshes them on reconnect", async entry => {
    vi.stubEnv("TEST_TERRET_TOKEN", undefined);
    vi.stubEnv("TEST_SECOND_TOKEN", undefined);
    const fake = new FakeCodex().on("mcpServerStatus/list", () => ({ data: [], nextCursor: null }));
    let excluded = ["AWS_*", "TEST_SECOND_TOKEN"];
    fake.on("config/read", () => ({ config: { shell_environment_policy: { exclude: excluded } } }));
    launch.mockImplementation(fake.connector);
    vi.spyOn(resolve, "resolveCodex").mockReturnValue(fakeLaunch);
    const harness = new CodexHarness({ log: () => {} }, { extraArgs: versionArgs });
    const config: SessionConfig = { cwd: "C:/work", mode: "ask", extraArgs: ["-c", "custom=true"], env: { EXTRA: "keep" } };
    const http = { kind: "http", name: "terret", url: "http://localhost/terret", tokenEnvVar: "TEST_TERRET_TOKEN", token: "first-secret" } as const;
    const second = { ...http, name: "another", tokenEnvVar: "TEST_SECOND_TOKEN", token: "second-secret" };
    const onRestart = vi.fn<() => SessionConfig>();
    const sessionConfig: SessionConfig = { ...config, onRestart, toolServers: [http, second, { kind: "sdk", name: "ignored", instance: {} }] };
    const cwd = entry === "resume" ? "C:/forked-worktree" : config.cwd;
    const session = entry === "create" ? await harness.createSession(sessionConfig)
      : await harness.resumeSession({ harness: "codex", nativeId: "thr_1", cwd }, sessionConfig);
    onTestFinished(() => session.close());
    expect(onRestart).not.toHaveBeenCalled();
    const [, readerArgs, readerOpts] = launch.mock.calls[0]!;
    expect(readerArgs).toEqual([...versionArgs, "app-server", "-c", "thread_unload_delay_secs=0", ...config.extraArgs!]);
    expect(readerOpts.env).toMatchObject(config.env!);
    expect(readerOpts.env?.TEST_TERRET_TOKEN).toBeUndefined();
    expect(readerOpts.env?.TEST_SECOND_TOKEN).toBeUndefined();
    const [, args, opts] = launch.mock.calls[1]!;
    expect(args).toEqual([...versionArgs, "app-server", "-c", "thread_unload_delay_secs=0", ...config.extraArgs!,
      "-c", 'mcp_servers.terret.url="http://localhost/terret"', "-c", 'mcp_servers.terret.bearer_token_env_var="TEST_TERRET_TOKEN"',
      "-c", 'mcp_servers.another.url="http://localhost/terret"', "-c", 'mcp_servers.another.bearer_token_env_var="TEST_SECOND_TOKEN"',
      "-c", 'shell_environment_policy.exclude=["AWS_*","TEST_SECOND_TOKEN","TEST_TERRET_TOKEN"]']);
    expect(opts.env).toMatchObject({ EXTRA: "keep", TEST_TERRET_TOKEN: "first-secret", TEST_SECOND_TOKEN: "second-secret" });
    onRestart.mockReturnValueOnce({ ...config, onRestart, toolServers: [{ ...http, token: "fresh-secret" }] }).mockReturnValueOnce(config);
    excluded = ["OTHER_*"];
    // The config watcher invalidates the harness when ~/.codex changes; excludes are cached until then.
    harness.invalidate();
    fake.crash();
    await session.configuration!.mcpStatus!();
    const [, freshArgs, freshOpts] = launch.mock.calls[3]!;
    expect(freshArgs).toContain('shell_environment_policy.exclude=["OTHER_*","TEST_TERRET_TOKEN"]');
    expect(freshOpts.env?.TEST_TERRET_TOKEN).toBe("fresh-secret");
    expect(freshOpts.env?.TEST_SECOND_TOKEN).toBeUndefined();
    fake.crash();
    await session.configuration!.mcpStatus!();
    const [, offArgs, offOpts] = launch.mock.calls[4]!;
    expect(offArgs).toEqual([...versionArgs, "app-server", "-c", "thread_unload_delay_secs=0", ...config.extraArgs!]);
    expect(offOpts.env?.TEST_TERRET_TOKEN).toBeUndefined();
    expect(process.env.TEST_TERRET_TOKEN).toBeUndefined();
    // There are two MCP exclusion reads and one effort read on each of the three session launches.
    expect(fake.calls("config/read")).toEqual(Array.from({ length: 5 }, () => ({ cwd })));
    expect(JSON.stringify([launch.mock.calls.map(([, argv]) => argv), fake.received, session.handle()])).not.toContain("-secret");
  });

  it("configures HTTP MCP with the token variable's name and excludes it from shell commands", () => {
    vi.stubEnv("TERRET_TEST_TOKEN", "test-secret-in-env");
    const url = "http://127.0.0.1:8123/mcp?member=a&team=b";
    const args = httpMcpServerArgs([{ name: "terret-acf", url: url, tokenEnvVar: "TERRET_TEST_TOKEN" }]);
    expect(args).toEqual([
      "-c", `mcp_servers.terret-acf.url="${url}"`,
      "-c", 'mcp_servers.terret-acf.bearer_token_env_var="TERRET_TEST_TOKEN"',
      "-c", 'shell_environment_policy.exclude=["TERRET_TEST_TOKEN"]',
    ]);
    expect(args.join(" ")).not.toContain("test-secret-in-env");
  });

  it.each(["create", "resume"])("reads the current args and environment on every process launch after %s", async (entry) => {
    const fake = new FakeCodex();
    launch.mockImplementation(fake.connector);
    const resolveLaunch = vi.spyOn(resolve, "resolveCodex").mockReturnValue({
      file: process.execPath,
      env: { TERRET_TEST_DEFAULT: "launch", TERRET_TEST_OVERRIDE: "launch" },
    });
    vi.stubEnv("TERRET_TEST_INHERITED", "parent");
    vi.stubEnv("TERRET_TEST_DEFAULT", "parent");
    const harness = new CodexHarness({ log: () => {} }, { extraArgs: versionArgs });
    const config: SessionConfig = {
      cwd: "C:/work", mode: "ask", role: "teamMember",
      extraArgs: httpMcpServerArgs([{ name: "acf", url: "http://127.0.0.1/old", tokenEnvVar: "TERRET_TEST_TOKEN" }]),
      env: { TERRET_TEST_TOKEN: "first-secret", TERRET_TEST_OVERRIDE: "member" },
    };
    const handle = { harness: "codex", nativeId: "thr_1", cwd: config.cwd };
    const member = await (entry === "create" ? harness.createSession(config) : harness.resumeSession(handle, config));
    onTestFinished(() => member.close());
    const baseArgs = [...versionArgs, "app-server", "-c", "thread_unload_delay_secs=0"];
    const [file, args, opts] = launch.mock.calls[0]!;
    expect(file).toBe(process.execPath);
    expect(args).toEqual([...baseArgs, ...config.extraArgs!]);
    expect(opts.env).toMatchObject({ TERRET_TEST_INHERITED: "parent", TERRET_TEST_DEFAULT: "launch", ...config.env });

    await member.send([{ type: "text", text: "before crash" }]);
    fake.crash();
    config.extraArgs = httpMcpServerArgs([{ name: "acf", url: "http://127.0.0.1/new", tokenEnvVar: "TERRET_TEST_TOKEN" }]);
    config.env = { TERRET_TEST_TOKEN: "rotated-secret" };
    await member.send([{ type: "text", text: "after crash" }]);
    const [, reconnectedArgs, reconnectedOpts] = launch.mock.calls[1]!;
    expect(reconnectedArgs).toEqual([...baseArgs, ...config.extraArgs!]);
    expect(reconnectedOpts.env).toMatchObject({ TERRET_TEST_DEFAULT: "launch", TERRET_TEST_OVERRIDE: "launch", ...config.env });
    expect(fake.calls("thread/resume").at(-1)).toMatchObject({ threadId: handle.nativeId });

    const other = await harness.createSession({ cwd: "C:/other", mode: "ask" });
    onTestFinished(() => other.close());
    const [, otherArgs, otherOpts] = launch.mock.calls[2]!;
    expect(otherArgs).toEqual(baseArgs);
    expect(otherOpts.env?.TERRET_TEST_TOKEN).toBeUndefined();
    expect(resolveLaunch).toHaveBeenCalledTimes(1);
    for (const [, argv] of launch.mock.calls) {
      expect(argv.join(" ")).not.toMatch(/first-secret|rotated-secret/);
    }
  });
});

describe("shell exclude cache", () => {
  it("reads the user's excludes once per folder until the harness is invalidated", async () => {
    const fake = new FakeCodex().on("mcpServerStatus/list", () => ({ data: [], nextCursor: null }));
    fake.on("config/read", () => ({ config: { shell_environment_policy: { exclude: [] } } }));
    launch.mockImplementation(fake.connector);
    vi.spyOn(resolve, "resolveCodex").mockReturnValue(fakeLaunch);
    const harness = new CodexHarness({ log: () => {} }, { extraArgs: versionArgs });
    const http = { kind: "http", name: "terret", url: "http://localhost/terret", tokenEnvVar: "TEST_TERRET_TOKEN", token: "t" } as const;
    const config: SessionConfig = { cwd: "C:/work", mode: "ask", toolServers: [http] };
    const a = await harness.createSession(config);
    const b = await harness.createSession(config);
    onTestFinished(() => Promise.all([a.close(), b.close()]).then(() => undefined));
    expect(fake.connections).toBe(3); // Two sessions reuse one dedicated exclusion reader.
    harness.invalidate();
    const c = await harness.createSession(config);
    onTestFinished(() => c.close());
    expect(fake.connections).toBe(5);
  });
});
