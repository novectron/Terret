import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import updater, { type AppUpdater, type UpdateCheckResult } from "electron-updater";
import type { ResultOf, UpdatePolicy } from "@terret/protocol";
import type { UpdateState } from "../../shared/updates.ts";

type Host = {
  current: string;
  profile: string;
  canInstall: boolean;
  releases?: string;
  publish(state: UpdateState): void;
  prepare(stopWork: boolean): Promise<ResultOf<"server.prepareUpdate">>;
  allowQuit(): void;
  recover(): void;
  log(error: unknown): void;
};

const interval = 6 * 60 * 60 * 1000;
// A download that receives no data for this long is abandoned so the user can try again.
const stallLimit = 60_000;
const stable = /^\d+\.\d+\.\d+$/;
type Release = { version: string; sha512: string };
type Download = { token: updater.CancellationToken; stall?: NodeJS.Timeout; stalled: boolean };

function release(result: UpdateCheckResult | null): Release | undefined {
  if (!result) throw new Error("Missing update result");
  if (!result.isUpdateAvailable) return;
  const { version, files } = result.updateInfo;
  if (!stable.test(version)) throw new Error("Expected a stable release");
  const installer = files[0];
  if (files.length !== 1 || installer?.url !== "Terret-" + version + "-setup.exe" || !/^[A-Za-z0-9+/]{86}==$/.test(installer.sha512))
    throw new Error("Expected an installer with a SHA-512 checksum");
  return { version, sha512: installer.sha512 };
}

// A cached installer can disappear or be replaced while the user keeps working.
async function verified(path: string, expected: string) {
  try {
    const hash = createHash("sha512");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    if (hash.digest("base64") === expected) return true;
    // The updater checks only for existence when retrying within one process.
    unlinkSync(path);
    return false;
  } catch { return false; }
}

export function createUpdates(source: AppUpdater | undefined, host: Host) {
  const pending = join(host.profile, "pending-update");
  let state: UpdateState = { current: host.current, canInstall: host.canInstall, phase: source ? "idle" : "disabled",
    releases: host.releases };
  let available: Release | undefined;
  let staged: (Release & { path: string }) | undefined;
  let checking: Promise<void> | undefined;
  let retry: NodeJS.Timeout | undefined;
  let startup: NodeJS.Timeout | undefined;
  let periodic: NodeJS.Timeout | undefined;
  let policy: UpdatePolicy = "off";
  let disposed = false;
  let downloading: Download | undefined;

  function publish(change: Partial<UpdateState>) {
    state = { ...state, ...change, available: available?.version, downloaded: staged?.version };
    host.publish(state);
  }

  function recoverInstall(error: unknown) {
    host.log(error);
    if (existsSync(pending)) {
      try { unlinkSync(pending); } catch (err) { host.log(err); }
    }
    host.recover();
    publish({ phase: "downloaded", error: "Terret couldn't finish preparing the update. Check the server and try again." });
  }

  if (source) {
    source.autoDownload = false;
    source.autoInstallOnAppQuit = false;
    source.allowPrerelease = false;
    source.allowDowngrade = false;
    source.disableDifferentialDownload = true;
    source.disableWebInstaller = true;
    source.logger = null;
    source.on("download-progress", progress => {
      watch();
      if (state.phase === "downloading" && Number.isFinite(progress.percent))
        publish({ progress: Math.min(100, Math.max(0, Math.round(progress.percent))) });
    });
    source.on("error", error => {
      // Check and download errors also reject their own promises. Installation only emits an event.
      if (state.phase === "installing") recoverInstall(error);
    });
    if (host.canInstall && existsSync(pending)) {
      try {
        const target = readFileSync(pending, "utf8");
        unlinkSync(pending);
        if (target !== host.current && stable.test(target))
          publish({ phase: "error", error: "Terret " + target + " didn't finish installing. Check for updates to try again." });
      } catch (error) { host.log(error); }
    }
  }

  // Wait for the server's persisted preference before contacting the feed.
  function setPolicy(next: UpdatePolicy) {
    if (!source || disposed || policy === next) return;
    policy = next;
    clearTimeout(startup);
    clearTimeout(retry);
    clearInterval(periodic);
    if (policy === "off") return;
    startup = setTimeout(() => {
      void check(true);
      periodic = setInterval(() => void check(true), interval);
    }, 30_000);
  }

  function check(automatic = false): Promise<void> {
    if (checking) return checking;
    if (!source || disposed || ["downloading", "preparingInstall", "installing"].includes(state.phase) || automatic && state.work)
      return Promise.resolve();
    clearTimeout(retry);
    publish({ phase: "checking", error: undefined, work: undefined });
    checking = (async () => {
      try {
        available = release(await source.checkForUpdates());
        if (staged && (!available || available.version === staged.version && available.sha512 !== staged.sha512))
          staged = undefined;
        publish({ phase: staged ? "downloaded" : available ? "available" : "upToDate", checkedAt: Date.now() });
      } catch (error) {
        host.log(error);
        available = undefined;
        publish({ phase: staged ? "downloaded" : "error", error: "Couldn't check for updates. Check your connection and try again." });
        if (automatic && !disposed && policy === "notify") retry = setTimeout(() => void check(), 120_000);
      }
    })().finally(() => { checking = undefined; });
    return checking;
  }

  // Restarts the stall timer; called when the download starts and whenever data arrives.
  function watch() {
    if (!downloading) return;
    const current = downloading;
    clearTimeout(current.stall);
    current.stall = setTimeout(() => { current.stalled = true; current.token.cancel(); }, stallLimit);
  }

  async function download() {
    if (!source || !available || disposed || state.phase !== "available") return;
    const current: Download = downloading = { token: new updater.CancellationToken(), stalled: false };
    publish({ phase: "downloading", progress: 0, error: undefined });
    watch();
    try {
      const [path] = await source.downloadUpdate(current.token);
      if (!path) throw new Error("Missing installer");
      staged = { ...available, path };
      publish({ phase: "downloaded", progress: undefined });
    } catch (error) {
      if (current.token.cancelled && !current.stalled) publish({ phase: "available", progress: undefined });
      else {
        host.log(error);
        publish({ phase: "available", progress: undefined, error: current.stalled
          ? "The download stopped responding. Check your connection and try downloading it again."
          : "Terret couldn't download and verify the installer. Try downloading it again." });
      }
    } finally {
      clearTimeout(current.stall);
      current.token.dispose();
      if (downloading === current) downloading = undefined;
    }
  }

  function cancelDownload() {
    downloading?.token.cancel();
  }

  async function install(stopWork: boolean) {
    if (!source || !staged || disposed || !host.canInstall || state.phase !== "downloaded") return;
    if (typeof stopWork !== "boolean" || stopWork && !state.work) throw new Error("Check running work before stopping it.");
    publish({ phase: "preparingInstall", error: undefined, work: undefined });
    if (!await verified(staged.path, staged.sha512)) {
      staged = undefined;
      publish({ phase: available ? "available" : "error", error: "The installer is missing or changed. Download the update again." });
      return;
    }
    try {
      const result = await host.prepare(stopWork);
      if (!result.accepted) {
        const { turns, teams, terminals } = result;
        publish({ phase: "downloaded", work: { turns, teams, terminals } });
        return;
      }
      writeFileSync(pending, staged.version);
      publish({ phase: "installing" });
      host.allowQuit();
      source.quitAndInstall(true, true);
    } catch (error) { recoverInstall(error); }
  }

  return {
    state: () => state, setPolicy, check, download, cancelDownload, install,
    resume() {
      if (policy === "notify" && state.checkedAt !== undefined && Date.now() - state.checkedAt >= interval) void check(true);
    },
    dispose() {
      disposed = true;
      clearTimeout(retry);
      clearTimeout(startup);
      clearInterval(periodic);
      cancelDownload();
    },
  };
}
