import { probeHarness, recoverySignedIn } from "../src/harness-registry.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TerretClient } from "@terret/client-sdk";
import { createAcpHarness } from "@terret/harness-acp";
import { fileURLToPath } from "node:url";
import type { Harness } from "@terret/harness-api";
import type { AcpAgent } from "@terret/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { TerretServer, type TerretServerOptions } from "../src/server.ts";
import { FakeHarness } from "./fake-harness.ts";

const id = "acp-example";
const agent = { displayName: "Example", command: "example", args: ["--acp"], env: {}, enabled: true };
const createAcp = (id: string, definition: AcpAgent) => {
  const adapter = new FakeHarness(id);
  Object.assign(adapter, { displayName: definition.displayName, teamContract: undefined });
  return adapter;
};

function folder() {
  const path = mkdtempSync(join(tmpdir(), "terret-registry-"));
  onTestFinished(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

async function start(options: Partial<TerretServerOptions> = {}) {
  const server = new TerretServer({ createAcp, dataDir: options.dataDir ?? folder(), ephemeral: !options.dataDir, ...options });
  await server.start();
  onTestFinished(() => server.stop());
  const client = new TerretClient({ url: `ws://127.0.0.1:${server.port}`, token: server.token, client: { kind: "test", name: "registry" } });
  await client.connect();
  onTestFinished(() => client.close());
  return { server, client };
}

it("notifies clients of ACP sign-out and retries readiness only on an explicit refresh", async () => {
  const cwd = folder();
  const fixture = fileURLToPath(new URL("../../../packages/harness-acp/test/fixtures/fake-agent.mjs", import.meta.url));
  const adapter = createAcpHarness(id, { ...agent, command: process.execPath, args: [fixture, "denied", join(cwd, "requests")] });
  const { client } = await start({ harnesses: [adapter] });
  const probe = (refresh = false) => client.request("harness.probe", { harness: id, refresh });
  expect((await probe()).ready).toBe(true);
  const changed = vi.fn();
  client.on("harness.changed", changed);
  await expect(adapter.createSession({ cwd, mode: "default" })).rejects.toThrow(/Sign in/);
  await vi.waitFor(() => expect(changed).toHaveBeenCalledWith({ harness: id, cliChanged: true }));
  expect(await probe()).toMatchObject({ ready: false, auth: { state: "signed-out" } });
  expect(await probe(true)).toMatchObject({ ready: true, auth: { state: "unknown" } });
});

it("tests an unsaved command once, without enabling it or promising team delivery", async () => {
  const dispose = vi.fn(async () => {});
  const { client, server } = await start({ createAcp: (key, def) => Object.assign(createAcp(key, def), { dispose }) });
  const result = await client.request("harness.testAcp", { agent: { ...agent, enabled: false } });
  expect(result.team.capable).toBe(false);
  expect(dispose).toHaveBeenCalledOnce();
  expect(server.settings.get().acpAgents).toEqual({});
  expect(await client.request("harness.list")).toEqual([]);
  await expect(client.request("settings.set", { acpAgents: { [id]: { ...agent, command: "shim.cmd" } } })).rejects.toThrow(/native executable/);
});

it("restores a renamed agent, preserves the native conversation and leaves disabled transcripts readable", async () => {
  const dataDir = folder();
  const { server, client } = await start({ dataDir });
  await client.request("settings.set", { acpAgents: { [id]: agent } });
  const session = await client.request("session.create", { harness: id, draft: {}, input: [{ type: "text", text: "hello" }] });
  const ref = { sessionId: session.id };
  await vi.waitFor(() => expect(server.sessions.entry(session.id).view?.items).toHaveLength(2));
  await client.request("settings.set", { acpAgents: { [id]: { ...agent, displayName: "Renamed" } } });
  expect(await client.request("harness.list")).toMatchObject([{ id, displayName: "Renamed", customAgent: true }]);
  await server.stop();

  const restored = await start({ dataDir });
  const entry = restored.server.sessions.entry(session.id);
  const resumed = await restored.server.sessions.lifecycle.ensureLive(entry);
  expect(resumed.handle().nativeId).toEqual("native-1");
  await restored.client.request("settings.set", { acpAgents: { [id]: { ...agent, enabled: false } } });
  await vi.waitFor(() => expect(entry.live).toBeNull());
  await restored.server.stop();

  const disabled = await start({ dataDir });
  expect(await disabled.client.request("harness.list")).toEqual([]);
  expect(disabled.server.settings.get().acpAgents[id]?.enabled).toBe(false);
  const snapshot = await disabled.client.request("session.subscribe", ref);
  expect(snapshot.summary.nativeId).toBe("native-1");
  expect(snapshot.view.items).toHaveLength(2);
  await expect(disabled.server.sessions.lifecycle.ensureLive(disabled.server.sessions.entry(session.id))).rejects.toThrow(/unavailable/);
  await disabled.client.request("settings.set", { acpAgents: { [id]: null } });
  expect((await disabled.client.request("session.subscribe", ref)).summary.nativeId).toBe("native-1");
});

it("rejects stale probes and recognizes explicit readiness without an account", async () => {
  const { server } = await start();
  server.settings.update({ acpAgents: { [id]: agent } });
  const old = server.sessions.harnesses.get(id)!;
  const pending = probeHarness(server.sessions, id);
  server.settings.update({ acpAgents: { [id]: { ...agent, command: "new" } } });
  await expect(pending).rejects.toThrow(/changed/);
  const current = server.sessions.harnesses.get(id)!;
  expect(current).not.toBe(old);
  const original = await current.probe();
  current.probe = async () => ({ ...original, ready: true, auth: { ...original.auth, state: "unknown" } });
  expect(await recoverySignedIn(server.sessions, id)).toBe(true);
  expect((await probeHarness(server.sessions, id)).team.capable).toBe(false);
});

it("keeps non-importable agents out of native history discovery", async () => {
  const h = new FakeHarness();
  h.capabilities.nativeImport = false;
  const list = vi.spyOn(h.history, "list");
  const { server } = await start({ harnesses: [h] });
  await server.sessions.browser.list();
  expect(list).not.toHaveBeenCalled();
  expect(server.sessions.harnesses.get(h.id)).toBe(h);
});

it("uses the live catalog and rejects a fresh launch when the agent cannot resume", async () => {
  const h = new FakeHarness();
  const { server, client } = await start({ harnesses: [() => h, new FakeHarness("other")] });
  const { id: sessionId } = await client.request("session.create", { harness: h.id, draft: {} });
  const entry = server.sessions.entry(sessionId);
  const catalog = { ...await h.catalog(), availability: { nativeResume: false } };
  entry.live!.catalog = async () => catalog;
  h.sessions[0]!.channel.push({ type: "catalog.updated", catalog });
  expect(await client.request("harness.catalog", { harness: h.id, sessionId })).toEqual(catalog);
  await expect(client.request("harness.catalog", { harness: "other", sessionId })).rejects.toThrow(/conversation/);
  await server.sessions.lifecycle.closeLive(entry);
  await expect(server.sessions.lifecycle.ensureLive(entry)).rejects.toThrow(/cannot resume/);
  expect(h.resumed).toEqual([]);
  expect(h.sessions).toHaveLength(1);
});

it("negotiates HTTP before binding tools and again on restart", async () => {
  const preflight = vi.fn(async () => false);
  const h: Harness = Object.assign(new FakeHarness(), { toolTransport: "http" as const, supportsHttpTools: preflight });
  const create = vi.spyOn(h, "createSession");
  const { server, client } = await start({ harnesses: [h] });
  const bind = vi.spyOn(server.sessions.toolServers, "forSession");
  const { cwd } = await client.request("session.create", { harness: h.id, draft: {} });
  const config = create.mock.calls[0]![0];
  expect(preflight).toHaveBeenCalledWith(cwd);
  expect(bind).not.toHaveBeenCalled();
  expect(config.toolServers).toBeUndefined();
  expect(config.instructions).toBeUndefined();
  expect(config.soloInstructions).toBeUndefined();
  preflight.mockResolvedValue(true);
  const next = await config.onRestart!();
  expect(next.toolServers?.[0]?.kind).toBe("http");
  expect(next.instructions).toContain("terret_guide");
  expect(bind).toHaveBeenCalledOnce();
});

it("blocks removal and update during a turn, then locks dispatch until the worker exits", async () => {
  let release!: () => void;
  const shutdown = vi.fn(() => new Promise<void>(done => { release = done; }));
  const { server, client } = await start();
  vi.spyOn(server.terminals, "shutdownForUpdate").mockImplementation(shutdown);
  server.settings.update({ acpAgents: { [id]: agent } });
  const session = await client.request("session.create", { harness: id, draft: {}, input: [{ type: "text", text: "hang" }] });
  await vi.waitFor(() => expect(server.sessions.entry(session.id).view?.activeTurnId).toBeTruthy());
  await expect(client.request("settings.set", { acpAgents: { [id]: null } })).rejects.toThrow(/stop/);
  expect(server.settings.get().acpAgents[id]).toEqual(agent);
  expect(await client.request("server.prepareUpdate", { stopWork: false })).toEqual({ accepted: false, turns: 1, teams: 0, terminals: 0 });
  expect(shutdown).not.toHaveBeenCalled();
  const accepted = client.request("server.prepareUpdate", { stopWork: true });
  await vi.waitFor(() => expect(shutdown).toHaveBeenCalledOnce());
  try {
    await expect(client.request("session.create", { harness: id, draft: {} })).rejects.toThrow(/stopping/);
    await expect(server.router.dispatch("terminal.open", {}, { clientId: "late" })).rejects.toThrow(/stopping/);
  } finally { release(); }
  expect(await accepted).toEqual({ accepted: true });
  await server.stop();
});

it("returns a failed worker shutdown as an RPC error", async () => {
  const { server, client } = await start();
  vi.spyOn(server.terminals, "shutdownForUpdate").mockRejectedValue(new Error("Worker still alive"));
  await expect(client.request("server.prepareUpdate", { stopWork: false })).rejects.toThrow(/still alive/);
});

it("counts a hidden terminal and leaves its worker running on ordinary shutdown", async () => {
  const shutdown = vi.fn(async () => {});
  const { server, client } = await start();
  vi.spyOn(server.terminals, "shutdownForUpdate").mockImplementation(shutdown);
  vi.spyOn(server.terminals, "active").mockReturnValue([{
    key: "hidden", terminalId: "tab", title: "Shell", cwd: server.info().dataDir, buffer: "", exitCode: null,
    lost: false, subscribers: new Set(),
  }]);
  expect(await client.request("server.prepareUpdate", { stopWork: false })).toEqual({ accepted: false, turns: 0, teams: 0, terminals: 1 });
  await server.stop();
  expect(shutdown).not.toHaveBeenCalled();
});

it("keeps the work list available when a CLI provider cannot start", async () => {
  const activeWork = vi.fn(async () => { throw new Error("CLI unavailable"); });
  const { client } = await start({ harnesses: [Object.assign(new FakeHarness(), { activeWork })] });
  expect(await client.request("activeWork.list", {})).toEqual([]);
  expect(activeWork).toHaveBeenCalledOnce();
});
