import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_VERSION, PROTOCOL_VERSION } from "@terret/protocol";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { liveServer, stopServer } from "../src/main/server-launcher.ts";
import { IPC } from "../src/shared/bridge.ts";

const electron = vi.hoisted(() => ({
  app: { isPackaged: false, on: vi.fn(), isReady: () => true, setPath: vi.fn(), setAppUserModelId: vi.fn(),
    whenReady: () => Promise.resolve(), requestSingleInstanceLock: vi.fn(), quit: vi.fn() },
  ipcMain: { on: vi.fn(), handle: vi.fn(), removeListener: vi.fn() },
  Notification: { handleActivation: vi.fn<(open: () => void) => void>() },
  nativeTheme: { on: vi.fn() }, BrowserWindow: Object.assign(vi.fn(), { getAllWindows: vi.fn() }),
  dialog: { showMessageBox: vi.fn(), showOpenDialog: vi.fn() },
  shell: { openExternal: vi.fn() },
}));
vi.mock("electron", () => electron);
vi.mock("../src/main/server-launcher.ts", async importOriginal => ({
  ...await importOriginal<typeof import("../src/main/server-launcher.ts")>(), liveServer: vi.fn(), stopServer: vi.fn(),
}));
vi.mock("../src/main/desktop-log.ts", () => ({ log: vi.fn(), logChromiumEvents: vi.fn(), logRenderer: vi.fn() }));
const host = vi.hoisted(() => ({ getEndpoint: vi.fn(async () => ({})), restore: vi.fn(), beforeQuit: vi.fn(), lastWindowClosed: vi.fn(), setAppUpdate: vi.fn() }));
const trayHost = vi.hoisted(() => vi.fn((_open: unknown, _watch: unknown, _has: unknown, _exit: () => void) => host));
vi.mock("../src/main/tray-host.ts", () => ({ trayHost }));
afterEach(() => { vi.resetModules(); vi.clearAllMocks(); vi.unstubAllEnvs(); });

async function launch() {
  const root = mkdtempSync(join(tmpdir(), "terret-desktop-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  vi.stubEnv("TERRET_DATA_DIR", root);
  const win = Object.assign(new EventEmitter(), { webContents: Object.assign(new EventEmitter(), {
    mainFrame: { url: "" },
    loadURL: vi.fn(async (url: string) => { win.webContents.mainFrame.url = url; }),
    session: { setPermissionRequestHandler: vi.fn() },
    isCrashed: () => false, setWindowOpenHandler: vi.fn(), setIgnoreMenuShortcuts: vi.fn(), send: vi.fn(),
  }), close: vi.fn(), reload: vi.fn(), isDestroyed: () => false });
  electron.BrowserWindow.mockImplementation(function () { return win; });
  await import("../src/main/index.ts");
  const listener = (event: string) => electron.app.on.mock.calls.find(([name]) => name === event)![1];
  return { win, listener, renderer: { sender: win.webContents, senderFrame: win.webContents.mainFrame } };
}

it("loads bundled documents and rejects unexpected IPC even from the packaged window's main frame", async () => {
  electron.app.isPackaged = true;
  const icon = vi.spyOn(await import("../src/main/paths.ts"), "iconPath").mockReturnValue("C:/Terret/app/resources/icon/icon.ico");
  onTestFinished(() => { electron.app.isPackaged = false; icon.mockRestore(); });
  electron.app.requestSingleInstanceLock.mockReturnValue(true);
  vi.stubEnv("ELECTRON_RENDERER_URL", "http://127.0.0.1:4321/");
  const { win, renderer } = await launch();
  const { rendererDocument } = await import("../src/main/paths.ts");
  expect(win.webContents.mainFrame.url).toMatch(/^file:.*\/index\.html$/);
  expect(rendererDocument("audio.html")).toMatch(/^file:.*\/audio\.html$/);
  const endpoint = electron.ipcMain.handle.mock.calls.find(([key]) => key === IPC.endpoint)![1];
  await expect(endpoint(renderer)).resolves.toEqual({});
  const url = "https://example.test/";
  const redirect = { url, preventDefault: vi.fn() };
  win.webContents.emit("will-redirect", redirect);
  expect(redirect.preventDefault).toHaveBeenCalledOnce();
  win.webContents.mainFrame.url = url;
  expect(() => endpoint(renderer)).toThrow("Terret window");
});

it("rejects invalid renderer arguments before opening dialogs or touching files", async () => {
  electron.app.requestSingleInstanceLock.mockReturnValue(true);
  const { renderer, win } = await launch();
  const handle = (key: string) => electron.ipcMain.handle.mock.calls.find(([name]) => name === key)![1];
  await expect(handle(IPC.confirmAddFolder)(renderer, 12)).rejects.toThrow("Choose a folder");
  expect(electron.dialog.showMessageBox).not.toHaveBeenCalled();
  await expect(handle(IPC.openSettingsFile)(renderer, "C:/test", {}, "other")).rejects.toThrow("Choose a CLI settings file");
  for (const args of [[[], "test.png", ""], [new Uint8Array(), null, ""], [new Uint8Array(), "test.png", false]])
    await expect(handle(IPC.saveAttachment)(renderer, ...args)).rejects.toThrow("Invalid attachment");
  const selected = electron.ipcMain.on.mock.calls.find(([name]) => name === IPC.selectedSession)![1];
  selected(renderer, {});
  const event = { preventDefault: vi.fn() };
  win.emit("close", event);
  expect(event.preventDefault).not.toHaveBeenCalled();
});

it("loads a loopback development server and falls back to bundled files for other origins", async () => {
  const { rendererDocument } = await import("../src/main/paths.ts");
  vi.stubEnv("ELECTRON_RENDERER_URL", "http://localhost:5173/");
  expect(rendererDocument("index.html")).toBe("http://localhost:5173/");
  expect(rendererDocument("audio.html")).toBe("http://localhost:5173/audio.html");
  vi.stubEnv("ELECTRON_RENDERER_URL", "https://example.test/");
  expect(rendererDocument("index.html")).toMatch(/^file:/);
  expect(rendererDocument("audio.html")).toMatch(/^file:/);
});

it.skipIf(process.platform !== "win32").each([false, true])("uses the Start-menu shortcut identity before attaching (tray only: %s)", async trayOnly => {
  electron.app.isPackaged = true;
  const argv = process.argv;
  if (trayOnly) process.argv = [...argv, "--tray"];
  const icon = vi.spyOn(await import("../src/main/paths.ts"), "iconPath").mockReturnValue("C:/Terret/app/resources/icon/icon.ico");
  onTestFinished(() => { process.argv = argv; electron.app.isPackaged = false; icon.mockRestore(); });
  electron.app.requestSingleInstanceLock.mockReturnValue(true);
  await launch();
  expect(electron.app.setAppUserModelId).toHaveBeenCalledWith("dev.terret.app");
  await vi.waitFor(() => expect(host.getEndpoint).toHaveBeenCalledOnce());
  expect(electron.app.setAppUserModelId.mock.invocationCallOrder[0]).toBeLessThan(host.getEndpoint.mock.invocationCallOrder[0]!);
  expect(electron.BrowserWindow).toHaveBeenCalledTimes(trayOnly ? 0 : 1);
  if (trayOnly) {
    electron.Notification.handleActivation.mock.calls[0]![0]();
    expect(electron.BrowserWindow).toHaveBeenCalledOnce();
  }
});

it("gives only a focused history field Electron's reload shortcut", async () => {
  electron.app.requestSingleInstanceLock.mockReturnValue(true);
  const { win, renderer } = await launch();
  const focus = electron.ipcMain.on.mock.calls.find(([name]) => name === IPC.promptHistoryFocus)![1];
  const key = (key: string, shift = false) => win.webContents.emit("before-input-event", {}, { key, control: true, shift, alt: false });
  focus(renderer, true);
  key("r"); key("r", true); key("c");
  focus(renderer, false);
  key("r");
  expect(win.webContents.setIgnoreMenuShortcuts.mock.calls).toEqual([[true], [false], [false], [false]]);
});

it("reloads every window on a confirmed restore and holds rediscovery until the restored server is ready", async () => {
  electron.app.requestSingleInstanceLock.mockReturnValue(true);
  const { win, renderer } = await launch();
  const other = { reload: vi.fn() };
  electron.BrowserWindow.getAllWindows.mockReturnValue([win, other]);
  const { createBackup } = await import("@terret/store/backups");
  const dir = process.env.TERRET_DATA_DIR!;
  const choice = await createBackup(dir);
  const future = "1.0.0-1000000-2026-12-05T12-30-00.000Z";
  mkdirSync(join(dir, "backups", future));
  electron.dialog.showMessageBox.mockResolvedValue({ response: 1 });
  const ready = Promise.withResolvers<void>();
  host.restore.mockReturnValue(ready.promise);
  const handle = (name: string) => electron.ipcMain.handle.mock.calls.find(([key]) => key === name)![1];
  await expect(handle(IPC.listBackups)(renderer)).resolves.toEqual(expect.arrayContaining([
    expect.objectContaining({ name: choice, protected: false, problem: undefined }),
    { name: future, version: "1.0.0", schema: 1000000, time: "2026-12-05T12:30:00.000Z", protected: false, problem: expect.stringContaining("inventory") },
  ]));
  await expect(handle(IPC.restoreBackup)(renderer, future)).rejects.toThrow("inventory");
  await expect(handle(IPC.restoreBackup)(renderer, "../")).rejects.toThrow("completed backup");
  expect(electron.dialog.showMessageBox).not.toHaveBeenCalled();
  const restoring = handle(IPC.restoreBackup)(renderer, choice);
  await vi.waitFor(() => expect(host.restore).toHaveBeenCalledOnce(), { timeout: 5000 });
  expect(electron.dialog.showMessageBox).toHaveBeenCalledWith(win, expect.objectContaining({ noLink: true }));
  expect(win.reload).toHaveBeenCalledOnce();
  expect(other.reload).toHaveBeenCalledOnce();
  host.getEndpoint.mockClear();
  const reconnect = handle(IPC.endpoint)(renderer);
  expect(host.getEndpoint).not.toHaveBeenCalled();
  ready.resolve();
  await restoring;
  await reconnect;
  expect(host.getEndpoint).toHaveBeenCalledOnce();
});

it("rejects a confirmed damaged backup before reloading or stopping the server", async () => {
  electron.app.requestSingleInstanceLock.mockReturnValue(true);
  const { win, renderer } = await launch();
  const dir = process.env.TERRET_DATA_DIR!;
  const { createBackup } = await import("@terret/store/backups");
  const damaged = await createBackup(dir);
  electron.dialog.showMessageBox.mockImplementationOnce(async () => {
    rmSync(join(dir, "backups", damaged, "inventory.json"));
    return { response: 1 };
  });
  electron.BrowserWindow.getAllWindows.mockReturnValue([win]);
  const handle = electron.ipcMain.handle.mock.calls.find(([key]) => key === IPC.restoreBackup)![1];
  await expect(handle(renderer, damaged)).rejects.toThrow(/inventory is missing/);
  expect(win.reload).not.toHaveBeenCalled();
  expect(host.restore).not.toHaveBeenCalled();
});

it("confirms deletion, rechecks recovery protection and never stops or reloads Terret", async () => {
  electron.app.requestSingleInstanceLock.mockReturnValue(true);
  const { win, renderer } = await launch();
  const { createBackup, restoreMarker } = await import("@terret/store/backups");
  const dir = process.env.TERRET_DATA_DIR!;
  const choice = await createBackup(dir);
  const remove = electron.ipcMain.handle.mock.calls.find(([key]) => key === IPC.deleteBackup)![1];
  const restore = electron.ipcMain.handle.mock.calls.find(([key]) => key === IPC.restoreBackup)![1];
  await expect(remove(renderer, "../")).rejects.toThrow("completed backup");
  expect(electron.dialog.showMessageBox).not.toHaveBeenCalled();
  electron.dialog.showMessageBox.mockResolvedValueOnce({ response: 0 });
  expect(await remove(renderer, choice)).toBe(false);
  expect(electron.dialog.showMessageBox).toHaveBeenCalledWith(win, expect.objectContaining({
    buttons: ["Cancel", "Delete backup"], cancelId: 0, defaultId: 0,
  }));
  const confirmation = Promise.withResolvers<{ response: number }>();
  electron.dialog.showMessageBox.mockReturnValueOnce(confirmation.promise);
  const pending = remove(renderer, choice);
  expect(() => restore(renderer, choice)).toThrow(/current backup operation/);
  writeFileSync(join(dir, restoreMarker), choice);
  confirmation.resolve({ response: 1 });
  await expect(pending).rejects.toThrow(/needed for recovery/);
  expect(existsSync(join(dir, "backups", choice))).toBe(true);
  rmSync(join(dir, restoreMarker));
  electron.dialog.showMessageBox.mockResolvedValueOnce({ response: 1 });
  expect(await remove(renderer, choice)).toBe(true);
  expect(existsSync(join(dir, "backups", choice))).toBe(false);
  expect(win.reload).not.toHaveBeenCalled();
  expect(host.restore).not.toHaveBeenCalled();
});

it("resumes app quit after the stopped server's workspace acknowledges the draft flush", async () => {
  electron.app.requestSingleInstanceLock.mockReturnValue(true);
  const { win, listener, renderer } = await launch();
  const ipc = (event: string) => electron.ipcMain.on.mock.calls.find(([name]) => name === event)![1];
  ipc(IPC.selectedSession)(renderer, "session");
  trayHost.mock.calls[0]![3]();
  listener("before-quit")({ preventDefault: vi.fn() });
  const event = { preventDefault: vi.fn() };
  win.emit("close", event);
  expect(event.preventDefault).toHaveBeenCalledOnce();
  ipc(IPC.draftsFlushed)(renderer);
  expect(electron.app.quit).toHaveBeenCalledTimes(2);
});

it("keeps a different build's desktop launch alive until the previous tray releases the profile", async () => {
  electron.app.requestSingleInstanceLock.mockImplementationOnce(() => {
    writeFileSync(join(process.env.TERRET_DATA_DIR!, "profile", "desktop-build"), "old");
    return false;
  }).mockReturnValue(true);
  await launch();
  await vi.waitFor(() => expect(trayHost).toHaveBeenCalledOnce());
  expect(electron.app.quit).not.toHaveBeenCalled();
  expect(electron.app.requestSingleInstanceLock).toHaveBeenCalledWith({ build: APP_VERSION + "/" + PROTOCOL_VERSION });
});

it("checks a standalone server before a desktop launch can be forwarded to its tray", async () => {
  const old = { version: "previous", protocolVersion: PROTOCOL_VERSION, pid: 123, startedAt: "then", token: "t", port: 4321 };
  vi.mocked(liveServer).mockResolvedValueOnce(old);
  vi.mocked(stopServer).mockResolvedValueOnce("clean");
  electron.app.requestSingleInstanceLock.mockReturnValue(true);
  await launch();
  expect(stopServer).toHaveBeenCalledWith(old, process.env.TERRET_DATA_DIR);
  expect(vi.mocked(stopServer).mock.invocationCallOrder[0]).toBeLessThan(electron.app.requestSingleInstanceLock.mock.invocationCallOrder[0]!);
  expect(electron.dialog.showMessageBox).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ detail: expect.stringContaining("previous") }));
});

it("yields a running desktop to another build and leaves the authenticated shutdown to its successor", async () => {
  electron.app.requestSingleInstanceLock.mockReturnValue(true);
  const { listener } = await launch();
  listener("second-instance")({}, ["Terret.exe"], "", { build: "other" });
  expect(electron.app.quit).toHaveBeenCalledOnce();
  listener("before-quit")({ preventDefault: vi.fn() });
  expect(host.beforeQuit).not.toHaveBeenCalled();
});

it("denies permission requests and limits IPC to the app's main frame", async () => {
  electron.app.requestSingleInstanceLock.mockReturnValue(true);
  const { win, renderer } = await launch();
  const answer = vi.fn();
  win.webContents.session.setPermissionRequestHandler.mock.calls[0]![0](win.webContents, "media", answer);
  expect(answer).toHaveBeenCalledWith(false);
  const endpoint = electron.ipcMain.handle.mock.calls.find(([channel]) => channel === IPC.endpoint)![1];
  expect(() => endpoint({ ...renderer, sender: {} })).toThrow("Terret window");
  expect(() => endpoint({ ...renderer, senderFrame: {} })).toThrow("Terret window");
  expect(() => endpoint({ ...renderer, senderFrame: null })).toThrow("Terret window");
  await expect(endpoint(renderer)).resolves.toEqual({});
});

it("hands web links to the default browser and denies every new window", async () => {
  electron.app.requestSingleInstanceLock.mockReturnValue(true);
  const { win } = await launch();
  const open = win.webContents.setWindowOpenHandler.mock.calls[0]![0];
  expect(open({ url: "https://example.com/help" })).toEqual({ action: "deny" });
  expect(open({ url: "file:///C:/example.txt" })).toEqual({ action: "deny" });
  expect(electron.shell.openExternal).toHaveBeenCalledExactlyOnceWith("https://example.com/help");
});

it("reports an OS browser launch failure through the main-frame bridge", async () => {
  electron.app.requestSingleInstanceLock.mockReturnValue(true);
  const { renderer } = await launch();
  const open = electron.ipcMain.handle.mock.calls.find(([channel]) => channel === IPC.openExternal)![1];
  electron.shell.openExternal.mockRejectedValueOnce(new Error("OS error"));
  await expect(open(renderer, "https://example.com/help")).rejects.toThrow("Windows could not open the link");
  await expect(open(renderer, "file:///C:/example.txt")).rejects.toThrow("Only HTTP and HTTPS");
  await expect(open(renderer, "https://example.com/help")).resolves.toBeUndefined();
  expect(electron.shell.openExternal.mock.calls).toEqual([["https://example.com/help"], ["https://example.com/help"]]);
});
