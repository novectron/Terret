import * as sessionOpsTranscript from "../src/session-transcript.ts";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TerretClient } from "@terret/client-sdk";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { CodexHarness } from "../../../packages/harness-codex/src/harness.ts";
import type { ParamsOf } from "@terret/protocol";
import { mainFile } from "@terret/store/backups";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { onTestFinished, vi } from "vitest";
import { fakeQueryFactory } from "../../../packages/harness-claude/test/fake-query.ts";
import { FakeCodex, threadStartResponse, turn, userMessage } from "../../../packages/harness-codex/test/fake-codex.ts";
import { TerretServer } from "../src/server.ts";

export const mira = { displayName: "Mira", harness: "claude", model: "test-mira", effort: "high" };
export const theo = { displayName: "Theo", harness: "codex" };
export const text = (t: string) => [{ type: "text" as const, text: t }];
const info = { name: "team-test", version: "1" };

export async function fixture(runClock = false) {
  const dataDir = realpathSync.native(mkdtempSync(join(tmpdir(), "mgr-fabric-")));
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "mgr-team-folder-")));
  const sdk = fakeQueryFactory(), rpc = new FakeCodex();
  const ctx = { log: () => {} };
  const claude = new ClaudeHarness(ctx, { executable: process.execPath, query: sdk.factory,
    listSessions: sdk.listSessions, getSessionInfo: sdk.getSessionInfo, getSessionMessages: sdk.getSessionMessages });
  const codex = new CodexHarness(ctx, { connector: rpc.connector });
  for (const h of [claude, codex]) vi.spyOn(h, "probe").mockResolvedValue({
    installed: true, version: h === claude ? "2.1.248" : "0.172.0", team: { capable: true },
    path: null, auth: { state: "unknown", account: null, detail: null }, error: null,
  });
  const createCodex = vi.spyOn(codex, "createSession");
  let n = 0;
  rpc.on("thread/start", () => ({ ...threadStartResponse(), cwd }));
  rpc.on("turn/start", p => {
    const started = turn("codex-" + ++n, "inProgress", { items: [userMessage(p)] });
    rpc.notify("turn/started", { threadId: p.threadId, turn: started });
    return { turn: started };
  });
  rpc.on("turn/steer", p => { rpc.echo(p.expectedTurnId, p); return { turnId: p.expectedTurnId }; });
  const server = new TerretServer({ dataDir, harnesses: [claude, codex] });
  await server.start();
  if (!runClock) server.teams.stopClock();
  const client = new TerretClient({ url: `ws://127.0.0.1:${server.port}`, token: server.token,
    client: { kind: "test", name: "Team client" } });
  const tools: Client[] = [];
  onTestFinished(async () => {
    await Promise.all(tools.map(c => c.close()));
    client.close();
    await server.stop();
    for (const dir of [dataDir, cwd]) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  await client.connect();
  const project = await client.request("project.add", { path: cwd });
  function create(agents: ParamsOf<"team.create">["agents"] = [mira, theo]) {
    return client.request("team.create", { name: "Crew", goal: "Find the answer", projectId: project.id, agents });
  }
  async function claudeTools(q = sdk.last()) {
    const terret = q.options.mcpServers?.terret;
    if (terret?.type !== "sdk") throw new Error("Missing Claude SDK server");
    const [local, remote] = InMemoryTransport.createLinkedPair();
    await terret.instance.connect(remote);
    const c = new Client(info);
    tools.push(c);
    await c.connect(local);
    return c;
  }
  async function codexTools() {
    const http = createCodex.mock.lastCall?.[0].toolServers?.[0];
    if (http?.kind !== "http") throw new Error("Missing Codex HTTP server");
    const c = new Client(info);
    tools.push(c);
    await c.connect(new StreamableHTTPClientTransport(new URL(http.url), { requestInit: { headers: { authorization: "Bearer " + http.token } } }));
    return c;
  }
  function finishCodex(outcome = "completed") {
    const start = rpc.calls("turn/start").at(-1);
    rpc.notify("turn/completed", { threadId: start.threadId, turn: turn("codex-" + n, outcome, { items: [userMessage(start)] }) });
  }
  const presence = (id: string) => sessionOpsTranscript.subscribe(server.sessions, "test", id).summary.presence;
  return { server, client, project, create, sdk, rpc, dataDir, claude, codex, createCodex, claudeTools, codexTools, finishCodex, presence };
}

export function readMainStore<T>(dataDir: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(dataDir, mainFile), { readOnly: true });
  try { return read(db); } finally { db.close(); }
}

export async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  let r = await client.callTool({ name, arguments: args });
  if (r.isError && (r.content as { text: string }[])[0]!.text.startsWith("unread_items:")) {
    r = await client.callTool({ name, arguments: args });
  }
  const content = (r.content as { text: string }[])[0]!.text;
  if (r.isError) throw new Error(content);
  return JSON.parse(content);
}
