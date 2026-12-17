import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { TerretClient } from "@terret/client-sdk";
import { createAcpHarness } from "@terret/harness-acp";
import { expect, it, onTestFinished, vi } from "vitest";
import { TerretServer } from "../src/server.ts";

it("validates negotiated settings and restores them with the same native ACP conversation", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "terret-acp-session-"));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 }));
  const start = async () => {
    const server = new TerretServer({ dataDir, createAcp: createAcpHarness });
    await server.start();
    onTestFinished(() => server.stop());
    const client = new TerretClient({ url: "ws://127.0.0.1:" + server.port, token: server.token,
      client: { kind: "test", name: "ACP client" } });
    onTestFinished(() => client.close());
    await client.connect();
    return { server, client };
  };
  const first = await start();
  const harness = "acp-example";
  const fixture = fileURLToPath(new URL("../../../packages/harness-acp/test/fixtures/fake-agent.mjs", import.meta.url));
  const agent = { displayName: "Example", command: process.execPath, enabled: true,
    args: [fixture, "options", join(dataDir, "requests"), "hello"], env: { EXAMPLE: " world" } };
  expect((await first.client.request("harness.testAcp", { agent })).ready).toBe(true);
  await first.client.request("settings.set", { acpAgents: { [harness]: agent } });
  const session = await first.client.request("session.create", { harness, draft: {} });
  const ref = { sessionId: session.id };
  const catalog = await first.client.request("harness.catalog", { ...ref, harness });
  expect(catalog.availability?.fork).toBe(true);
  expect(catalog.sessionOptions).toContainEqual(expect.objectContaining({ id: "toggle", control: "boolean" }));
  for (const adapterOptions of [{ toggle: "true" }, { mode: "unknown" }, { invented: true }]) {
    await expect(first.client.request("session.updateSettings", { ...ref, patch: { adapterOptions } })).rejects.toThrow(/unavailable/);
  }
  const adapterOptions = { toggle: true, mode: "work" };
  expect(await first.client.request("session.updateSettings", { ...ref, patch: { adapterOptions } })).toMatchObject({ adapterOptions });
  await vi.waitFor(() => expect(first.server.sessions.entry(session.id).summary.settings.adapterOptions).toEqual(adapterOptions));
  await first.server.stop();
  const second = await start();
  await second.client.request("session.send", { ...ref, input: [{ type: "text", text: "hello" }] });
  await vi.waitFor(() => {
    const entry = second.server.sessions.entry(session.id);
    expect(entry.live?.handle().nativeId).toBe("native");
    expect(entry.live?.settings().adapterOptions).toEqual(adapterOptions);
    expect(entry.view?.items).toContainEqual(expect.objectContaining({ kind: "assistant_message", text: "hello world" }));
    expect(entry.view?.status).toBe("idle");
  }, { timeout: 5000 });
  const fork = await second.client.request("session.fork", ref);
  expect(fork.nativeId).toBe("separate");
  const copy = await second.client.request("session.subscribe", { sessionId: fork.id });
  const parent = await second.client.request("session.subscribe", ref);
  expect(copy.view.items).toEqual(parent.view.items);
  expect(second.server.sessions.entry(session.id).live?.handle().nativeId).toBe("native");
  expect(await second.client.request("server.prepareUpdate", { stopWork: false })).toEqual({ accepted: true });
});

it("runs a capable ACP agent as a team member and queues messages behind its turn", async () => {
  const [dataDir, cwd] = ["terret-acp-team-", "terret-acp-project-"].map(name => mkdtempSync(join(tmpdir(), name))) as [string, string];
  onTestFinished(() => { for (const dir of [dataDir, cwd]) rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
  const server = new TerretServer({ dataDir, createAcp: createAcpHarness });
  await server.start();
  onTestFinished(() => server.stop());
  server.teams.stopClock();
  const client = new TerretClient({ url: "ws://127.0.0.1:" + server.port, token: server.token, client: { kind: "test", name: "ACP team" } });
  onTestFinished(() => client.close());
  await client.connect();
  const log = join(dataDir, "requests");
  const agent = (scenario: string) => ({ displayName: scenario, command: process.execPath, enabled: true,
    args: [fileURLToPath(new URL("../../../packages/harness-acp/test/fixtures/fake-agent.mjs", import.meta.url)), scenario, log, "hello"],
    env: { EXAMPLE: " world" } });
  await client.request("settings.set", { acpAgents: { "acp-team": agent("team"), "acp-solo": agent("normal") } });
  const { id: projectId } = await client.request("project.add", { path: cwd });
  const create = (harness: string) => client.request("team.create", { projectId, goal: "Count files", agents: [{ harness, displayName: "Ada" }] });
  await expect(create("acp-solo")).rejects.toThrow(/native instructions/);

  const team = await create("acp-team");
  const { sessionId } = team.members[0]!;
  const prompts = () => server.sessions.entry(sessionId).view?.items.filter(i => i.kind === "user_message") ?? [];
  server.teams.advance(2000);
  await vi.waitFor(() => {
    expect(prompts()).toContainEqual(expect.objectContaining({ origin: "fabric", dispatchId: expect.any(String) }));
    expect(server.sessions.entry(sessionId).view?.status).toBe("idle");
  }, { timeout: 5000 });
  const launch = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)).find(c => c.method === "session/new");
  expect(launch.params.systemPrompt.content[0].text).toContain("Work goes through tasks, even a one-line change.");
  expect(launch.params.mcpServers).toEqual([expect.objectContaining({ name: "terret", type: "http" })]);

  const say = (text: string) => client.request("session.send", { sessionId, input: [{ type: "text", text }] });
  await say("permission");
  await vi.waitFor(() => expect(server.sessions.entry(sessionId).view?.requests).toHaveLength(1));
  await say("next");
  expect(server.sessions.turnQueue.listMessages(sessionId).map(m => m.input)).toEqual([[{ type: "text", text: "next" }]]);
  const [request] = server.sessions.entry(sessionId).view!.requests;
  await client.request("session.respond", { sessionId, requestId: request!.id, response: { kind: "approval_choice", id: "yes" } });
  await vi.waitFor(() => {
    expect(prompts().at(-1)).toMatchObject({ origin: "you", input: [{ type: "text", text: "next" }] });
    expect(server.sessions.turnQueue.listMessages(sessionId)).toEqual([]);
  }, { timeout: 5000 });
});
