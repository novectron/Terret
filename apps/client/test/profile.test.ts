import { existsSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { APP_VERSION, PROTOCOL_VERSION } from "@terret/protocol";
import { dataDir, serverScript } from "../src/main/paths.ts";

const app = vi.hoisted(() => ({
  isPackaged: true,
  getPath: vi.fn(),
  setPath: vi.fn(),
  requestSingleInstanceLock: vi.fn(() => false),
  quit: vi.fn(),
}));
vi.mock("electron", () => ({ app }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  app.isPackaged = true;
});

it("creates the data folder's profile and selects both Electron paths before taking the lock", async () => {
  const folder = mkdtempSync(join(tmpdir(), "terret-profile-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  vi.stubEnv("TERRET_DATA_DIR", join(folder, "fresh-data"));
  const profile = join(folder, "fresh-data", "profile");
  app.requestSingleInstanceLock.mockImplementationOnce(() => {
    expect(existsSync(profile)).toBe(true);
    writeFileSync(join(profile, "desktop-build"), APP_VERSION + "/" + PROTOCOL_VERSION);
    return false;
  });
  await import("../src/main/index.ts");
  expect(existsSync(profile)).toBe(true);
  expect(app.setPath.mock.calls).toEqual([["userData", profile], ["sessionData", profile]]);
  expect(app.setPath.mock.invocationCallOrder[1]).toBeLessThan(app.requestSingleInstanceLock.mock.invocationCallOrder[0]!);
});

it("keeps packaged resources under app and the store under the chosen root", () => {
  vi.stubEnv("TERRET_DATA_DIR", undefined);
  const root = join(tmpdir(), "My install");
  app.getPath.mockReturnValue(join(root, "app", "Terret.exe"));
  vi.stubGlobal("process", { ...process, resourcesPath: join(root, "app", "resources") });
  expect(dataDir()).toBe(join(root, "data"));
  expect(serverScript()).toBe(join(root, "app", "resources", "server", "server.mjs"));
});

it("uses repository data in development and honors the override in either mode", () => {
  vi.stubEnv("TERRET_DATA_DIR", undefined);
  app.isPackaged = false;
  expect(dataDir()).toBe(resolve(import.meta.dirname, "../../../data"));
  vi.stubEnv("TERRET_DATA_DIR", "custom-store");
  expect(dataDir()).toBe(resolve("custom-store"));
  app.isPackaged = true;
  expect(dataDir()).toBe(resolve("custom-store"));
});
