import { errorText } from "../shared/error-text.ts";
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type { UpdateState } from "../shared/updates.ts";
import { IPC, type TerretBridge, type SystemAppearance } from "../shared/bridge.ts";

// Only a focused history field owns Ctrl+R. Other views retain Electron's menu shortcut.
let historyKeys = false;
function historyFocus(target: EventTarget | null) {
  const next = target instanceof Element && target.hasAttribute("data-prompt-history-keys");
  if (next === historyKeys) return;
  historyKeys = next;
  ipcRenderer.send(IPC.promptHistoryFocus, next);
}
window.addEventListener("focusin", e => historyFocus(e.target));
window.addEventListener("focusout", e => historyFocus(e.relatedTarget));

const bridge: TerretBridge = {
  browser: (sessionId, command) => ipcRenderer.invoke(IPC.browser, sessionId, command),
  answerBrowser: (sessionId, answer) => ipcRenderer.invoke(IPC.answerBrowser, sessionId, answer),
  onBrowser(listener) {
    const handler = (_event: IpcRendererEvent, state: Parameters<typeof listener>[0]) => listener(state);
    ipcRenderer.on(IPC.browserState, handler);
    return () => ipcRenderer.removeListener(IPC.browserState, handler);
  },
  updates: {
    getState: () => ipcRenderer.invoke(IPC.updates.getState),
    check: () => ipcRenderer.invoke(IPC.updates.check),
    download: () => ipcRenderer.invoke(IPC.updates.download),
    cancelDownload: () => ipcRenderer.invoke(IPC.updates.cancelDownload),
    install: stopWork => ipcRenderer.invoke(IPC.updates.install, stopWork),
    onStateChanged(listener) {
      const handler = (_event: IpcRendererEvent, state: UpdateState) => listener(state);
      ipcRenderer.on(IPC.updates.changed, handler);
      return () => { ipcRenderer.removeListener(IPC.updates.changed, handler); };
    },
  },
  getEndpoint: () => ipcRenderer.invoke(IPC.endpoint),
  listBackups: () => ipcRenderer.invoke(IPC.listBackups),
  restoreBackup: name => ipcRenderer.invoke(IPC.restoreBackup, name),
  deleteBackup: name => ipcRenderer.invoke(IPC.deleteBackup, name),
  openBackupsFolder: () => ipcRenderer.invoke(IPC.openBackupsFolder),
  getDiagnosticPaths: () => ipcRenderer.invoke(IPC.diagnosticPaths),
  openLogsFolder: () => ipcRenderer.invoke(IPC.openLogsFolder),
  getSystem: () => ipcRenderer.invoke(IPC.system),
  onSystemChange: (listener) => {
    const handler = (_e: IpcRendererEvent, s: SystemAppearance) => listener(s);
    ipcRenderer.on(IPC.systemChanged, handler);
    return () => ipcRenderer.off(IPC.systemChanged, handler);
  },
  setThemeSource: (source) => ipcRenderer.send(IPC.themeSource, source),
  setWindowColors: (colors) => ipcRenderer.send(IPC.windowColors, colors),
  pickMcpFile: () => ipcRenderer.invoke(IPC.pickMcpFile),
  pickFolder: () => ipcRenderer.invoke(IPC.pickFolder),
  confirmAddFolder: path => ipcRenderer.invoke(IPC.confirmAddFolder, path),
  openWorkFolder: path => ipcRenderer.invoke(IPC.openWorkFolder, path),
  revealHandoffBackup: (sessionId, backupId) => ipcRenderer.invoke(IPC.revealHandoffBackup, sessionId, backupId),
  openSettingsFile: (path, context, kind) => ipcRenderer.invoke(IPC.openSettingsFile, path, context, kind),
  saveAttachment: (bytes, name, mime) => ipcRenderer.invoke(IPC.saveAttachment, bytes, name, mime),
  onCloseWindow: flush => {
    const handler = () => {
      void flush().then(() => ipcRenderer.send(IPC.draftsFlushed), err => ipcRenderer.send(IPC.draftsFlushed, errorText(err)));
    };
    ipcRenderer.on(IPC.closeWindow, handler);
    return () => { ipcRenderer.off(IPC.closeWindow, handler); };
  },
  readAttachment: (path, preview) => ipcRenderer.invoke(IPC.readAttachment, path, preview),
  openAttachment: path => ipcRenderer.invoke(IPC.openAttachment, path),
  savePlan: markdown => ipcRenderer.invoke(IPC.saveText, markdown, "plan"),
  saveConversation: (text, format) => ipcRenderer.invoke(IPC.saveText, text, format),
  openExternal: url => ipcRenderer.invoke(IPC.openExternal, url),
  testNotificationSound: () => ipcRenderer.send(IPC.testNotification),
  selectedSession: id => ipcRenderer.send(IPC.selectedSession, id),
  onOpenSession: (listener) => {
    const handler = (_e: IpcRendererEvent, id: string) => listener(id);
    ipcRenderer.on(IPC.openSession, handler);
    return () => ipcRenderer.off(IPC.openSession, handler);
  },
};

contextBridge.exposeInMainWorld("terret", bridge);
