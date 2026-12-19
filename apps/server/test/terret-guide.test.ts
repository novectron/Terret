import * as sessionOpsProjects from "../src/projects.ts";
import * as sessionOpsCreation from "../src/session-create.ts";
import * as sessionOpsRemoval from "../src/session-removal.ts";
import * as sessionOpsConfig from "../src/session-config.ts";
import * as sessionOpsTranscript from "../src/session-transcript.ts";
import { sdkToolServer } from "../../../packages/harness-claude/src/tool-server.ts";
import type { SessionConfig } from "@terret/harness-api";
import { git } from "../../../packages/git/src/git.ts";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { CodexHarness } from "../../../packages/harness-codex/src/harness.ts";
import { PROPOSE_TEAM, SessionDraft } from "@terret/protocol";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { fakeQueryFactory } from "../../../packages/harness-claude/test/fake-query.ts";
import type { LineTransport, ProcessTransport } from "../../../packages/harness-codex/src/rpc.ts";
import { FakeCodex } from "../../../packages/harness-codex/test/fake-codex.ts";
import { CORE_TEXT, withCoreText } from "../src/fabric/core-text.ts";
import * as guide from "../src/fabric/guide.ts";
import { TEAM_SUGGESTION_RULE } from "../src/fabric/team-suggestion.ts";
import { TerretMcpServer } from "../src/session-mcp.ts";
import { TerretServer } from "../src/server.ts";
import { folder } from "./fabric-fixture.ts";

const { launch } = vi.hoisted(() => ({ launch: vi.fn<(...args: ConstructorParameters<typeof ProcessTransport>) => LineTransport>() }));
vi.mock("../../../packages/harness-codex/src/rpc.ts", async original => ({
  ...await original<typeof import("../../../packages/harness-codex/src/rpc.ts")>(),
  ProcessTransport: class {
    constructor(...args: ConstructorParameters<typeof ProcessTransport>) { return launch(...args); }
  },
}));

function guideFixture() {
  const config: SessionConfig = { cwd: folder(), mode: "ask" };
  return { config, ctx: { log: vi.fn() } };
}
const clientInfo = { name: "terret-test", version: "1.0.0" };

async function checkGuide(client: Client, suggestions = false) {
  const { tools } = await client.listTools();
  const bytes = Buffer.byteLength(CORE_TEXT) + Buffer.byteLength(JSON.stringify(tools)) +
    (suggestions ? Buffer.byteLength(TEAM_SUGGESTION_RULE) : 0);
  expect(`${(bytes / 1024).toFixed(suggestions ? 0 : 1)} KiB`).toBe(suggestions ? "4 KiB" : "0.5 KiB");
  expect(tools.map(t => t.name)).toEqual(suggestions ? ["terret_guide", PROPOSE_TEAM, "search_chats", "read_chat", "report_fixes"] : ["terret_guide"]);
  expect(Object.keys(tools[0]!.inputSchema.properties ?? {})).toEqual(["topic"]);
  const result = await client.callTool({ name: "terret_guide", arguments: {} });
  expect(result.content).toEqual([{ type: "text", text: expect.stringMatching(/solo chat cannot add Terret teammates or invite people.*user creates teams in Terret.*CLI's native subagents.*separate.*\n\nAvailable topics: core$/s) }]);
  expect(result.content).not.toEqual([{ type: "text", text: expect.stringContaining("approval before adding another agent") }]);
  expect(await client.callTool({ name: "terret_guide" })).toEqual(result);
  expect(await client.callTool({ name: "terret_guide", arguments: { topic: "core" } })).toEqual(result);
  const unknown = await client.callTool({ name: "terret_guide", arguments: { topic: "reviews" } });
  expect(unknown.content).toEqual([{ type: "text", text: expect.stringMatching(/^Available topics: core$/) }]);
  return tools[0]!;
}

async function listStatus(url: URL, token?: string): Promise<number> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token && { authorization: `Bearer ${token}` }) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  await response.text();
  return response.status;
}

describe("Terret guide", () => {
  it("appends the core text and pins one callable guide on the session's Claude SDK server", async () => {
    const { config, ctx } = guideFixture();
    const read = vi.spyOn(guide, "terretGuide");
    onTestFinished(() => read.mockRestore());
    const provider = new TerretMcpServer(id => ({ toolTransport: id === "claude" ? sdkToolServer : "http" }));
    const sdk = fakeQueryFactory();
    const harness = new ClaudeHarness(ctx, { executable: process.execPath, query: sdk.factory, getSessionInfo: sdk.getSessionInfo });
    const session = await harness.createSession(withCoreText({
      ...config, instructions: "Use the project style.", toolServers: provider.forSession("first", "claude"),
    }, harness));
    onTestFinished(() => session.close());
    const options = sdk.last().options;
    expect(options.systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: `Use the project style.\n\n${CORE_TEXT}` });
    expect(options.allowedTools).toBeUndefined();
    const terret = options.mcpServers?.terret;
    if (terret?.type !== "sdk") throw new Error("Expected an in-process Terret server");
    const other = provider.forSession("other", "claude")[0]!;
    if (other.kind !== "sdk") throw new Error("Expected the second Claude session's in-process server");
    expect(other.instance).not.toBe(terret);

    const [local, remote] = InMemoryTransport.createLinkedPair();
    await terret.instance.connect(remote);
    const client = new Client(clientInfo);
    onTestFinished(() => client.close());
    await client.connect(local);
    expect((await checkGuide(client))._meta).toMatchObject({ "anthropic/alwaysLoad": true });
    expect(read).toHaveBeenCalledWith({ topic: "core" }, undefined, false, false, undefined, false);
  });

  it("keeps the full Codex entry under 4,000 UTF-8 bytes", () => {
    const { config } = guideFixture();
    const room = 3999 - Buffer.byteLength(CORE_TEXT) - 2;
    const instructions = "é".repeat(Math.floor(room / 2)) + "a".repeat(room % 2);
    const combined = withCoreText({ ...config, instructions }, { displayName: "Codex", developerInstructionsMaxBytes: 4000 }).instructions!;
    expect(Buffer.byteLength(combined)).toBe(3999);
    expect(combined).toBe(`${instructions}\n\n${CORE_TEXT}`);
    expect(() => withCoreText({ ...config, instructions: instructions + "a" }, { displayName: "Codex", developerInstructionsMaxBytes: 4000 })).toThrow(/4,000/);
  });

  it("serves Codex over loopback and revokes only the affected session's bearer on relaunch", async () => {
    const { config, ctx } = guideFixture();
    await git(config.cwd, ["init", "-q"]);
    const read = vi.spyOn(guide, "terretGuide");
    onTestFinished(() => read.mockRestore());
    const rpc = new FakeCodex().on("mcpServerStatus/list", () => ({ data: [], nextCursor: null }));
    launch.mockReset().mockImplementation(rpc.connector);
    const codex = new CodexHarness(ctx, { executable: process.execPath });
    const create = vi.spyOn(codex, "createSession");
    const server = new TerretServer({ dataDir: folder(), ephemeral: true, harnesses: [codex] });
    await server.start();
    server.settings.update({ integrations: { delegation: false, projectMemory: "off" } });
    onTestFinished(() => server.stop());
    const sessions = server.sessions;
    const project = sessionOpsProjects.addProject(sessions, config.cwd);
    const draft = SessionDraft.parse({ mode: "ask" });
    const { id } = await sessionOpsCreation.create(sessions, project.id, "codex", draft);
    const tools = create.mock.calls[0]![0].toolServers;
    const http = tools?.[0];
    if (http?.kind !== "http") throw new Error("Expected Codex HTTP MCP configuration");
    const url = new URL(http.url);
    expect(url.hostname).toBe("127.0.0.1");
    expect(Number(url.port)).not.toBe(server.port);
    const lastToken = () => {
      const [, args, options] = launch.mock.lastCall!;
      expect(args).toContain(`mcp_servers.terret.url=${JSON.stringify(http.url)}`);
      expect(args).toContain('mcp_servers.terret.bearer_token_env_var="TERRET_MCP_TOKEN"');
      const token = options.env?.TERRET_MCP_TOKEN;
      if (!token) throw new Error("Missing Terret token in the child environment");
      return token;
    };
    const first = lastToken();
    expect(first).toBe(http.token);
    const client = new Client(clientInfo);
    onTestFinished(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${first}` } } }));
    await checkGuide(client, true);
    expect(read).toHaveBeenCalledWith({ topic: "core" }, undefined, true, false, undefined, false);
    expect(await listStatus(url)).toBe(401);
    expect(await listStatus(url, server.token)).toBe(401);

    await sessionOpsCreation.create(sessions, project.id, "codex", draft);
    const other = lastToken();
    expect(await listStatus(url, first)).toBe(200);
    await sessionOpsRemoval.archive(sessions, id, true);
    expect(await listStatus(url, first)).toBe(401);
    await sessionOpsRemoval.archive(sessions, id, false);
    await sessionOpsConfig.mcpStatus(sessions, id);
    const resumed = lastToken();
    expect(await listStatus(url, resumed)).toBe(200);
    rpc.crash();
    expect(await listStatus(url, resumed)).toBe(401);
    await sessionOpsConfig.mcpStatus(sessions, id);
    const reconnected = lastToken();
    expect(await listStatus(url, resumed)).toBe(401);
    expect(await listStatus(url, reconnected)).toBe(200);

    server.settings.update({ integrations: { enabled: false } });
    expect(await listStatus(url, reconnected)).toBe(200);
    rpc.crash();
    await sessionOpsConfig.mcpStatus(sessions, id);
    expect(launch.mock.lastCall![2].env?.TERRET_MCP_TOKEN).toBeUndefined();
    expect(await listStatus(url, reconnected)).toBe(401);
    expect(await listStatus(url, other)).toBe(200);
    const tokens = [first, other, resumed, reconnected];
    expect(new Set(tokens).size).toBe(tokens.length);
    const exposed = JSON.stringify([launch.mock.calls.map(([, args]) => args), rpc.received, sessionOpsTranscript.subscribe(sessions, "test", id), ctx.log.mock.calls]);
    for (const token of tokens) expect(exposed).not.toContain(token);
  });
});
