import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

const desktop = vi.hoisted(() => ({ dir: "" }));
vi.mock("../src/main/paths.ts", () => ({ dataDir: () => desktop.dir }));
vi.mock("electron", () => ({ app: Object.assign(new EventEmitter(), { setAppLogsPath: vi.fn() }) }));

it("records tray messages, renderer warnings and Chromium exits in their portable log files", async () => {
  desktop.dir = mkdtempSync(join(tmpdir(), "terret-desktop-log-"));
  onTestFinished(() => rmSync(desktop.dir, { recursive: true, force: true }));
  const { app } = await import("electron");
  const { log, logChromiumEvents, logRenderer } = await import("../src/main/desktop-log.ts");
  onTestFinished(() => {
    process.off("uncaughtExceptionMonitor", log);
    process.off("unhandledRejection", log);
  });
  log("Tray stopped");
  logChromiumEvents();
  const contents = new EventEmitter();
  app.emit("web-contents-created", {}, contents);
  contents.emit("console-message", { level: "error", message: "private page warning" });
  logRenderer(contents as Electron.WebContents);
  contents.emit("console-message", { level: "info", message: "not a warning" });
  contents.emit("console-message", { level: "warning", message: "renderer warning" });
  app.emit("render-process-gone", {}, contents, { reason: "crashed", exitCode: 4 });
  app.emit("child-process-gone", {}, { type: "GPU", reason: "killed", exitCode: 6 });
  const folder = join(desktop.dir, "logs");
  expect(process.listeners("uncaughtException")).not.toContain(log);
  expect(process.listeners("uncaughtExceptionMonitor")).toContain(log);
  process.emit("uncaughtExceptionMonitor", new Error("unexpected failure"), "uncaughtException");
  expect(readFileSync(join(folder, "terret-desktop.log"), "utf8")).toMatch(/Tray stopped[\s\S]*unexpected failure/);
  const chromium = readFileSync(join(folder, "terret-chromium.log"), "utf8");
  expect(chromium).toContain("renderer warning");
  expect(chromium).toContain("Renderer: crashed (4)");
  expect(chromium).toContain("GPU: killed (6)");
  expect(chromium).not.toContain("not a warning");
  expect(chromium).not.toContain("private page warning");
});
