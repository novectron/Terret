import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ElectronHttpExecutor } from "electron-updater/out/electronHttpExecutor.js";
import updater, { type AppUpdater } from "electron-updater";
import { expect, it, onTestFinished, vi } from "vitest";
import { createUpdates } from "../src/main/updates/updater.ts";
import { packagedFeed } from "../src/main/updates/feed.ts";

const bytes = "inert test payload";
const sha512 = createHash("sha512").update(bytes).digest("base64");
const info = { version: "1.1.0", files: [{ url: "Terret-1.1.0-setup.exe", sha512 }] };

it("links GitHub feeds to their release notes and recognizes the packaged loopback test feed", () => {
  expect(packagedFeed("provider: github\nowner: example\nrepo: sample")).toEqual({ releases: "https://github.com/example/sample/releases/latest" });
  expect(packagedFeed("provider: generic\nurl: http://127.0.0.1:47831/")).toEqual({});
  expect(packagedFeed("provider: generic\nurl: http://example.org/")).toBeUndefined();
});

function temp() {
  const folder = mkdtempSync(join(tmpdir(), "terret-update-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

function runtime(profile = temp()) {
  return { current: "1.0.0", profile, canInstall: true, publish: vi.fn(), log: vi.fn(),
    prepare: vi.fn().mockResolvedValue({ accepted: true }), allowQuit: vi.fn(), recover: vi.fn() };
}

function fixture() {
  const host = runtime();
  const path = join(host.profile, "update.exe");
  writeFileSync(path, bytes);
  const source = Object.assign(new EventEmitter(), {
    checkForUpdates: vi.fn().mockResolvedValue({ isUpdateAvailable: true, updateInfo: info }),
    downloadUpdate: vi.fn().mockResolvedValue([path]), quitAndInstall: vi.fn(),
  });
  const updates = createUpdates(source as unknown as AppUpdater, host);
  updates.setPolicy("notify");
  onTestFinished(() => { updates.dispose(); vi.useRealTimers(); });
  return { host, path, source, updates, pending: join(host.profile, "pending-update") };
}

it("disables automatic startup, retry and resume checks while keeping manual checks and downloads available", async () => {
  vi.useFakeTimers();
  const { updates, source } = fixture();
  updates.setPolicy("off");
  await vi.advanceTimersByTimeAsync(30_000);
  expect(source.checkForUpdates).not.toHaveBeenCalled();
  updates.setPolicy("notify");
  source.checkForUpdates.mockRejectedValueOnce(new Error("offline"));
  await vi.advanceTimersByTimeAsync(30_000);
  updates.setPolicy("off");
  await vi.advanceTimersByTimeAsync(120_000);
  expect(source.checkForUpdates).toHaveBeenCalledOnce();
  await updates.check();
  await vi.advanceTimersByTimeAsync(6 * 3600_000);
  updates.resume();
  expect(source.checkForUpdates).toHaveBeenCalledTimes(2);
  await updates.download();
  expect(updates.state().phase).toBe("downloaded");
});

it("checks after 30 seconds and six hours with one delayed retry and no implicit download or installation", async () => {
  vi.useFakeTimers();
  const { updates, source } = fixture();
  expect(source).toMatchObject({ autoDownload: false, allowPrerelease: false, allowDowngrade: false,
    autoInstallOnAppQuit: false, disableDifferentialDownload: true, disableWebInstaller: true });
  source.checkForUpdates.mockRejectedValueOnce(new Error("network")).mockRejectedValueOnce(new Error("offline"));
  await vi.advanceTimersByTimeAsync(29_999);
  expect(source.checkForUpdates).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(updates.state().phase).toBe("error");
  await vi.advanceTimersByTimeAsync(120_000);
  expect(source.checkForUpdates).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(6 * 3600_000 - 120_000);
  expect(source.checkForUpdates).toHaveBeenCalledTimes(3);
  expect(updates.state().phase).toBe("available");
  expect(source.downloadUpdate).not.toHaveBeenCalled();
  expect(source.quitAndInstall).not.toHaveBeenCalled();
});

it("coalesces checks and rejects incomplete or prerelease metadata", async () => {
  const { updates, source } = fixture();
  await Promise.all([updates.check(), updates.check()]);
  expect(source.checkForUpdates).toHaveBeenCalledOnce();
  for (const updateInfo of [{ ...info, files: [{ url: "x.exe" }] }, { ...info, version: "1.1.0-beta" }]) {
    source.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo });
    await updates.check();
    expect(updates.state().phase).toBe("error");
    await updates.download();
  }
  expect(source.downloadUpdate).not.toHaveBeenCalled();
});

it("reports progress, allows a retry after interruption and keeps a verified download through a failed check", async () => {
  const { updates, source } = fixture();
  await updates.check();
  source.downloadUpdate.mockImplementationOnce(async () => {
    source.emit("download-progress", { percent: 41.7 });
    expect(updates.state().progress).toBe(42);
    throw new Error("interrupted");
  });
  await updates.download();
  expect(updates.state()).toMatchObject({ phase: "available", error: expect.any(String) });
  await updates.download();
  source.checkForUpdates.mockRejectedValueOnce(new Error("offline"));
  await updates.check();
  expect(updates.state()).toMatchObject({ phase: "downloaded", downloaded: "1.1.0" });
});

// A download that never finishes until its token is canceled, like a stalled connection.
function hang(source: ReturnType<typeof fixture>["source"], onProgress?: () => void) {
  source.downloadUpdate.mockImplementationOnce((token: updater.CancellationToken) =>
    token.createPromise<string[]>((_resolve, reject, onCancel) => {
      onProgress?.();
      onCancel(() => reject(new Error("canceled")));
    }));
}

it("abandons a download that stops receiving data and lets the user try again", async () => {
  vi.useFakeTimers();
  const { updates, source, host } = fixture();
  await updates.check();
  hang(source, () => source.emit("download-progress", { percent: 10 }));
  const download = updates.download();
  await vi.advanceTimersByTimeAsync(59_999);
  expect(updates.state()).toMatchObject({ phase: "downloading", progress: 10 });
  await vi.advanceTimersByTimeAsync(1);
  await download;
  expect(updates.state()).toMatchObject({ phase: "available", error: expect.stringContaining("stopped responding") });
  expect(host.log).toHaveBeenCalled();
  await updates.download();
  expect(updates.state()).toMatchObject({ phase: "downloaded", downloaded: "1.1.0" });
});

it("cancels a download on request without reporting an error", async () => {
  const { updates, source, host } = fixture();
  await updates.check();
  hang(source);
  const download = updates.download();
  expect(updates.state().phase).toBe("downloading");
  updates.cancelDownload();
  await download;
  expect(updates.state()).toMatchObject({ phase: "available", error: undefined, progress: undefined });
  expect(host.log).not.toHaveBeenCalled();
});

it.each(["deleted", "changed"])("invalidates a %s installer before stopping work", async change => {
  const { path, updates, host } = fixture();
  await updates.check();
  await updates.download();
  if (change === "deleted") unlinkSync(path);
  else writeFileSync(path, "replacement");
  await updates.install(false);
  expect(host.prepare).not.toHaveBeenCalled();
  expect(updates.state().phase).toBe("available");
});

it("requires an explicit stop after refusal and records the target before releasing quit interception", async () => {
  const { updates, source, host, pending } = fixture();
  await updates.check();
  await updates.download();
  await expect(updates.install(true)).rejects.toThrow("Check running work");
  host.prepare.mockResolvedValueOnce({ accepted: false, turns: 2, teams: 1, terminals: 3 });
  await updates.install(false);
  expect(updates.state().work).toEqual({ turns: 2, teams: 1, terminals: 3 });
  expect(source.quitAndInstall).not.toHaveBeenCalled();
  host.allowQuit.mockImplementation(() => expect(readFileSync(pending, "utf8")).toBe("1.1.0"));
  await updates.install(true);
  expect(source.quitAndInstall).toHaveBeenCalledExactlyOnceWith(true, true);
  expect(host.prepare.mock.calls).toEqual([[false], [true]]);
  expect(updates.state().phase).toBe("installing");
  const next = createUpdates(source as unknown as AppUpdater, runtime(host.profile));
  expect(next.state().error).toContain("didn't finish");
  expect(existsSync(pending)).toBe(false);
  next.dispose();
});

it("restores attachment on server failure and installer launch errors", async () => {
  const { updates, host, source, pending } = fixture();
  await updates.check();
  await updates.download();
  host.prepare.mockRejectedValueOnce(new Error("server busy"));
  await updates.install(false);
  expect(host.recover).toHaveBeenCalledOnce();
  expect(source.quitAndInstall).not.toHaveBeenCalled();
  await updates.install(false);
  source.emit("error", new Error("launch failed"));
  expect(host.recover).toHaveBeenCalledTimes(2);
  expect(existsSync(pending)).toBe(false);
  expect(updates.state().phase).toBe("downloaded");
});

it("uses the NSIS generic provider on loopback, rejecting a broken feed and bad checksum before a full download", async () => {
  const host = runtime();
  let feed = false, corrupt = true, metadata = info;
  const server = createServer((req, res) => {
    if (!feed) { res.writeHead(404).end(); return; }
    if (req.url?.startsWith("/latest.yml")) res.end(JSON.stringify(metadata));
    else res.end(corrupt ? "wrong bytes" : bytes);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No loopback port");
  const config = join(host.profile, "app-update.yml");
  writeFileSync(config, JSON.stringify({ provider: "generic", url: "http://127.0.0.1:" + address.port + "/", updaterCacheDirName: "test" }));
  const source = new updater.NsisUpdater(undefined, {
    version: host.current, name: "Terret", isPackaged: true, appUpdateConfigPath: config,
    userDataPath: host.profile, baseCachePath: host.profile, whenReady: async () => {},
    onQuit: vi.fn(), quit: vi.fn(), relaunch: vi.fn(),
  });
  // Only swap Electron's HTTP transport. The actual provider, cache and digest
  // pipeline run against a real loopback server.
  const httpExecutor = Object.assign(new ElectronHttpExecutor(), { createRequest: request });
  Object.assign(source, { httpExecutor });
  const updates = createUpdates(source, host);
  onTestFinished(() => updates.dispose());
  await updates.check();
  expect(updates.state().phase).toBe("error");
  feed = true;
  await updates.check();
  expect(updates.state().phase).toBe("available");
  await updates.download();
  expect(updates.state()).toMatchObject({ phase: "available", error: expect.any(String) });
  corrupt = false;
  await updates.download();
  expect(updates.state().phase).toBe("downloaded");
  metadata = { version: "1.2.0", files: [{ url: "Terret-1.2.0-setup.exe", sha512 }] };
  await updates.check(true);
  expect(updates.state()).toMatchObject({ downloaded: "1.1.0", available: "1.2.0" });
  expect(Reflect.get(source, "installerPath")).toBe(join(host.profile, "test", "pending", info.files[0]!.url));
});
