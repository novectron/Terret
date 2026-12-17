import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { app, type WebContents } from "electron";

const here = dirname(fileURLToPath(import.meta.url));
/** Repo root in development: apps/client/out/main → ../../../.. */
const repoRoot = resolve(here, "../../../..");

/** Setup replaces app\ on upgrade. Its sibling data\ survives the replacement. */
export function dataDir(): string {
  if (process.env.TERRET_DATA_DIR) return resolve(process.env.TERRET_DATA_DIR);
  if (!app.isPackaged) return join(repoRoot, "data");
  return resolve(dirname(app.getPath("exe")), "..", "data");
}

export function serverScript(): string {
  return app.isPackaged
    ? join(process.resourcesPath, "server", "server.mjs")
    : join(repoRoot, "apps", "server", "dist", "server.mjs");
}

export const preloadScript = () => join(here, "../preload/index.cjs");
export function rendererDocument(page: "index.html" | "audio.html") {
  if (!app.isPackaged) {
    const dev = URL.parse(process.env.ELECTRON_RENDERER_URL ?? "");
    if (dev?.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(dev.hostname) &&
        !dev.username && !dev.password) {
      dev.hash = "";
      return page === "index.html" ? dev.href : new URL(page, dev).href;
    }
  }
  return pathToFileURL(join(here, "../renderer", page)).href;
}

export function isRendererDocument(url: string, expected: string) {
  return url.split("#", 1)[0] === expected;
}

export function loadRendererDocument(contents: WebContents, url: string) {
  contents.on("will-navigate", event => {
    if (!isRendererDocument(event.url, url)) event.preventDefault();
  });
  contents.on("will-redirect", event => {
    if (!isRendererDocument(event.url, url)) event.preventDefault();
  });
  return contents.loadURL(url);
}

export const iconPath = (name: string) => app.isPackaged
  ? join(process.resourcesPath, "icon", name)
  : join(repoRoot, "apps", "client", "build", "icon", name);
