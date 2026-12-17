import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { Menu, Notification, Tray, app, dialog, nativeTheme, shell, WebContentsView } from "electron";
import type { NotificationSound } from "@terret/protocol";
import { iconPath, loadRendererDocument, rendererDocument } from "./paths.ts";
import type { DesktopAlert, TrayStatus } from "./tray-activity.ts";
import { log } from "./desktop-log.ts";

export const appUserModelId = "dev.terret.app";

/** Electron creates a link if its presenter starts without a valid one. Respect a removed shortcut. */
function hasInstalledShortcut() {
  const exe = app.getPath("exe");
  try {
    const path = readFileSync(join(dirname(exe), "start-menu-link"), "utf16le");
    const link = shell.readShortcutLink(path);
    return link.appUserModelId === appUserModelId && !!link.toastActivatorClsid && !!link.cwd &&
      relative(exe, link.target) === "" && relative(dirname(exe), link.cwd) === "";
  } catch { return false; }
}

// Keep the JS wrapper until Windows has delivered its click or dismissal.
const activeNotes = new Set<Notification>();
export async function notify(alert: DesktopAlert, open: (id?: string) => void): Promise<boolean> {
  if (process.platform === "win32" && app.isPackaged && !hasInstalledShortcut()) return false;
  if (!Notification.isSupported()) return false;
  const note = new Notification({ title: alert.title.slice(0, 120), body: alert.body.slice(0, 300), silent: alert.silent });
  const release = () => activeNotes.delete(note);
  note.once("click", () => { release(); open(alert.sessionId); });
  return new Promise(resolve => {
    note.once("show", () => resolve(true));
    note.once("close", () => { release(); resolve(false); });
    note.once("failed", (_event, error) => { log(error); release(); resolve(false); });
    activeNotes.add(note);
    note.show();
  });
}

// Web Audio needs a document, but the custom tone needs no window or taskbar entry.
let audio: Promise<WebContentsView> | undefined;
export async function playTone(sound: NotificationSound) {
  audio ??= (async () => {
    const view = new WebContentsView({ webPreferences: { sandbox: true, nodeIntegration: false } });
    try {
      await loadRendererDocument(view.webContents, rendererDocument("audio.html"));
      return view;
    } catch (err) { view.webContents.close(); throw err; }
  })().catch(err => { audio = undefined; throw err; });
  await (await audio).webContents.executeJavaScript(`window.playSound(${JSON.stringify(sound)})`, true);
}

function taskbarTheme() {
  const key = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize`;
  const { stdout } = spawnSync(join(process.env.SystemRoot!, "System32", "reg.exe"),
    ["query", key, "/v", "SystemUsesLightTheme"], { windowsHide: true, encoding: "utf8" });
  return /REG_DWORD\s+0x1\b/i.test(stdout) ? "on-light" : "on-dark";
}

export class DesktopTray {
  private theme = taskbarTheme();
  private status?: TrayStatus;
  private readonly icon = new Tray(this.image());
  private image() {
    const name = this.status?.icon ?? "Normal";
    return iconPath(join("tray", this.theme, `Tray-${name}.ico`));
  }
  private readonly themeChanged = () => {
    this.theme = taskbarTheme();
    this.icon.setImage(this.image());
  };
  private stopping = false;
  private sendingNotice = false;
  private readonly open: () => void;
  private readonly shutdown: () => Promise<unknown>;
  private readonly log: (err: unknown) => void;

  constructor(open: () => void, shutdown: () => Promise<unknown>, log: (err: unknown) => void) {
    this.icon.on("click", open);
    nativeTheme.on("updated", this.themeChanged);
    this.open = open;
    this.shutdown = shutdown;
    this.log = log;
  }

  async quit() {
    if (this.stopping) return;
    this.stopping = true;
    try {
      if (this.status?.running) {
        const { response } = await dialog.showMessageBox({ type: "question", title: "Quit Terret?",
          message: "Work is still running. Stop the server and quit?", buttons: ["Keep running", "Quit"],
          defaultId: 0, cancelId: 0, noLink: true });
        if (response !== 1) return;
      }
      await this.shutdown();
    } catch (err) { this.log(err); }
    finally { this.stopping = false; }
  }

  update(status: TrayStatus) {
    const previous = this.status;
    this.status = status;
    if (previous?.icon !== status.icon) this.icon.setImage(this.image());
    else if (previous.label === status.label) return;
    this.icon.setToolTip(`Terret · ${status.label}`);
    this.icon.setContextMenu(Menu.buildFromTemplate([
      { label: "Open", click: this.open },
      { label: status.label.replaceAll("&", "&&"), enabled: false },
      { type: "separator" },
      { label: "Quit Terret", click: () => void this.quit() },
    ]));
  }

  async lastWindowClosed() {
    if (!this.status || this.status.policy === "stop" || (this.status.policy === "stop-when-idle" && !this.status.running)) return;
    const marker = join(app.getPath("userData"), "tray-notice-shown");
    if (this.sendingNotice || existsSync(marker)) return;
    this.sendingNotice = true;
    try {
      const shown = await notify({ title: "Terret is still running", silent: true,
        body: "Find Terret in the notification area overflow behind the arrow. Right-click its icon and choose Quit Terret to stop it." }, this.open);
      if (shown) writeFileSync(marker, "");
    } catch (err) { this.log(err); }
    finally { this.sendingNotice = false; }
  }

  destroy() {
    nativeTheme.off("updated", this.themeChanged);
    this.icon.destroy();
  }
}
