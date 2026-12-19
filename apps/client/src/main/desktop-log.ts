import { appendLog } from "@terret/store/log-file";
import { join } from "node:path";
import { app, type WebContents } from "electron";
import { dataDir } from "./paths.ts";

const folder = join(dataDir(), "logs");
export function log(message: unknown) {
  appendLog(join(folder, "terret-desktop.log"), `${new Date().toISOString()} ${message instanceof Error ? message.stack : String(message)}\n`);
}

const chromium = (message: string) => appendLog(join(folder, "terret-chromium.log"), `${new Date().toISOString()} ${message}\n`);

// Only the trusted shell can write console messages to disk. Pages may contain private data.
export function logRenderer(contents: WebContents) {
  contents.on("console-message", ({ level, message }) => {
    if (level === "warning" || level === "error") chromium(`${level} ${message}`);
  });
}

export function logChromiumEvents() {
  app.on("render-process-gone", (_event, _contents, { reason, exitCode }) => chromium(`Renderer: ${reason} (${exitCode})`));
  app.on("child-process-gone", (_event, { type, reason, exitCode }) => chromium(`${type}: ${reason} (${exitCode})`));
}
try {
  app.setAppLogsPath(folder);
} catch (err) { log(err); }
process.on("uncaughtExceptionMonitor", log);
process.on("unhandledRejection", log);
