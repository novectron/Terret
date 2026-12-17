// Run on the Windows packaging machine. Both installers use the shipping builder config.
import { spawnSync } from "node:child_process";
import { closeSync, copyFileSync, globSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { releaseVersion } from "../apps/client/build/check-version.mjs";
import { verifyRelease } from "./verify-release.mjs";

const root = resolve(import.meta.dirname, "..");
const updates = process.argv.includes("--updates");
const release = join(root, "release-pair", updates ? "updates" : "");
const client = join(root, "apps/client");
const server = join(root, "apps/server");
const logPath = join(release, "build.log");

function run(args, cwd, log) {
  const result = spawnSync(process.execPath, args, { cwd, windowsHide: true, stdio: ["ignore", log, log] });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Build step exited ${result.status ?? result.signal}: ${args.join(" ")}`);
}

async function packageClient(variant) {
  const { build: bundle } = await import("electron-vite");
  const { build: pack, Platform, Arch } = await import("electron-builder");
  const testBuild = variant === "N1";
  const app = testBuild ? join(release, "test-client") : client;
  const current = releaseVersion();
  const version = testBuild ? current.replace(/\d+$/, patch => String(Number(patch) + 1)) : current;
  mkdirSync(app, { recursive: true });
  if (testBuild) copyFileSync(join(client, "package.json"), join(app, "package.json"));
  await bundle({
    cacheDir: join(release, "vite-cache"),
    build: { outDir: join(app, "out") },
    define: { __TEST_MIGRATIONS__: JSON.stringify(testBuild) },
  });

  // Require a local archiver so an empty builder cache cannot trigger a download.
  if (!process.env.ELECTRON_BUILDER_7ZIP_PATH) {
    const cache = process.env.ELECTRON_BUILDER_CACHE || join(process.env.LOCALAPPDATA, "electron-builder/Cache");
    const [archiver] = globSync("7zip@*/7zip-win-x64-*/bin/7za.exe", { cwd: cache });
    if (!archiver) throw new Error("Set ELECTRON_BUILDER_7ZIP_PATH to an installed 7za.exe");
    process.env.ELECTRON_BUILDER_7ZIP_PATH = join(cache, archiver);
  }
  await pack({
    targets: Platform.WINDOWS.createTarget("nsis", Arch.x64),
    publish: "never",
    config: {
      ...(updates && {
        appId: "dev.terret.test.updates",
        productName: "Terret Update Test",
        compression: "store",
        publish: [{ provider: "generic", url: "http://127.0.0.1:47831/" }],
      }),
      directories: { app, output: join(release, variant) },
      electronDist: join(root, "node_modules/electron/dist"),
      extraMetadata: { version, ...(updates && { name: "terret-update-test", productName: "Terret Update Test" }) },
      afterPack: ({ appOutDir }) => {
        // Builder skips its usual cleanup when the Electron distribution comes from disk.
        rmSync(join(appOutDir, "version"), { force: true });
        rmSync(join(appOutDir, "resources/default_app.asar"), { force: true });
        if (!testBuild) return;
        // Keep the production server dist intact for subsequent normal packaging.
        for (const name of ["server.mjs", "terminal-worker.mjs"])
          copyFileSync(join(server, "out/migration-test", name), join(appOutDir, "resources/server", name));
      },
    },
  });
  statSync(join(release, variant, `Terret-${version}-setup.exe`));
  await verifyRelease(join(release, variant), version, updates);
}

mkdirSync(release, { recursive: true });
if (process.argv[2] === "--package-client") {
  await packageClient(process.argv[3]);
} else {
  const log = openSync(logPath, "w");
  try {
    for (const variant of ["N", "N1"]) {
      writeSync(log, `Building ${variant}\n`);
      run(variant === "N" ? ["build.mjs"] : ["build.mjs", "--test-migrations"], server, log);
      run([import.meta.filename, "--package-client", variant, ...(updates ? ["--updates"] : [])], client, log);
    }
  } catch (error) {
    writeSync(log, String(error.stack ?? error) + "\n");
    process.exitCode = 1;
  } finally {
    closeSync(log);
  }
}
