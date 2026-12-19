/** The API the preload script exposes to the renderer as `window.terret`. */
import type { BrowserAnswer, BrowserControl, BrowserState, InputPart, NativeContext } from "@terret/protocol";

export type Endpoint = { url: string; token: string; pid: number; terretPid: number };

export type SystemAppearance = {
  dark: boolean;
  reducedMotion: boolean;
};

export type ThemeSource = "system" | "light" | "dark";
export type WindowColors = { background: string; symbolColor: string };
export type DiagnosticPaths = { dataDir: string; homeDir: string };

export type BackupChoice = { name: string; version: string; schema: number; time: string; protected: boolean; problem?: string };

export interface TerretBridge {
  browser(sessionId: string, command: BrowserControl): Promise<BrowserState>;
  answerBrowser(sessionId: string, answer: BrowserAnswer): Promise<void>;
  onBrowser(listener: (state: BrowserState) => void): () => void;
  updates: import("./updates.ts").UpdateBridge;
  /** Attaches to (or starts) the local server. Safe to call again after a disconnect. */
  getEndpoint(): Promise<Endpoint>;
  listBackups(): Promise<BackupChoice[]>;
  restoreBackup(name: string): Promise<boolean>;
  deleteBackup(name: string): Promise<boolean>;
  openBackupsFolder(): Promise<void>;
  getDiagnosticPaths(): Promise<DiagnosticPaths>;
  openLogsFolder(): Promise<void>;
  getSystem(): Promise<SystemAppearance>;
  onSystemChange(listener: (s: SystemAppearance) => void): () => void;
  setThemeSource(source: ThemeSource): void;
  /** Colors for the native Windows caption buttons and for the window before a resize is painted. */
  setWindowColors(colors: WindowColors): void;
  /** Native folder picker; resolves null when canceled. */
  pickMcpFile(): Promise<string | null>;
  pickFolder(): Promise<string | null>;
  confirmAddFolder(path: string): Promise<boolean>;
  /** Opens a task or review checkout in Explorer. */
  openWorkFolder(path: string): Promise<void>;
  revealHandoffBackup(sessionId: string, backupId: string): Promise<void>;
  openSettingsFile(path: string, context: NativeContext, kind?: "agents" | "hooks" | "mcp"): Promise<void>;
  /** Snapshot the local file so a queued turn can still use it after a restart. */
  saveAttachment(bytes: Uint8Array, name: string, mime: string): Promise<Extract<InputPart, { type: "image" | "document" }>>;
  onCloseWindow(flush: () => Promise<void>): () => void;
  readAttachment(path: string, preview: boolean): Promise<{ missing: boolean; preview?: string }>;
  openAttachment(path: string): Promise<void>;
  savePlan(markdown: string): Promise<boolean>;
  saveConversation(text: string, format: Exclude<TextExport, "plan">): Promise<boolean>;
  /** Opens an http(s) URL in the default browser. */
  openExternal(url: string): Promise<void>;
  /** Plays the notification sound in a test notification. */
  testNotificationSound(): void;
  selectedSession(id: string | null): void;
  onOpenSession(listener: (sessionId: string) => void): () => void;
}

export type TextExport = "plan" | "markdown" | "text" | "html";

export const IPC = {
  browser: "terret:browser",
  answerBrowser: "terret:answer-browser",
  browserState: "terret:browser-state",
  saveText: "terret:save-text",
  testNotification: "terret:test-notification",
  updates: {
    getState: "terret:updates-state",
    check: "terret:updates-check",
    download: "terret:updates-download",
    cancelDownload: "terret:updates-cancel-download",
    install: "terret:updates-install",
    changed: "terret:updates-changed",
  },
  promptHistoryFocus: "terret:prompt-history-focus",
  endpoint: "terret:endpoint",
  listBackups: "terret:list-backups",
  restoreBackup: "terret:restore-backup",
  deleteBackup: "terret:delete-backup",
  openBackupsFolder: "terret:open-backups-folder",
  diagnosticPaths: "terret:diagnostic-paths",
  openLogsFolder: "terret:open-logs-folder",
  system: "terret:system",
  systemChanged: "terret:system-changed",
  themeSource: "terret:theme-source",
  windowColors: "terret:window-colors",
  pickMcpFile: "terret:pick-mcp-file",
  pickFolder: "terret:pick-folder",
  confirmAddFolder: "terret:confirm-add-folder",
  openWorkFolder: "terret:open-work-folder",
  revealHandoffBackup: "terret:reveal-handoff-backup",
  openSettingsFile: "terret:open-settings-file",
  saveAttachment: "terret:save-attachment",
  readAttachment: "terret:read-attachment",
  openAttachment: "terret:open-attachment",
  openExternal: "terret:open-external",
  closeWindow: "terret:close-window",
  draftsFlushed: "terret:drafts-flushed",
  selectedSession: "terret:selected-session",
  openSession: "terret:open-session",
} as const;

export const TITLEBAR = {
  height: 44,
  color: "#00000000",
  symbols: { light: "#1d1d1f", dark: "#e8e8eb" },
  background: { light: "#ffffff", dark: "#0c0c0e" },
} as const;
