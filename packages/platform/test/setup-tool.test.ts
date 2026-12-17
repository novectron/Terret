import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { setupTool } from "../src/executables.ts";

it.runIf(process.platform === "win32")("runs npm.cmd through PowerShell and requires a native Git", async () => {
  const dir = mkdtempSync(join(tmpdir(), "O’Neil-"));
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
  vi.stubEnv("PATH", [dir, join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0")].join(";"));
  const npm = join(dir, "npm.cmd");
  writeFileSync(join(dir, "git.cmd"), "@echo git version 2.42.0");
  writeFileSync(npm, "@exit /b 1");
  expect(await setupTool("git")).toBeUndefined();
  expect(await setupTool("npm")).toBeUndefined();
  writeFileSync(npm, '@if "%~1"=="--version" echo 11.2.3');
  expect(await setupTool("npm")).toBe(npm);
});
