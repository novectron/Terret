import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { describeHarness, type HarnessEvent, type SessionConfig } from "@terret/harness-api";
import { AntigravityHarness, createAcpHarness } from "../src/index.ts";
import { antigravityTool, editChange, unfinished } from "../src/antigravity/tools.ts";
import { Turn } from "../src/events.ts";

const inspect = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async original => ({ ...await original<typeof import("node:child_process")>(),
  execFile: Object.assign(vi.fn(), { [Symbol.for("nodejs.util.promisify.custom")]: inspect }) }));

function fixture(scenario = "append") {
  const cwd = mkdtempSync(join(tmpdir(), "terret-agy-unit-"));
  const log = join(cwd, "requests");
  class Fake extends AntigravityHarness {
    protected override async inspectInstallation() {}
    protected override launch(config: SessionConfig) {
      const launch = super.launch(config);
      expect(launch.args).toEqual(["acp"]);
      return { ...launch, args: [fileURLToPath(new URL("./fixtures/antigravity.mjs", import.meta.url)), log, scenario] };
    }
  }
  const agent = new Fake();
  agent.configureCli({ executable: process.execPath });
  onTestFinished(async () => {
    await agent.dispose();
    rmSync(cwd, { recursive: true, force: true });
  });
  const calls = () => readFileSync(log, "utf8").trim().split("\n").map(row => JSON.parse(row));
  return { agent, config: { cwd, mode: "default", instructions: "Native guidance" }, calls };
}

it("reads the installed version without connecting to ACP or assuming custom agent support", async () => {
  const { agent, calls } = fixture();
  expect(describeHarness(agent).capabilities.updates).toBe(true);
  inspect.mockResolvedValueOnce({ stdout: "1.5.32\n", stderr: "" })
    .mockResolvedValueOnce({ stdout: "", stderr: "Available subcommands:\n  update          Update CLI\n" });
  const update = await agent.updates.probe(async () => undefined);
  expect(update).toMatchObject({ path: process.execPath, version: "1.5.32", route: "self",
    action: { command: ["agy", "update"], executablePolicy: "configured-cli" } });
  const source = update?.source;
  expect(source).toMatchObject({ kind: "json", url: expect.stringMatching(/\/manifests\/windows_amd64\.json$/) });
  if (source?.kind !== "json") throw new Error("Expected a release manifest");
  expect(source.parse({ version: "1.6.1" })).toBe("1.6.1");
  expect(source.parse({ version: 2 })).toBeUndefined();
  expect(source.parse(null)).toBeUndefined();
  expect(inspect).toHaveBeenCalledWith(process.execPath, ["--help"], expect.anything());
  expect(inspect).toHaveBeenCalledWith(process.execPath, ["--version"], expect.anything());
  expect(calls).toThrow(/ENOENT/);
  const custom = createAcpHarness("acp-demo", { command: "demo", args: [], env: {}, enabled: true, displayName: "Demo" });
  onTestFinished(() => custom.dispose());
  expect(describeHarness(custom).capabilities.updates).toBe(false);
});

it("keeps instructions when agy does not advertise an update command", async () => {
  const { agent } = fixture();
  inspect.mockResolvedValueOnce({ stdout: "1.5.0", stderr: "" })
    .mockResolvedValueOnce({ stdout: "  --update-channel  Set update channel", stderr: "" });
  const row = await agent.updates.probe(async () => undefined);
  expect(row?.action).toEqual({ updateUrl: agent.installInstructionsUrl });
  expect(row?.source?.kind).toBe("json");
});

it("selects the Antigravity CLI WinGet package without invoking its self-updater", async () => {
  const { agent } = fixture();
  vi.spyOn(agent, "cliExecutable").mockReturnValue("C:/WinGet/Packages/Google.AntigravityCLI_Microsoft.Winget.Source_8wekyb3d8bbwe/agy.exe");
  inspect.mockResolvedValueOnce({ stdout: "1.5.32", stderr: "" });
  const row = await agent.updates.probe(async name => name);
  expect(row).toMatchObject({ route: "winget", source: { kind: "winget", id: "Google.AntigravityCLI" },
    action: { command: ["winget", "upgrade", "--id", "Google.AntigravityCLI", "--exact", "--source", "winget"] } });
});

it("distinguishes a missing binary, missing terminal sign-in, sign-in and entitlement", async () => {
  const agent = new AntigravityHarness();
  expect(agent.terminalCommands.login).toEqual(["agy", "acp", "--login"]);
  agent.configureCli({ executable: join(tmpdir(), "missing-agy.exe") });
  expect(await agent.updates.probe(async () => undefined)).toBeUndefined();
  expect(await agent.probe()).toMatchObject({ installed: false, ready: false });
  agent.configureCli({ executable: process.execPath });
  inspect.mockResolvedValueOnce({ stdout: "1.5.0", stderr: "" }).mockResolvedValueOnce({ stdout: "acp", stderr: "" });
  expect(await agent.probe()).toMatchObject({ ready: false, version: "1.5.0", error: expect.stringContaining("ACP terminal sign-in") });
  const status = fixture("status");
  expect(await status.agent.probe()).toMatchObject({ ready: false, auth: { state: "signed-out" } });
  expect(status.calls().map(c => c.method)).toEqual(["initialize", "auth/status"]);
  const subscription = fixture("subscription");
  expect(await subscription.agent.probe()).toMatchObject({ ready: false, auth: { state: "unknown" },
    error: expect.stringContaining("subscription") });
  expect(subscription.calls().map(c => c.method)).toEqual(["initialize", "session/options"]);
});

it("shares readiness without native sessions and remembers sign-in failures until invalidation", async () => {
  const { agent, config, calls } = fixture("auth");
  const changed = vi.fn();
  agent.onAuthChanged(changed);
  await Promise.all([agent.probe(), agent.probe()]);
  expect(await agent.probe()).toMatchObject({ ready: true, auth: { state: "unknown" } });
  expect(calls().map(c => c.method)).toEqual(["initialize"]);
  await expect(agent.createSession(config)).rejects.toThrow(/Sign in/);
  expect(changed).toHaveBeenCalledOnce();
  expect(await agent.probe()).toMatchObject({ ready: false, auth: { state: "signed-out" } });
  expect(calls().map(c => c.method)).toEqual(["initialize", "initialize", "session/new"]);
  agent.invalidate();
  expect(await agent.probe()).toMatchObject({ ready: true, auth: { state: "unknown" } });
  expect(calls().map(c => c.method)).toEqual(["initialize", "initialize", "session/new", "initialize"]);
});

it("reports sign-in required during a real prompt even without a previous probe", async () => {
  const { agent, config, calls } = fixture("expired");
  const session = await agent.createSession(config);
  const changed = vi.fn();
  agent.onAuthChanged(changed);
  await session.send([{ type: "text", text: "hello" }]);
  await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
  expect(await agent.probe()).toMatchObject({ ready: false, auth: { state: "signed-out" } });
  expect(calls().filter(c => c.method === "initialize")).toHaveLength(1);
});

it("requires negotiated HTTP and native instructions, with no client writes or terminal", async () => {
  const { agent, config, calls } = fixture("plain");
  expect(await agent.supportsHttpTools(config.cwd)).toBe(false);
  await agent.createSession(config);
  expect(calls()[0].params.clientCapabilities).toMatchObject({ fs: { writeTextFile: false }, terminal: false });
  expect(calls().at(-1).params).not.toHaveProperty("_meta");
  expect((await agent.probe()).team).toEqual({ capable: false, reason: expect.stringContaining("HTTP tools, native instructions") });
});

it("uses advertised modes, scoped thought levels and late commands on replay", async () => {
  const { agent, config, calls } = fixture();
  const session = await agent.resumeSession({ harness: agent.id, nativeId: "native", cwd: config.cwd }, config);
  expect(calls().at(-1).params._meta.antigravity.systemPrompt.append).toBe("Native guidance");
  expect((await session.catalog()).commands.map(c => c.kind)).toEqual(["command", "skill"]);
  await expect(session.updateSettings({ adapterOptions: { mode: "auto" } })).rejects.toThrow(/no longer available/);
  await expect(session.updateSettings({ effort: "high" })).rejects.toThrow(/no longer available/);
  expect(await session.updateSettings({ model: "b", effort: "high" })).toMatchObject({ model: "b", effort: "high" });
  expect((await session.catalog()).models[0]?.efforts).toEqual([]);
});

it("can join teams and receives the team rules through its own instruction extension", async () => {
  const { agent, config, calls } = fixture("team");
  expect((await agent.probe()).team).toEqual({ capable: true });
  await agent.createSession({ ...config, role: "teamMember", mode: "ask", teamInstructions: ["Team rules"] });
  expect(calls().at(-1).params._meta.antigravity.systemPrompt.append).toMatch(/Native guidance[^]*Team rules/);
});

it.each(["first", "reverse"])("waits for both prompt responses in %s order when steering", async scenario => {
  const { agent, config } = fixture(scenario);
  expect(agent.capabilities.steer).toBe(true);
  expect(agent.teamContract).not.toHaveProperty("steerReceipts");
  const session = await agent.createSession(config);
  const events: HarnessEvent[] = [];
  void (async () => { for await (const event of session.events()) events.push(event); })();
  const { turnId } = await session.send([{ type: "text", text: "wait" }]);
  await vi.waitUntil(() => events.some(e => e.type === "item.delta"));
  const input = [{ type: "text" as const, text: "steer" }];
  await expect(session.steer!(input, { expectedTurnId: "other" })).rejects.toThrow();
  const check = vi.fn();
  const id = await session.steer!(input, { expectedTurnId: turnId, clientMessageId: "second", beforeDispatch: async () => check });
  expect(check).toHaveBeenCalledOnce();
  await vi.waitUntil(() => events.some(e => e.type === "turn.completed"));
  expect(events.filter(e => e.type === "turn.completed")).toMatchObject([{ turnId, outcome: "completed" }]);
  expect(events.filter(e => e.type === "item.completed")).toMatchObject([
    { item: { kind: "user_message", turnId } }, { item: { text: "before", turnId } },
    { item: { kind: "user_message", id, input, turnId }, clientMessageId: "second" }, { item: { text: "after", turnId } },
  ]);
  await expect(session.steer!(input)).rejects.toThrow();
});

it("shows native subagent calls and updates the same tool on completion", () => {
  const turn = new Turn(() => {}, { tool: antigravityTool, diff: editChange });
  turn.tool({ toolCallId: "launch", name: "invoke_subagent", rawInput: { Role: "Reviewer" } });
  const start = turn.tools.get("launch");
  expect(start).toMatchObject({ title: "Reviewer", tool: "subagent", status: "in_progress" });
  turn.tool({ toolCallId: "launch", status: "completed", rawOutput: "Checked" });
  expect(turn.tools.get("launch")).toMatchObject({ id: start?.id, status: "completed", output: "Checked" });
});

it("waits for late foreground tools, labels child relays and identifies framed executor failures", async () => {
  const { agent, config } = fixture();
  const session = await agent.createSession(config);
  const events: HarnessEvent[] = [];
  void (async () => { for await (const event of session.events()) events.push(event); })();
  async function prompt(text: string) {
    const { turnId } = await session.send([{ type: "text", text }]);
    return vi.waitUntil(() => events.find(e => e.type === "turn.completed" && e.turnId === turnId));
  }
  expect(await prompt("shell")).toMatchObject({ outcome: "completed" });
  expect(events.filter(e => e.type === "item.completed" && e.item.kind === "tool"))
    .toMatchObject([{ item: { tool: "shell", output: "1", exitCode: 0, title: "echo 1" } },
      { item: { tool: "subagent", title: "Subagent · child" } }]);
  expect(await prompt("partial\n⚠ agent executor error: stopped\n")).toMatchObject({ outcome: "failed" });
  expect(await prompt("The text ‘agent executor error: stopped’ is an example.")).toMatchObject({ outcome: "completed" });
});

it("previews edit_file input until the complete ACP diff arrives", () => {
  const turn = new Turn(() => {}, { tool: antigravityTool, diff: editChange });
  turn.tool({ toolCallId: "e", name: "edit_file", rawInput: { Path: "f", Target: "before\n", Replacement: "after\n" } });
  expect(turn.tools.get("e")?.changes).toMatchObject([{ path: "f", diff: expect.stringContaining("-before\n+after\n") }]);
  turn.tool({ toolCallId: "e", content: [{ type: "diff", path: "f", oldText: "a\nbefore\n", newText: "a\nafter\n" }] });
  expect(turn.tools.get("e")?.changes).toMatchObject([{ path: "f", diff: expect.stringContaining("@@ -2,1 +2,1 @@") }]);
});

it("leaves daemons and recurring schedules in the background and locates edit snippets", () => {
  const call = { toolCallId: "x", status: "in_progress" as const };
  expect(unfinished({ ...call, rawInput: { IsDaemon: true } })).toBe(false);
  expect(unfinished({ ...call, name: "schedule", rawInput: { CronExpression: "* * * * *" } })).toBe(false);
  expect(unfinished({ ...call, name: "schedule", rawInput: { CronExpression: "" } })).toBe(true);
  expect(editChange({ path: "a", oldText: "before", newText: "after" },
    { ...call, rawInput: { TargetContent: "before", ReplacementContent: "after", StartLine: 12 } }).diff)
    .toContain("@@ -12,1 +12,1 @@");
});
