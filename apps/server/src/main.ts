import { importNativeAttachment } from "@terret/store";
import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { STARTUP_STATUS_FILE } from "@terret/protocol";
import { MigrationError, UnknownMigrationError } from "./upgrade.ts";
import { parseArgs } from "node:util";
import { ClaudeHarness } from "@terret/harness-claude";
import { CodexHarness } from "@terret/harness-codex";
import { AntigravityHarness, createAcpHarness } from "@terret/harness-acp";
import { OpenCodeHarness } from "@terret/harness-opencode";
import { createLogger } from "./log.ts";
import { AlreadyRunningError, TerretServer, SERVER_VERSION } from "./server.ts";

/**
 * Entry point: `terret-server [--data-dir DIR] [--port N]`.
 * Exit codes: 0 clean stop, 1 failure, 3 data folder busy, 4 unknown migration, 5 migration failed.
 */
const { values } = parseArgs({
  options: {
    "data-dir": { type: "string" },
    port: { type: "string" },
    version: { type: "boolean" },
  },
});

if (values.version) {
  process.stdout.write(`terret-server ${SERVER_VERSION}\n`);
  process.exit(0);
}

const dataDir = resolve(values["data-dir"] ?? process.env.TERRET_DATA_DIR ?? "data");
const port = Number(values.port ?? process.env.TERRET_PORT ?? 0);
const log = createLogger(resolve(dataDir, "logs", "terret-server.log"));

const harnessCtx = {
  importAttachment: (bytes: Uint8Array, { extension }: { extension: string }) => importNativeAttachment(dataDir, bytes, extension),
  log: (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => log[level](msg, extra),
};

const server = new TerretServer({
  dataDir,
  port,
  logger: log,
  harnesses: [
    () => new ClaudeHarness(harnessCtx),
    () => new CodexHarness(harnessCtx),
    () => new AntigravityHarness(),
    () => new OpenCodeHarness(),
  ],
  createAcp: createAcpHarness,
  watchConfig: true,
  scheduleUpdates: true,
  onStopped: () => process.exit(0),
});

try {
  await server.start();
  // Electron-launched servers already have a tray owner. A standalone Windows server needs one.
  if (process.platform === "win32" && process.env.ELECTRON_RUN_AS_NODE !== "1") {
    const dist = process.env.ELECTRON_OVERRIDE_DIST_PATH ??
      join(dirname(createRequire(import.meta.url).resolve("electron/package.json")), "dist");
    const electron = join(dist, "electron.exe");
    const clientDir = fileURLToPath(new URL("../../client/", import.meta.url));
    const tray = spawn(electron, [clientDir, "--tray"], { env: { ...process.env, TERRET_DATA_DIR: dataDir },
      stdio: "ignore", windowsHide: true });
    tray.on("error", err => log.error("could not start tray", { err: String(err) }));
  }
} catch (err) {
  const code = err instanceof AlreadyRunningError ? 3 : err instanceof UnknownMigrationError ? 4 : err instanceof MigrationError ? 5 : 1;
  log.error("failed to start", { err: String(err), code });
  const file = resolve(dataDir, STARTUP_STATUS_FILE);
  try {
    const tmp = file + "." + process.pid + ".tmp";
    writeFileSync(tmp, JSON.stringify({ pid: process.pid, version: SERVER_VERSION, code, error: err instanceof Error ? err.message : String(err) }));
    renameSync(tmp, file);
  } finally {
    process.exit(code);
  }
}

for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"] as const) {
  process.on(signal, () => void server.stop(signal));
}
process.on("uncaughtException", (err) => log.error("uncaught exception", { err: String(err.stack ?? err) }));
process.on("unhandledRejection", (err) => log.error("unhandled rejection", { err: String(err) }));
