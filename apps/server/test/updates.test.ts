import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { TerretClient } from "@terret/client-sdk";
import { lookupRelease, type Harness, type UpdateInstallation } from "@terret/harness-api";
import { UpdateSnapshot } from "@terret/protocol";
import { TerretServer } from "../src/server.ts";
import { terminalCommand } from "../src/cli-terminal.ts";
import { Router } from "../src/router.ts";
import { UpdateCenter } from "../src/updates/center.ts";
import { FakeHarness } from "./fake-harness.ts";

vi.mock("@terret/harness-api", async original => ({
  ...await original<typeof import("@terret/harness-api")>(), lookupRelease: vi.fn(),
}));
vi.mock("@terret/platform", async original => ({
  ...await original<typeof import("@terret/platform")>(), refreshServerPath: async () => {},
}));
const lookup = vi.mocked(lookupRelease);
afterEach(() => { vi.useRealTimers(); lookup.mockReset(); });

function deferred<T = string>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(scheduleUpdates = false) {
  const dataDir = mkdtempSync(join(tmpdir(), "terret-updates-"));
  const install: UpdateInstallation = { path: process.execPath, version: "1.0.0", route: "npm",
    source: { kind: "npm", package: "agent", tag: "latest", executable: "npm" },
    action: { command: ["agent", "upgrade"], executablePolicy: "configured-cli" } };
  const probe = vi.fn(async (): Promise<UpdateInstallation | undefined> => install);
  const harness = Object.assign(new FakeHarness(), { updates: { probe }, testedVersion: "1.1.0" });
  const server = new TerretServer({ dataDir, ephemeral: true, scheduleUpdates, harnesses: [harness, new FakeHarness("other")] });
  const clients: TerretClient[] = [];
  async function connect() {
    const client = new TerretClient({ url: "ws://127.0.0.1:" + server.port, token: server.token, client: { kind: "test", name: "updates" } });
    clients.push(client);
    await client.connect();
    return client;
  }
  onTestFinished(async () => {
    vi.useRealTimers();
    for (const client of clients) client.close();
    await server.stop();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
  });
  return { server, dataDir, connect, harness, probe, install };
}

it("shares checks across clients and exposes only the public snapshot on reconnect", async () => {
  const { server, harness, probe, connect } = fixture();
  const readiness = vi.spyOn(harness, "probe");
  const pending = deferred();
  lookup.mockReturnValueOnce(pending.promise);
  await server.start();
  const a = await connect(), b = await connect();
  const changed = vi.fn();
  b.on("updates.changed", changed);
  const first = a.request("updates.check");
  await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());
  const second = b.request("updates.check", { target: harness.id });
  expect(await b.request("updates.list")).toMatchObject([{ id: harness.id, status: "checking" }]);
  pending.resolve("1.2.0");
  const rows = await first;
  expect(await second).toEqual(rows);
  expect(rows).toEqual([{ id: harness.id, kind: "harness", policy: "notify", current: "1.0.0", installed: true,
    testedVersion: "1.1.0", comparison: "older", route: "npm", action: { kind: "open-cli" },
    status: "available", latestBeyondTested: true, latest: "1.2.0", checkedAt: expect.any(Number) }]);
  expect(changed).toHaveBeenLastCalledWith(rows);
  for (const [snapshot] of changed.mock.calls) UpdateSnapshot.parse(snapshot);
  expect(await (await connect()).request("updates.list")).toEqual(rows);
  expect(probe).toHaveBeenCalledOnce();
  expect(readiness).not.toHaveBeenCalled();
  expect(harness.sessions).toHaveLength(0);
  await expect(a.request("updates.check", { target: "other" })).rejects.toThrow(/provider/);
  await expect(a.request("updates.check", { target: "" })).rejects.toThrow(/Invalid params/);
});

it.each([
  ["1.1.0-rc.1", "older"], ["v1.1.0+local", "equal"], ["1.2.0", "newer"], ["unknown", undefined], [null, undefined],
])("compares installed %s with the tested release only when possible", async (version, comparison) => {
  const { server, connect, install } = fixture();
  install.version = version;
  await server.start();
  const client = await connect();
  lookup.mockResolvedValue("1.1.0");
  const [row] = await client.request("updates.check", { target: "fake" });
  expect(row?.comparison).toBe(comparison);
  expect(row?.latestBeyondTested).toBeUndefined();
  expect(row?.status).toBe(!comparison ? "unknown" : comparison === "older" ? "available" : "current");
});

it("skips disabled startup and periodic work, permits a manual refresh and stops the timer", async () => {
  const { server, probe } = fixture(true);
  server.settings.update({ updates: { harnesses: { fake: "off" } } });
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  await server.start();
  lookup.mockResolvedValue("1.1.0");
  const interval = 6 * 3600_000;
  const check = () => server.router.dispatch("updates.check", {}, { clientId: "test" });
  await vi.advanceTimersByTimeAsync(interval);
  expect(probe).not.toHaveBeenCalled();
  expect(await server.router.dispatch("updates.list", { inspect: true }, { clientId: "test" }))
    .toMatchObject([{ policy: "off", action: { kind: "open-cli" } }]);
  expect(lookup).not.toHaveBeenCalled();
  expect(await check()).toMatchObject([{ policy: "off", status: "available" }]);
  server.settings.update({ updates: { harnesses: { fake: "notify" } } });
  await vi.advanceTimersByTimeAsync(interval - 1);
  expect(lookup).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(lookup).toHaveBeenCalledTimes(3);
  await server.stop();
  await vi.advanceTimersByTimeAsync(interval);
  expect(probe).toHaveBeenCalledTimes(4);
});

it("retains local actions if notifications are disabled during the first inspection", async () => {
  const { server, connect, probe } = fixture(true);
  const slow = deferred<UpdateInstallation | undefined>();
  probe.mockReturnValueOnce(slow.promise);
  await server.start();
  const client = await connect();
  await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
  await client.request("settings.set", { updates: { harnesses: { fake: "off" } } });
  slow.resolve(undefined);
  await vi.waitFor(async () => expect(await client.request("updates.list")).toMatchObject([{
    installed: true, current: "1.0.0", status: "unknown", policy: "off", action: { kind: "open-cli" },
  }]));
  expect(lookup).not.toHaveBeenCalled();
});

it("cancels outdated responses when the user changes policy or replaces the CLI", async () => {
  const { server, connect } = fixture(true);
  const stale = deferred();
  lookup.mockReturnValueOnce(stale.promise);
  await server.start();
  const client = await connect();
  await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());
  await client.request("settings.set", { updates: { harnesses: { fake: "off" } } });
  expect(lookup.mock.calls[0]![1].aborted).toBe(true);
  stale.resolve("9.0.0");
  await expect(client.request("updates.list")).resolves.toMatchObject([{ status: "unknown", policy: "off", current: "1.0.0",
    installed: true, action: { kind: "open-cli" } }]);
  lookup.mockReturnValueOnce(new Promise(() => {}));
  const refresh = client.request("updates.check");
  await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(2));
  await client.request("settings.set", { agents: { fake: { extraArgs: "--other" } } });
  expect(lookup.mock.calls[1]![1].aborted).toBe(true);
  expect(await refresh).toMatchObject([{ status: "unknown", current: null }]);
});

it("reconciles external replacements and removal even with checks disabled", async () => {
  const { server, connect, harness, probe, install } = fixture();
  server.settings.update({ updates: { harnesses: { fake: "off" } } });
  await server.start();
  const client = await connect();
  const ready = await harness.probe();
  const inspect = () => client.request("harness.probe", { harness: harness.id, refresh: true });
  const list = () => client.request("updates.list", { inspect: true });
  lookup.mockResolvedValue("1.2.0");
  await client.request("updates.check", { target: harness.id });
  const readiness = vi.spyOn(harness as Harness, "probe");
  install.version = "1.2.0";
  readiness.mockResolvedValue({ ...ready, path: install.path, version: install.version });
  await inspect();
  expect(await list()).toMatchObject([{ current: "1.2.0", status: "current", policy: "off" }]);
  install.path += ".new";
  readiness.mockResolvedValue({ ...ready, path: install.path, version: install.version });
  await inspect();
  expect(await list()).toMatchObject([{ current: "1.2.0", status: "unknown" }]);
  probe.mockResolvedValue(undefined);
  readiness.mockResolvedValue({ ...ready, installed: false });
  await inspect();
  const [missing] = await list();
  expect(missing).toMatchObject({ installed: false, current: null });
  expect(missing?.action).toBeUndefined();
  expect(lookup).toHaveBeenCalledOnce();
});

it("refreshes the local version on terminal exit without losing a partial update or reusing a different feed", async () => {
  const { server, install, harness } = fixture();
  const readiness = vi.spyOn(harness, "probe");
  const changed = vi.fn();
  const center = new UpdateCenter(server.sessions, changed);
  center.configure(server.settings.get());
  lookup.mockResolvedValue("1.3.0");
  const router = new Router();
  center.register(router);
  await router.dispatch("updates.check", {}, { clientId: "test" });
  await center.refreshLocal("fake");
  expect(changed.mock.lastCall![0][0]).toMatchObject({ current: "1.0.0", latest: "1.3.0", status: "available" });
  install.version = "1.2.0";
  await center.refreshLocal("fake");
  expect(changed.mock.lastCall![0][0]).toMatchObject({ current: "1.2.0", latest: "1.3.0", status: "available" });
  install.version = "1.3.0";
  await center.refreshLocal("fake");
  expect(changed.mock.lastCall![0][0]).toMatchObject({ status: "current" });
  install.source = { kind: "npm", package: "agent", tag: "stable", executable: "npm" };
  await center.refreshLocal("fake");
  expect(changed.mock.lastCall![0][0]).toMatchObject({ status: "unknown" });
  expect(changed.mock.lastCall![0][0].latest).toBeUndefined();
  expect(lookup).toHaveBeenCalledOnce();
  expect(readiness).not.toHaveBeenCalled();
  center.stop();
});

it("distinguishes missing installations, unknown sources, failed lookups and manual instructions", async () => {
  const { server, connect, install, probe } = fixture();
  await server.start();
  const client = await connect();
  const check = () => client.request("updates.check");
  probe.mockResolvedValueOnce(undefined);
  expect(await check()).toMatchObject([{ installed: false, status: "unknown" }]);
  lookup.mockRejectedValueOnce(new Error("offline"));
  expect(await check()).toMatchObject([{ status: "error", action: { kind: "open-cli" } }]);
  install.source = undefined;
  expect(await check()).toMatchObject([{ status: "unknown", installed: true, action: { kind: "open-cli" } }]);
  install.action = { updateUrl: "https://example.invalid/" };
  expect(await check()).toMatchObject([{ action: { kind: "link", url: install.action.updateUrl } }]);
  await expect(client.request("updates.preflight", { target: "fake" })).rejects.toThrow(/no CLI update command/);
  expect(lookup).toHaveBeenCalledOnce();
});

it("can report a release without enabling a command, including during a manual check with notifications off", async () => {
  const { server, connect, install } = fixture();
  install.action = undefined;
  await server.start();
  const client = await connect();
  await client.request("settings.set", { updates: { harnesses: { fake: "off" } } });
  lookup.mockResolvedValue("1.3.0");
  const [row] = await client.request("updates.check");
  expect(row).toMatchObject({ status: "available", policy: "off", latest: "1.3.0" });
  expect(row?.action).toBeUndefined();
  await expect(client.request("updates.preflight", { target: "fake" })).rejects.toThrow(/no CLI update command/);
});

it("requires confirmation of newly affected work and rejects stale commands without stopping sessions", async () => {
  const { server, connect, install, dataDir } = fixture();
  await server.start();
  const client = await connect();
  const create = (harness: string) => client.request("session.create", { harness, draft: {}, input: [{ type: "text", text: "hang" }] });
  await client.request("settings.set", { agents: { fake: { extraArgs: "--profile demo" } } });
  const solo = await create("fake"), member = await create("fake");
  await create("other");
  const teams = server.sessions.repos.teams;
  teams.insertTeam({ id: "team", name: "Crew", projectId: member.projectId, createdAt: 1 });
  teams.insertTeamMember({ teamId: "team", sessionId: member.id, displayName: "Scout", joinedAt: 1, held: true });
  const preview = () => client.request("updates.preflight", { target: "fake" });
  const before = await preview();
  expect(before.work).toMatchObject([{ sessionId: solo.id }, { sessionId: member.id,
    team: { id: "team", name: "Crew", displayName: "Scout" } }]);
  expect(before.path).toBe(install.path);
  expect(before).not.toHaveProperty("command");
  const launch = { purpose: "update" as const, owner: { harness: "fake" }, path: before.path, version: before.version,
    selection: before.selection, confirmed: before.work.map(item => ({ sessionId: item.sessionId, teamId: item.team?.id })) };
  const center = new UpdateCenter(server.sessions, () => {});
  center.configure(server.settings.get());
  const request = { key: "update:fake", cols: 80, rows: 24, cwd: dataDir, launch };
  await expect(terminalCommand(server.sessions, { ...request, launch: { ...launch, confirmed: [] } }, center))
    .rejects.toMatchObject({ data: before });
  expect(await terminalCommand(server.sessions, request, center)).toEqual([process.execPath, "--profile", "demo", "upgrade"]);
  const late = await create("fake");
  await expect(terminalCommand(server.sessions, request, center)).rejects.toMatchObject({
    data: { work: expect.arrayContaining([expect.objectContaining({ sessionId: late.id })]) },
  });
  install.action = { command: ["different", "upgrade"] };
  await expect(terminalCommand(server.sessions, request, center)).rejects.toThrow(/changed/);
  expect(lookup).not.toHaveBeenCalled();
  expect(server.terminals.active()).toEqual([]);
  expect((await preview()).work).toHaveLength(3);
});
