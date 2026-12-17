import { sdkToolServer } from "../../../packages/harness-claude/src/tool-server.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
import type { IncomingMessage } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { failureKind, openCodex } from "../../../packages/harness-codex/test/app-server-fixture.ts";
import type { ListMcpServerStatusResponse, McpServerToolCallResponse, ThreadItem, ThreadTurnsListResponse } from "../../../packages/harness-codex/src/generated/protocol.ts";
import { CORE_TEXT } from "../src/fabric/core-text.ts";
import { TEAM_SUGGESTION_RULE } from "../src/fabric/team-suggestion.ts";
import * as guide from "../src/fabric/guide.ts";
import { TerretMcpServer } from "../src/session-mcp.ts";

async function endpoint() {
  const provider = new TerretMcpServer(id => ({ toolTransport: id === "claude" ? sdkToolServer : "http" }));
  await provider.start();
  onTestFinished(() => provider.close());
  return provider;
}

const guideCall = (item: ThreadItem) => item.type === "mcpToolCall" && item.server === "terret" && item.tool === "terret_guide";

/** Timestamp header arrival, then keep only requests that actually reached the authenticated guide. */
function watchGuide(url: URL, token: string) {
  const arrivals = new AsyncLocalStorage<number>();
  const requests = channel("http.server.request.start");
  const start = (event: unknown) => {
    const { request } = event as { request: IncomingMessage };
    if (request.method === "POST" && request.socket.localPort === Number(url.port) && request.url === url.pathname && request.headers.authorization === `Bearer ${token}`) arrivals.enterWith(performance.now());
  };
  requests.subscribe(start);
  const calls: { arrival: number | undefined }[] = [];
  const original = guide.terretGuide;
  const spy = vi.spyOn(guide, "terretGuide").mockImplementation((...args) => {
    calls.push({ arrival: arrivals.getStore() });
    return original(...args);
  });
  onTestFinished(() => { spy.mockRestore(); requests.unsubscribe(start); arrivals.disable(); });
  return calls;
}

describe.skipIf(process.env.TERRET_LIVE !== "1")("Terret MCP", () => {
  it("measures the core and both tools/list payloads at the transport boundary", async () => {
    const provider = await endpoint();
    provider.sessionProposal = () => () => ({ isError: false, content: "Test" });
    for (const harness of ["claude", "codex"] as const) {
      const [server] = provider.forSession("size", harness);
      const client = new Client({ name: "terret-mcp", version: "1" });
      try {
        if (server?.kind === "sdk") {
          const [local, remote] = InMemoryTransport.createLinkedPair();
          const sdk = server.instance as ReturnType<typeof import("@anthropic-ai/claude-agent-sdk/core").createSdkMcpServer>;
          await sdk.instance.connect(remote);
          await client.connect(local);
        } else if (server?.kind === "http") {
          await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { authorization: `Bearer ${server.token}` } } }));
        } else throw new Error("Missing terret server");
        const { tools } = await client.listTools();
        const core = Buffer.byteLength(CORE_TEXT + TEAM_SUGGESTION_RULE);
        const definitions = Buffer.byteLength(JSON.stringify(tools));
        const bytes = core + definitions;
        console.info(harness, { core, definitions, bytes, estimatedTokens: Math.round(bytes / 4) });
        expect(bytes).toBeLessThan(3 * 1024);
      } finally {
        await client.close();
      }
    }
  });

  it("compares model guide calls with HTTP arrival and on-request approvals", async t => {
    const provider = await endpoint();
    const toolServers = provider.forSession("parent", "codex");
    const server = toolServers[0];
    if (server?.kind !== "http") throw new Error("Missing HTTP terret server");
    const calls = watchGuide(new URL(server.url), server.token);
    const p = await openCodex({ instructions: CORE_TEXT, toolServers });
    const servers = await p.rpc.request<ListMcpServerStatusResponse>("mcpServerStatus/list", { threadId: p.threadId, detail: "toolsAndAuthOnly" });
    const terret = servers.data.find(s => s.name === "terret");
    const listed = Object.values(terret?.tools ?? {}).some(t => t?.name === "terret_guide");
    console.info("terret discovery", { status: terret?.runtimeStatus, listed });
    expect(listed).toBe(true);

    let signedOut = false;
    for (let trial = 1; trial <= 3; trial++) {
      const offset = calls.length;
      const requestOffset = p.requests.length;
      const { turnId } = await p.session.send([{ type: "text", text: "Find and call terret_guide for core once. Reply OK." }]);
      const turn = await p.end(turnId!);
      const items = p.items.filter(e => e.threadId === p.threadId && e.turnId === turn.id);
      // Codex 0.178 can report the same call as started twice; count each item once from its first start.
      const ids = new Set<string>();
      const starts = items.filter(e => e.method === "item/started" && guideCall(e.item) && !ids.has(e.item.id) && !!ids.add(e.item.id));
      const handled = calls.slice(offset);
      const complete = items.some(e => e.method === "item/completed" && e.item.type === "mcpToolCall" && guideCall(e.item) && e.item.status === "completed");
      const arrival = handled[0]?.arrival;
      const leadMs = starts.length === 1 && handled.length === 1 && arrival !== undefined ? arrival - starts[0]!.at : null;
      const requests = p.requests.slice(requestOffset);
      console.info("on-request guide", { trial, status: turn.status, completedCall: complete, starts: starts.length, handlers: handled.length, arrived: arrival !== undefined,
        itemBeforeHttpMs: leadMs, requests: requests.map(r => ({ method: r.method, terret: r.terret })),
        toolSearchItem: items.some(e => "tool" in e.item && /tool.?search/i.test(e.item.tool)),
        failure: turn.error ? failureKind(turn.error.message) : null });
      if (p.probe.auth.state === "signed-out" && !complete && turn.status !== "completed") {
        signedOut = true;
        break;
      }
      expect(complete && leadMs !== null).toBe(true);
    }
    // Run the client-driven control last so the first model turn has to find the tool itself.
    const callOffset = calls.length;
    const itemOffset = p.items.length;
    const requestOffset = p.requests.length;
    const control = await p.rpc.request<McpServerToolCallResponse>("mcpServer/tool/call", {
      threadId: p.threadId, server: "terret", tool: "terret_guide", arguments: { topic: "core" },
    });
    const handled = calls[callOffset];
    console.info("direct RPC control", { success: !control.isError, authenticated: handled?.arrival !== undefined, starts: p.items.slice(itemOffset).filter(e => e.method === "item/started" && guideCall(e.item)).length,
      requests: p.requests.slice(requestOffset).map(r => r.method) });
    expect(!control.isError && JSON.stringify(control.content).includes("Available topics: core")).toBe(true);
    expect(handled?.arrival !== undefined).toBe(true);
    if (signedOut) t.skip("Signed out; no model guide call to time or assess for approval");
  }, 330_000);

  it("checks the child thread's guide item against the parent's authenticated endpoint", async t => {
    const provider = await endpoint();
    const toolServers = provider.forSession("parent", "codex");
    const server = toolServers[0];
    if (server?.kind !== "http") throw new Error("Missing HTTP terret server");
    const calls = watchGuide(new URL(server.url), server.token);
    const p = await openCodex({ instructions: CORE_TEXT, toolServers, extraArgs: ["-c", "agents.max_threads=2", "-c", "agents.max_depth=1"] });
    if (p.probe.auth.state === "signed-out") t.skip("Signed out; a real model must spawn the child");
    const { turnId } = await p.session.send([{ type: "text", text: "Delegate once to one low-effort subagent. Only the child should call terret_guide(core) once. Wait for it, then reply OK." }]);
    await p.end(turnId!);
    const parent = p.items.filter(e => e.threadId === p.threadId && e.turnId === turnId && e.method === "item/completed");
    const children = new Set(parent.flatMap(e => e.item.type === "collabAgentToolCall" && e.item.tool === "spawnAgent" ? e.item.receiverThreadIds : []));
    // The model decides whether to delegate; when it doesn't, inheritance can't be observed.
    if (children.size !== 1) t.skip(`Model spawned ${children.size} subagents; inheritance not observed`);
    const history = await p.rpc.request<ThreadTurnsListResponse>("thread/turns/list", { threadId: [...children][0], itemsView: "full" });
    const childGuide = history.data.some(turn => turn.items.some(i => i.type === "mcpToolCall" && guideCall(i) && i.status === "completed"));
    const parentGuide = parent.some(e => guideCall(e.item));
    const parentCredential = calls.length === 1 && calls[0]?.arrival !== undefined;
    console.info("subagent", { childGuide, parentGuide, parentCredential });
    expect(childGuide && !parentGuide && parentCredential).toBe(true);
  }, 150_000);
});
