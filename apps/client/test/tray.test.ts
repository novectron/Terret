import { createRequire } from "node:module";
import { build } from "vite";
import { inspectDatabase, listBackups, mainFile, restoreBackup, restoreGeneration } from "@terret/store/backups";
import { openDataFolder } from "../../server/src/upgrade.ts";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_VERSION, PROTOCOL_VERSION, defaultSettings } from "@terret/protocol";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { trayHost } from "../src/main/tray-host.ts";
import { notify } from "../src/main/tray.ts";
import { ensureServer, liveServer, stopServer } from "../src/main/server-launcher.ts";

const mocks = vi.hoisted(() => ({
  registry: vi.fn(() => ({ stdout: "SystemUsesLightTheme    REG_DWORD    0x1" })), onTheme: vi.fn(), offTheme: vi.fn(),
  profile: "", events: new Map<string, (params: unknown) => void>(), request: vi.fn().mockResolvedValue([]), open: vi.fn(), click: vi.fn(),
  notify: vi.fn(), menu: vi.fn(), image: vi.fn(), tooltip: vi.fn(), destroy: vi.fn(), confirm: vi.fn(),
  supported: vi.fn(() => true), readShortcutLink: vi.fn(),
}));
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), spawnSync: mocks.registry,
}));
vi.mock("electron", () => ({
  Tray: class {
    on = mocks.click;
    setContextMenu = mocks.menu;
    setImage = mocks.image;
    setToolTip = mocks.tooltip;
    destroy = mocks.destroy;
  },
  Menu: { buildFromTemplate: (template: unknown) => template },
  Notification: class {
    static isSupported = mocks.supported;
    constructor(alert: unknown) { mocks.notify(alert); }
    once = mocks.open;
    show() {}
  },
  app: { isPackaged: true, getPath: (name: string) => name === "exe" ? join(mocks.profile, "Terret.exe") : mocks.profile },
  shell: { readShortcutLink: mocks.readShortcutLink },
  dialog: { showMessageBox: mocks.confirm },
  nativeTheme: { on: mocks.onTheme, off: mocks.offTheme },
}));
vi.mock("../src/main/desktop-log.ts", () => ({ log: vi.fn() }));
vi.mock("../src/main/paths.ts", () => ({ iconPath: (name: string) => join(import.meta.dirname, "../build/icon", name), dataDir: () => "", serverScript: () => "" }));
const current = { url: "local", token: "test", pid: process.pid, terretPid: process.pid,
  version: APP_VERSION, protocolVersion: PROTOCOL_VERSION };
vi.mock("../src/main/server-launcher.ts", async importOriginal => ({
  ...await importOriginal<typeof import("../src/main/server-launcher.ts")>(),
  ensureServer: vi.fn(async () => current), liveServer: vi.fn(), stopServer: vi.fn(),
}));
vi.mock("@terret/client-sdk", () => ({
  TerretClient: class {
    state = "open";
    connect = async () => ({ settings: defaultSettings() });
    request = mocks.request;
    on = (event: string, cb: (params: unknown) => void) => mocks.events.set(event, cb);
    onState = (cb: (state: string) => void) => { this.close = () => cb("closed"); };
    close() {}
  },
}));
afterEach(() => { vi.clearAllMocks(); vi.useRealTimers(); });

function installedShortcut() {
  mocks.profile = mkdtempSync(join(tmpdir(), "tray-"));
  onTestFinished(() => rmSync(mocks.profile, { recursive: true, force: true }));
  const link = join(mocks.profile, "Programs", "Terret.lnk");
  writeFileSync(join(mocks.profile, "start-menu-link"), link, "utf16le");
  mocks.readShortcutLink.mockReturnValue({
    appUserModelId: "dev.terret.app", toastActivatorClsid: "{AFA59E30-2563-49AD-B9B8-B7EE4FA1A70D}",
    target: join(mocks.profile, "Terret.exe"), cwd: mocks.profile,
  });
  return link;
}

it.skipIf(process.platform !== "win32")("leaves a removed Start-menu shortcut alone", async () => {
  const path = installedShortcut();
  mocks.readShortcutLink.mockImplementationOnce(() => { throw new Error("Missing shortcut"); });
  expect(await notify({ title: "Terret", body: "Ready", silent: true }, vi.fn())).toBe(false);
  expect(mocks.readShortcutLink).toHaveBeenCalledWith(path);
  expect(mocks.supported).not.toHaveBeenCalled();
});

it("applies the app update preference on attach, settings changes and reconnect", async () => {
  const policy = vi.fn();
  const host = trayHost(vi.fn(), () => false, () => true, vi.fn(), vi.fn(), policy);
  await host.getEndpoint();
  expect(policy).toHaveBeenLastCalledWith("notify");
  const previous = mocks.events.get("settings.changed")!;
  const disabled = { ...defaultSettings(), updates: { app: "off", harnesses: {} } };
  previous(disabled);
  expect(policy).toHaveBeenLastCalledWith("off");
  await host.restore(async () => {});
  expect(policy).toHaveBeenLastCalledWith("notify");
  previous(disabled);
  expect(policy).toHaveBeenLastCalledWith("notify");
});

it("counts enabled updates once with no window and ignores late snapshots", async () => {
  const wait = Promise.withResolvers<unknown[]>();
  mocks.request.mockImplementation(async method => method === "updates.list" ? wait.promise : []);
  const host = trayHost(vi.fn(), () => false, () => false, vi.fn(), vi.fn());
  await host.getEndpoint();
  host.setAppUpdate({ current: "1", phase: "downloaded", available: "3", downloaded: "2", canInstall: true });
  const row = { id: "demo", policy: "notify", status: "available", latest: "1.2.0" };
  const changed = mocks.events.get("updates.changed")!;
  changed([row, { ...row, id: "disabled", policy: "off" }, { ...row, id: "old", status: "unknown", comparison: "older" }]);
  wait.resolve([]);
  await wait.promise;
  await vi.waitFor(() => expect(mocks.tooltip).toHaveBeenLastCalledWith("Terret · Idle · 2 updates available"));
  mocks.events.get("settings.changed")!({ ...defaultSettings(), updates: { app: "off", harnesses: {} } });
  expect(mocks.tooltip).toHaveBeenLastCalledWith("Terret · Idle · 1 update available");
  changed([]);
  expect(mocks.tooltip).toHaveBeenLastCalledWith("Terret · Idle");
  mocks.request.mockResolvedValue([]);
});

it("observes a standalone server without opening a window or showing the last-close notice", async () => {
  const open = vi.fn(), exit = vi.fn();
  mocks.request.mockResolvedValue([]);
  const host = trayHost(open, () => false, () => false, exit, vi.fn());
  await host.getEndpoint();
  expect(open).not.toHaveBeenCalled();
  expect(mocks.notify).not.toHaveBeenCalled();
  const menu = mocks.menu.mock.lastCall![0];
  menu.find((i: { label: string }) => i.label === "Quit Terret").click();
  expect(mocks.request).toHaveBeenCalledWith("server.shutdown");
  expect(mocks.confirm).not.toHaveBeenCalled();
  mocks.events.get("server.stopping")!({ reason: "shutdown requested by client" });
  expect(exit).toHaveBeenCalledOnce();
});

it("closes the window into the tray, delivers the finished alert, reopens, confirms Quit and removes the icon on server stop", async () => {
  installedShortcut();
  let window = true;
  const open = vi.fn(() => { window = true; });
  const exit = vi.fn();
  const session = { id: "s", title: "Fix the build", status: "working", pendingRequests: 0 };
  mocks.request.mockImplementation(async method => method === "session.list" ? [session] : []);
  const host = trayHost(open, () => window, () => window, exit, vi.fn());
  const [first, second] = await Promise.all([host.getEndpoint(), host.getEndpoint()]);
  expect(first).toBe(second);
  const menu = mocks.menu.mock.lastCall![0];
  expect(menu.filter((i: { label?: string }) => i.label).map((i: { label: string }) => i.label)).toEqual(["Open", "1 working", "Quit Terret"]);
  expect(menu[1].enabled).toBe(false);
  expect(mocks.tooltip).toHaveBeenLastCalledWith("Terret · 1 working");
  window = false;
  host.lastWindowClosed();
  expect(mocks.request).toHaveBeenCalledWith("desktop.windowClosed");
  const notice = expect.objectContaining({ body: expect.stringMatching(/overflow behind the arrow.*Quit Terret/) });
  expect(mocks.notify).toHaveBeenCalledExactlyOnceWith(notice);
  const marker = join(mocks.profile, "tray-notice-shown");
  expect(existsSync(marker)).toBe(false);
  host.lastWindowClosed();
  expect(mocks.notify).toHaveBeenCalledOnce();
  mocks.open.mock.calls.find(([event]) => event === "failed")![1]({}, "Windows refused");
  await vi.waitFor(() => { host.lastWindowClosed(); expect(mocks.notify).toHaveBeenCalledTimes(2); });
  expect(existsSync(marker)).toBe(false);
  mocks.open.mock.calls.findLast(([event]) => event === "show")![1]();
  await vi.waitFor(() => expect(existsSync(marker)).toBe(true));
  mocks.notify.mockClear();
  mocks.open.mockClear();
  mocks.events.get("session.turnFinished")!({ sessionId: "s" });
  expect(mocks.notify).toHaveBeenCalledExactlyOnceWith({ title: session.title, body: "Finished.", silent: false });
  mocks.open.mock.calls.find(([event]) => event === "click")![1]();
  expect(open).toHaveBeenCalledWith("s");
  window = false;
  host.lastWindowClosed();
  expect(mocks.notify).toHaveBeenCalledOnce();
  mocks.click.mock.lastCall![1]();
  expect(window).toBe(true);
  mocks.events.get("session.updated")!({ ...session, pendingRequests: 1 });
  const [normal] = mocks.image.mock.calls[0]!;
  const [badge] = mocks.image.mock.lastCall!;
  expect(normal).toContain(join("on-light", "Tray-Normal.ico"));
  expect(badge).toContain(join("on-light", "Tray-Amber.ico"));
  const updated = mocks.onTheme.mock.lastCall![1];
  mocks.registry.mockReturnValueOnce({ stdout: "SystemUsesLightTheme    REG_DWORD    0x0" });
  updated();
  expect(mocks.image.mock.lastCall![0]).toContain(join("on-dark", "Tray-Amber.ico"));

  mocks.confirm.mockResolvedValueOnce({ response: 0 });
  const beforeQuit = { preventDefault: vi.fn() };
  host.beforeQuit(beforeQuit);
  await Promise.resolve();
  expect(beforeQuit.preventDefault).toHaveBeenCalledOnce();
  expect(mocks.request).not.toHaveBeenCalledWith("server.shutdown");
  mocks.confirm.mockResolvedValueOnce({ response: 1 });
  menu.find((i: { label: string }) => i.label === "Quit Terret").click();
  expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ noLink: true,
    message: "Work is still running. Stop the server and quit?", buttons: ["Keep running", "Quit"] }));
  await vi.waitFor(() => expect(mocks.request).toHaveBeenCalledWith("server.shutdown"));
  mocks.events.get("server.stopping")!({ reason: "shutdown requested by client" });
  expect(mocks.destroy).toHaveBeenCalledOnce();
  expect(mocks.offTheme).toHaveBeenCalledWith("updated", updated);
  expect(exit).toHaveBeenCalledOnce();
  await expect(host.getEndpoint()).rejects.toThrow("stopping");
});

it("checks a background attachment against the window build when a window opens during startup", async () => {
  let window = false;
  const notice = vi.fn(), exit = vi.fn();
  const host = trayHost(vi.fn(), () => false, () => window, exit, notice);
  vi.mocked(ensureServer).mockResolvedValueOnce({ ...current, version: "older" })
    .mockImplementationOnce(async (_dir, _script, onStopped) => { onStopped("older", "forced"); return current; });
  const background = host.getEndpoint();
  window = true;
  const foreground = host.getEndpoint();
  expect(await background).toMatchObject({ version: "older" });
  expect(await foreground).toBe(current);
  expect(vi.mocked(ensureServer).mock.calls.map(call => call[3])).toEqual([true, false]);
  expect(notice).toHaveBeenCalledExactlyOnceWith("older", "forced");
  expect(exit).not.toHaveBeenCalled();
});

it("waits for restore and gives the tray and waiting windows the replacement server", async () => {
  installedShortcut();
  const exit = vi.fn();
  const host = trayHost(vi.fn(), () => false, () => true, exit, vi.fn());
  const restored = { ...current, pid: current.pid + 1, token: "restored", url: "replacement" };
  mocks.request.mockResolvedValue([]);
  vi.mocked(ensureServer).mockResolvedValueOnce(current).mockResolvedValueOnce(restored);
  const first = host.getEndpoint();
  const copying = Promise.withResolvers<void>();
  const copyStarted = Promise.withResolvers<void>();
  const old = { ...current, port: 123, startedAt: "previous" };
  vi.mocked(liveServer).mockResolvedValueOnce(old);
  let oldStopping: (params: unknown) => void;
  vi.mocked(stopServer).mockImplementationOnce(async () => {
    oldStopping = mocks.events.get("server.stopping")!;
    oldStopping({});
    return "clean";
  });
  const restore = host.restore(() => { copyStarted.resolve(); return copying.promise; });
  const waiting = host.getEndpoint();
  await copyStarted.promise;
  expect(await first).toBe(current);
  expect(stopServer).toHaveBeenCalledExactlyOnceWith(old, "");
  expect(ensureServer).toHaveBeenCalledTimes(1);
  expect(mocks.destroy).toHaveBeenCalledOnce();
  expect(exit).not.toHaveBeenCalled();
  copying.resolve();
  expect(await restore).toBe(restored);
  expect(await waiting).toBe(restored);
  expect(await host.getEndpoint()).toBe(restored);
  expect(ensureServer).toHaveBeenCalledTimes(2);
  expect(mocks.click).toHaveBeenCalledTimes(2);
  oldStopping!({});
  expect(exit).not.toHaveBeenCalled();
  mocks.events.get("session.updated")!({ id: "s", title: "Restored session", pendingRequests: 1 });
  expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Restored session" }));
  mocks.events.get("server.stopping")!({});
  expect(exit).toHaveBeenCalledOnce();
});

it("leaves a failed startup on recovery and allows restore without a running server", async () => {
  vi.useFakeTimers();
  const host = trayHost(vi.fn(), () => false, () => true, vi.fn(), vi.fn());
  vi.mocked(ensureServer).mockRejectedValueOnce(new Error("Unknown migration"));
  await expect(host.getEndpoint()).rejects.toThrow("Unknown migration");
  await vi.advanceTimersByTimeAsync(3000);
  expect(ensureServer).toHaveBeenCalledTimes(1);
  const failed = host.restore(async () => { throw new Error("Backup unavailable"); });
  await Promise.all([expect(failed).rejects.toThrow("Backup unavailable"),
    expect(host.getEndpoint()).rejects.toThrow("Backup unavailable")]);
  await expect(host.restore(async () => {})).resolves.toBe(current);
  expect(stopServer).not.toHaveBeenCalled();
});

it("restores N's pre-upgrade backup from its refusal screen before launching N again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terret-rollback-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const first = await openDataFolder(dir);
  first.setJson("message", "before upgrade");
  first.close();

  // Compile the same test-only migration switch as build.mjs, isolated from the shipping bundle.
  const outfile = join(dir, "next.cjs");
  await build({ configFile: false, cacheDir: join(dir, "cache"), logLevel: "error", define: { __TEST_MIGRATIONS__: "true" },
    build: { outDir: dir, emptyOutDir: false, target: "node24",
      lib: { entry: join(import.meta.dirname, "../../server/src/upgrade.ts"), formats: ["cjs"], fileName: () => "next.cjs" },
      rollupOptions: { external: /^node:/ } } });
  const next = createRequire(import.meta.url)(outfile) as typeof import("../../server/src/upgrade.ts");
  const file = join(dir, mainFile);
  const before = inspectDatabase(file);
  vi.stubEnv("TERRET_FAIL_MIGRATION", "1");
  try { await expect(next.openDataFolder(dir)).rejects.toThrow("Injected migration failure"); }
  finally { vi.unstubAllEnvs(); }
  expect(inspectDatabase(file)).toEqual(before);
  const upgraded = await next.openDataFolder(dir);
  upgraded.setJson("message", "after upgrade");
  upgraded.close();
  expect(inspectDatabase(file)).toEqual({ ids: [...before.ids, 1_000_000], version: "0.1.1" });

  const [backup] = listBackups(dir);
  const host = trayHost(vi.fn(), () => false, () => true, vi.fn(), vi.fn());
  vi.mocked(ensureServer).mockImplementationOnce(async () => {
    (await openDataFolder(dir)).close();
    return current;
  });
  await expect(host.getEndpoint()).rejects.toThrow("written by Terret 0.1.1.");
  vi.mocked(ensureServer).mockImplementationOnce(async () => {
    const restored = await openDataFolder(dir);
    try { expect(restored.getJson("message")).toBe("before upgrade"); }
    finally { restored.close(); }
    return current;
  });
  await host.restore(async () => {
    expect(ensureServer).toHaveBeenCalledTimes(1);
    await restoreBackup(dir, backup!.name);
    expect(restoreGeneration(dir)).toBeTruthy();
  });
  expect(stopServer).not.toHaveBeenCalled();
  expect(ensureServer).toHaveBeenCalledTimes(2);
});
