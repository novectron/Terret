import { appendLog } from "@terret/store/log-file";
import { join } from "node:path";
import { app } from "electron";
import { dataDir } from "./paths.ts";

const folder = join(dataDir(), "logs");
export function log(message: unknown) {
  appendLog(join(folder, "terret-desktop.log"), `${new Date().toISOString()} ${message instanceof Error ? message.stack : String(message)}\n`);
}

// Chromium's native file sink has no size limit. Route renderer errors and process exits through ours.
export function logChromiumEvents() {
  const chromium = (message: string) => appendLog(join(folder, "terret-chromium.log"), `${new Date().toISOString()} ${message}\n`);
  app.on("web-contents-created", (_event, contents) => {
    contents.on("console-message", ({ level, message }) => {
      if (level === "warning" || level === "error") chromium(`${level} ${message}`);
    });
  });
  app.on("render-process-gone", (_event, _contents, { reason, exitCode }) => chromium(`Renderer: ${reason} (${exitCode})`));
  app.on("child-process-gone", (_event, { type, reason, exitCode }) => chromium(`${type}: ${reason} (${exitCode})`));
}
try {
  app.setAppLogsPath(folder);
} catch (err) { log(err); }
process.on("uncaughtExceptionMonitor", log);
process.on("unhandledRejection", log);
