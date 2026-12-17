import { mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { setupExecutable, setupTool } from "../src/executables.ts";

vi.mock("node:fs", { spy: true });

it.runIf(process.platform === "win32")("recognizes the App Installer alias only for a trusted WinGet target", () => {
  const root = mkdtempSync(join(tmpdir(), "winget-alias-"));
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
  for (const key of ["PATH", "APPDATA", "USERPROFILE", "ProgramFiles", "LOCALAPPDATA"]) vi.stubEnv(key, root);
  mkdirSync(join(root, "Microsoft", "WindowsApps"), { recursive: true });
  const pkg = join(root, "Microsoft.DesktopAppInstaller_1.30.319.0_x64__8wekyb3d8bbwe");
  mkdirSync(pkg);
  const file = join(pkg, "winget.exe");
  writeFileSync(file, "");
  const link = vi.mocked(readlinkSync);
  link.mockReturnValueOnce(file);
  expect(setupExecutable("winget")).toBe(file);
  mkdirSync(join(pkg, ".git"));
  link.mockReturnValueOnce(file);
  expect(setupExecutable("winget")).toBeUndefined();
});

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
