import { errorText } from "../shared/error-text.ts";
import { log, logChromiumEvents, logRenderer } from "./desktop-log.ts";
import { createBrowserHost } from "./browser/host.ts";
import { liveServer, matchesBuild, stopServer } from "./server-launcher.ts";
import { trayHost } from "./tray-host.ts";
import { appUserModelId, notify } from "./tray.ts";
import { attachmentToOpen, readAttachment, saveAttachment } from "./attachments.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { APP_VERSION, NativeContext, PROTOCOL_VERSION } from "@terret/protocol";
import { relativePath } from "@terret/platform";
import { homedir } from "node:os";
import { lstat, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { spawn } from "node:child_process";
import { BrowserWindow, Notification, app, dialog, ipcMain, nativeTheme, powerMonitor, shell, systemPreferences } from "electron";
import { IPC, TITLEBAR, type TextExport, type SystemAppearance, type ThemeSource, type WindowColors } from "../shared/bridge.ts";
import { deletableBackup } from "@terret/store/backups";
import { backupJob } from "./backup-jobs.ts";
import { dataDir, iconPath, isRendererDocument, loadRendererDocument, preloadScript, rendererDocument } from "./paths.ts";
import { saveText } from "./save-text.ts";
import { createUpdates } from "./updates/updater.ts";
import { updateFeed } from "./updates/feed.ts";

let win: BrowserWindow | null = null;
let windowDocument: string;
let quitting = false;
let host: ReturnType<typeof trayHost>;
let preparing = false;

let selected: string | null | undefined;
let pendingSession: string | undefined;
const browser = createBrowserHost(openExternal, async () => Number(new URL((await host.getEndpoint()).url).port));

function openWindow(sessionId?: string) {
  if (!win) createWindow();
  else {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
  if (!sessionId) return;
  if (selected === undefined) pendingSession = sessionId;
  else win?.webContents.send(IPC.openSession, sessionId);
}

function system(): SystemAppearance {
  return {
    dark: nativeTheme.shouldUseDarkColors,
    reducedMotion: !systemPreferences.getAnimationSettings().shouldRenderRichAnimation,
  };
}

function createWindow(): void {
  const dark = nativeTheme.shouldUseDarkColors;
  win = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 760,
    minHeight: 520,
    show: false,
    title: "Terret",
    icon: iconPath("icon.ico"),
    backgroundColor: TITLEBAR.background[dark ? "dark" : "light"],
    titleBarStyle: "hidden",
    titleBarOverlay: {
      color: TITLEBAR.color,
      symbolColor: TITLEBAR.symbols[dark ? "dark" : "light"],
      height: TITLEBAR.height,
    },
    webPreferences: {
      preload: preloadScript(),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: true,
    },
  });

  const current = win;
  logRenderer(current.webContents);
  browser.attach(current);
  current.webContents.session.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  // Let the renderer receive history search before Electron's default Reload accelerator.
  let historyKeys = false;
  const historyFocus = (event: Electron.IpcMainEvent, enabled: boolean) => {
    if (fromWindow(event)) historyKeys = enabled === true;
  };
  ipcMain.on(IPC.promptHistoryFocus, historyFocus);
  current.once("closed", () => ipcMain.removeListener(IPC.promptHistoryFocus, historyFocus));
  current.webContents.on("before-input-event", (_event, key) => {
    current.webContents.setIgnoreMenuShortcuts(historyKeys && key.control && !key.shift && !key.alt && key.key.toLowerCase() === "r");
  });
  // A close can arrive during the debounce or while a previous save is still in flight.
  let closing = false, flushed = false;
  const finish = (event: Electron.IpcMainEvent, error?: string) => {
    if (!closing || !fromWindow(event)) return;
    if (error) {
      closing = false;
      dialog.showErrorBox("Terret couldn’t save drafts", error);
      return;
    }
    flushed = true;
    if (quitting) app.quit();
    else current.close();
  };
  ipcMain.on(IPC.draftsFlushed, finish);
  current.once("closed", () => ipcMain.removeListener(IPC.draftsFlushed, finish));
  current.on("close", event => {
    if (host.installing) return;
    if (preparing) { event.preventDefault(); return; }
    if (flushed || selected === undefined || current.webContents.isCrashed()) return;
    event.preventDefault();
    if (!closing) current.webContents.send(IPC.closeWindow);
    closing = true;
  });

  win.once("ready-to-show", () => win?.show());
  win.webContents.on("did-start-navigation", ({ isSameDocument, isMainFrame }) => {
    if (isMainFrame && !isSameDocument) selected = undefined;
  });
  win.on("closed", () => { win = null; selected = undefined; });

  // Links open in the default browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void openExternal(url).catch(log);
    return { action: "deny" };
  });
  windowDocument = rendererDocument("index.html");
  void loadRendererDocument(current.webContents, windowDocument).catch(log);
}

// The instance lock and Chromium's localStorage belong to the same data folder.
const profile = join(dataDir(), "profile");
try {
  mkdirSync(profile, { recursive: true });
} catch (err) {
  log(err);
  if (!process.argv.includes("--tray")) dialog.showErrorBox("Terret can't start", `Terret couldn't create its profile folder:\n${profile}\n\n${errorText(err)}\n\nCheck write access to the data folder, or set TERRET_DATA_DIR to a writable folder.`);
  app.exit(1);
}
app.setPath("userData", profile);
app.setPath("sessionData", profile);
const build = APP_VERSION + "/" + PROTOCOL_VERSION;
const buildFile = join(profile, "desktop-build");
const trayOnly = process.argv.includes("--tray");

let stoppedStandalone: { version: string; mode: "clean" | "forced" } | undefined;

function stoppedNotice(version: string, mode: "clean" | "forced") {
  if (win) void dialog.showMessageBox(win, { type: "info", noLink: true, message: "Terret stopped the previous server",
    detail: `Running turns on Terret ${version} stopped.` + (mode === "forced" ? " The server took too long to close, so Terret ended its process." : "") });
}

async function takeProfile() {
  // A standalone daemon can already own a tray before a desktop build has claimed this profile.
  const standalone = !trayOnly && !existsSync(buildFile) ? await liveServer(dataDir()) : undefined;
  if (standalone && !matchesBuild(standalone)) {
    stoppedStandalone = { version: standalone.version, mode: await stopServer(standalone, dataDir()) };
  }
  const deadline = Date.now() + 30_000;
  while (!app.requestSingleInstanceLock({ build })) {
    if (trayOnly || (standalone && matchesBuild(standalone) && !existsSync(buildFile)) || (existsSync(buildFile) && readFileSync(buildFile, "utf8") === build)) return false;
    if (Date.now() >= deadline) throw new Error("The previous Terret desktop is still closing. Try again.");
    await delay(100);
  }
  writeFileSync(buildFile, build);
  return true;
}

type RendererEvent = Electron.IpcMainEvent | Electron.IpcMainInvokeEvent;

function fromWindow(event: RendererEvent) {
  const { sender, senderFrame } = event;
  return sender === win?.webContents && senderFrame !== null && senderFrame === sender.mainFrame &&
    isRendererDocument(senderFrame.url, windowDocument);
}

function handle<T extends unknown[]>(channel: string, action: (window: BrowserWindow, ...args: T) => unknown) {
  ipcMain.handle(channel, (event, ...args: T) => {
    if (!win || !fromWindow(event)) throw new Error("IPC request must come from the Terret window.");
    return action(win, ...args);
  });
}

function on<T extends unknown[]>(channel: string, action: (window: BrowserWindow, ...args: T) => void) {
  ipcMain.on(channel, (event, ...args: T) => {
    if (win && fromWindow(event)) action(win, ...args);
  });
}

async function openExternal(url: unknown) {
  if (typeof url !== "string" || !/^https?:\/\//i.test(url) || !URL.canParse(url)) {
    throw new Error("Only HTTP and HTTPS links can be opened.");
  }
  try { await shell.openExternal(url); }
  catch { throw new Error("Windows could not open the link in your browser."); }
}

function startDesktop() {
  logChromiumEvents();
  app.setAppUserModelId(app.isPackaged ? appUserModelId : process.execPath);
  let appUpdates: ReturnType<typeof createUpdates> | undefined;
  host = trayHost(openWindow, id => !!win?.webContents.isFocused() && win.isVisible() && selected === id,
    () => win !== null, () => app.quit(), stoppedNotice, policy => appUpdates?.setPolicy(policy), browser.connect);
  let handingOff = false;
  app.on("second-instance", (_event, argv, _cwd, other) => {
    if (argv.includes("--tray") || handingOff || preparing) return;
    if (other && typeof other === "object" && "build" in other && other.build !== build) {
      // Leave the server running for the incoming build to authenticate, stop and report.
      handingOff = true;
      if (backupOperation) void backupOperation.then(() => app.quit(), () => app.quit());
      else app.quit();
    } else if (app.isReady()) openWindow();
  });

  let backupOperation: Promise<boolean> | undefined;
  handle(IPC.openExternal, (_window, url: unknown) => openExternal(url));
  // The Action Center can answer a specific pending question without selecting the member's chat.
  handle(IPC.answerBrowser, (_window, sessionId: string, answer: unknown) => browser.answer(sessionId, answer));
  handle(IPC.browser, (_window, sessionId: string, command: unknown) => {
    if (!sessionId || sessionId !== selected) throw Error("Select this chat to use its browser.");
    return browser.command(sessionId, command);
  });
  handle(IPC.endpoint, async () => {
    await backupOperation;
    return host.getEndpoint();
  });

  handle(IPC.listBackups, () => backupJob(dataDir(), { action: "list" }));
  const backupAction = async (window: BrowserWindow, name: string, remove: boolean) => {
    const dir = dataDir();
    const choice = remove ? deletableBackup(dir, name) : await backupJob(dir, { action: "validate", name });
    const action = remove ? "Delete backup" : "Restore backup";
    const effect = remove ? "This permanently deletes the backup, including its saved attachments. Your current data stays in place."
      : "Running turns will stop. Terret saves the current state before replacing the store, team databases and attachments.";
    const confirm = await dialog.showMessageBox(window, { type: "warning", message: remove ? "Delete this backup?" : "Restore this backup?",
      detail: `Terret ${choice.version} · Schema ${choice.schema} · ${new Date(choice.time).toLocaleString()}\n\n${effect}`,
      buttons: ["Cancel", action], defaultId: 0, cancelId: 0, noLink: true });
    if (confirm.response !== 1) return false;
    if (remove) {
      await backupJob(dir, { action: "delete", name });
      return true;
    }
    await backupJob(dir, { action: "validate", name });
    // Each renderer re-enters the loading screen. IPC.endpoint waits for the restored store.
    for (const window of BrowserWindow.getAllWindows()) window.reload();
    await host.restore(() => backupJob(dir, { action: "restore", name }));
    return true;
  };
  const performBackupAction = (remove: boolean) => (window: BrowserWindow, name: string) => {
    if (preparing) throw new Error("Terret is preparing to update.");
    if (backupOperation) throw new Error("Wait for the current backup operation to finish.");
    return backupOperation = backupAction(window, name, remove).finally(() => { backupOperation = undefined; });
  };
  handle(IPC.restoreBackup, performBackupAction(false));
  handle(IPC.deleteBackup, performBackupAction(true));
  handle(IPC.diagnosticPaths, () => ({ dataDir: dataDir(), homeDir: homedir() }));
  const openDataFolder = async (name: "logs" | "backups") => {
    const folder = join(dataDir(), name);
    mkdirSync(folder, { recursive: true });
    const error = await shell.openPath(folder);
    if (error) throw new Error(error);
  };
  handle(IPC.openBackupsFolder, () => openDataFolder("backups"));
  handle(IPC.openLogsFolder, () => openDataFolder("logs"));
  on(IPC.selectedSession, (window, id: string | null) => {
    if (id !== null && typeof id !== "string") return;
    if (id !== selected) browser.hide();
    selected = id;
    if (pendingSession) {
      window.webContents.send(IPC.openSession, pendingSession);
      pendingSession = undefined;
    }
  });
  handle(IPC.system, () => system());
  on(IPC.themeSource, (_window, source: ThemeSource) => {
    if (source === "system" || source === "dark" || source === "light") nativeTheme.themeSource = source;
  });
  on(IPC.windowColors, (window, colors: WindowColors) => {
    // The CSS build shortens colors such as #ffffff to #fff.
    const isHex = (value: unknown) => typeof value === "string" && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value);
    if (isHex(colors?.background) && isHex(colors?.symbolColor)) {
      window.setBackgroundColor(colors.background);
      window.setTitleBarOverlay({ color: TITLEBAR.color, symbolColor: colors.symbolColor, height: TITLEBAR.height });
    }
  });

  handle(IPC.pickMcpFile, async window => {
    const result = await dialog.showOpenDialog(window, { properties: ["openFile"], filters: [{ name: "MCP settings", extensions: ["json"] }] });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  handle(IPC.pickFolder, async window => {
    const r = await dialog.showOpenDialog(window, { properties: ["openDirectory"] });
    return r.canceled ? null : (r.filePaths[0] ?? null);
  });
  handle(IPC.confirmAddFolder, async (window, path: unknown) => {
    if (typeof path !== "string" || !isAbsolute(path)) throw new Error("Choose a folder to add.");
    const result = await dialog.showMessageBox(window, {
      title: "Add folder",
      message: "Terret will load this folder's CLI settings, including hooks that can run commands.",
      detail: path,
      buttons: ["Trust and add", "Cancel"],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    return result.response === 0;
  });
  handle(IPC.readAttachment, (_e, path: string, preview: boolean) => readAttachment(dataDir(), path, preview));
  handle(IPC.openAttachment, async (_e, path: string) => {
    const error = await shell.openPath(await attachmentToOpen(dataDir(), path));
    if (error) throw new Error(error);
  });
  handle(IPC.saveAttachment, (_e, bytes: Uint8Array, name: string, mime: string) => saveAttachment(dataDir(), bytes, name, mime));
  handle(IPC.saveText, (window, text: string, format: TextExport) => {
    if (format !== "plan" && format !== "markdown" && format !== "text" && format !== "html") throw new Error("Choose an export format.");
    const plan = format === "plan";
    const extension = format === "html" ? "html" : format === "text" ? "txt" : "md";
    return saveText(text, extension, () => dialog.showSaveDialog(window, {
      title: plan ? "Save plan" : "Export conversation",
      defaultPath: plan ? "plan.md" : "conversation." + extension,
      filters: [{ name: format === "html" ? "HTML" : format === "text" ? "Plain text" : "Markdown", extensions: [extension] }],
    }), !plan);
  });
  handle(IPC.openWorkFolder, async (_e, path: string) => {
    if (typeof path !== "string" || !isAbsolute(path)) throw new Error("Choose a Terret work folder.");
    const [root, folder] = await Promise.all([realpath(join(dataDir(), "worktrees")), realpath(path)]);
    const rel = relative(root, folder);
    if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) || !(await stat(folder)).isDirectory()) {
      throw new Error("Choose a Terret work folder.");
    }
    const error = await shell.openPath(folder);
    if (error) throw new Error(error);
  });
  handle(IPC.revealHandoffBackup, async (_e, sessionId: string, backupId: string) => {
    // Resolve through the trusted server connection before opening Explorer.
    const path = await host.handoffBackupPath(sessionId, backupId);
    const root = dirname(path);
    if (!(await lstat(root)).isDirectory() || !(await lstat(path)).isDirectory()) throw new Error("Choose a handoff backup.");
    const [parent, folder] = await Promise.all([realpath(root), realpath(path)]);
    if (relative(parent, folder) !== backupId) throw new Error("Choose a handoff backup.");
    const error = await shell.openPath(folder);
    if (error) throw new Error(error);
  });
  handle(IPC.openSettingsFile, async (_e, file: string, context: NativeContext, kind?: "agents" | "hooks" | "mcp") => {
    if (kind !== undefined && kind !== "agents" && kind !== "hooks" && kind !== "mcp") throw new Error("Choose a CLI settings file.");
    // Re-read the adapter list in the trusted process before handing a file to the editor.
    if (typeof file !== "string" || !isAbsolute(file) || !(await host.settingsFiles(NativeContext.parse(context), kind)).includes(file))
      throw new Error("Choose a CLI settings file.");
    const info = await lstat(file, { throwIfNoEntry: false });
    if (!info) throw new Error("This settings file does not exist yet.");
    if (!info.isFile() || info.nlink !== 1 || relativePath(file, await realpath(file)) !== "") throw new Error("Choose a regular settings file.");
    // TOML may have no file association. Always open settings as text.
    await new Promise<void>((resolve, reject) => {
      const editor = spawn(join(process.env.SystemRoot!, "System32", "notepad.exe"), [file], { stdio: "ignore" });
      editor.once("error", reject);
      editor.once("spawn", () => { editor.unref(); resolve(); });
    });
  });
  on(IPC.testNotification, () => {
    void notify({ title: "Terret", body: "Notification sound test", silent: false }, openWindow);
  });

  const pushSystem = () => win?.webContents.send(IPC.systemChanged, system());
  nativeTheme.on("updated", pushSystem);

  void app.whenReady().then(() => {
    let feed: ReturnType<typeof updateFeed> = {};
    try { feed = updateFeed(app.isPackaged, profile); } catch (error) { log(error); }
    const updates = createUpdates(feed.source, {
      current: feed.source?.currentVersion.version ?? APP_VERSION, profile, canInstall: app.isPackaged, releases: feed.releases, log,
      publish(state) {
        const locked = state.phase === "preparingInstall" || state.phase === "installing";
        if (locked !== preparing) win?.setEnabled(!locked);
        preparing = locked;
        host.setAppUpdate(state);
        win?.webContents.send(IPC.updates.changed, state);
      },
      prepare: host.prepareForUpdate,
      allowQuit: host.allowUpdateQuit,
      recover() {
        host.cancelUpdate();
        // The server may have already notified the renderer that it is stopping.
        win?.reload();
      },
    });
    appUpdates = updates;
    host.setAppUpdate(updates.state());
    handle(IPC.updates.getState, updates.state);
    handle(IPC.updates.check, () => updates.check());
    handle(IPC.updates.download, () => updates.download());
    handle(IPC.updates.cancelDownload, () => updates.cancelDownload());
    handle(IPC.updates.install, (_window, stopWork: boolean) => {
      if (backupOperation) throw new Error("Wait for the backup operation to finish.");
      return updates.install(stopWork);
    });
    if (feed.source) {
      powerMonitor.on("resume", updates.resume);
      app.once("will-quit", updates.dispose);
    }
    if (!trayOnly) openWindow();
    // A click from Notification Center can outlive the original JS Notification.
    if (app.isPackaged && process.platform === "win32")
      Notification.handleActivation(() => openWindow());
    if (stoppedStandalone) stoppedNotice(stoppedStandalone.version, stoppedStandalone.mode);
    void host.getEndpoint().catch(log);
  });
  app.on("window-all-closed", host.lastWindowClosed);
  app.on("before-quit", event => {
    if (preparing && !host.installing) { event.preventDefault(); return; }
    if (!handingOff) host.beforeQuit(event);
    quitting = !event.defaultPrevented;
  });
}

void takeProfile().then(owned => owned ? startDesktop() : app.quit()).catch(err => {
  log(err);
  if (!trayOnly) dialog.showErrorBox("Terret can't start", errorText(err));
  app.exit(1);
});
