import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { win32 } from "node:path";
import { promisify } from "node:util";
import { userBinDirs, windowsPowerShell } from "./executables.ts";

// Read both scopes in Unicode, including REG_EXPAND_SZ values, without loading a profile.
const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
  "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); " +
  "[Environment]::GetEnvironmentVariable('Path','Machine'); [Environment]::GetEnvironmentVariable('Path','User')"];
const options = { windowsHide: true, timeout: 4000, encoding: "utf8" as const };

const entries = (path: string) => path.split(/[;\r\n]+/).map(dir => dir.trim().replace(/^"(.*)"$/, "$1")).filter(Boolean);
const pathKey = (dir: string) => win32.normalize(dir).replace(/\\$/, "").toLowerCase();

export async function windowsSearchPath(values: string, env: NodeJS.ProcessEnv): Promise<string> {
  const dirs = new Map<string, string>();
  const add = (dir: string) => { if (!dirs.has(pathKey(dir))) dirs.set(pathKey(dir), dir); };
  entries(values).forEach(add);
  const inherited = entries(env.PATH ?? env.Path ?? "").filter(dir => !dirs.has(pathKey(dir)));
  const existing = await Promise.all(inherited.map(async dir => (await stat(dir).catch(() => undefined))?.isDirectory()));
  inherited.forEach((dir, i) => { if (existing[i]) add(dir); });
  userBinDirs(env).forEach(add);
  return [...dirs.values()].join(";");
}

let refreshing: Promise<string> | undefined;
let launcherPath: string | undefined;
/** Retain portable tools from the launching shell across later registry replacements. */
export function refreshedPath(): Promise<string> {
  if (process.platform !== "win32") return Promise.resolve(process.env.PATH ?? "");
  return refreshing ??= promisify(execFile)(windowsPowerShell(), args, options).then(({ stdout }) => {
    if (launcherPath === undefined) {
      const registry = new Set(entries(stdout).map(pathKey));
      launcherPath = entries(process.env.PATH ?? "").filter(dir => !registry.has(pathKey(dir))).join(";");
    }
    return windowsSearchPath(stdout, { ...process.env, PATH: launcherPath });
  }, () => process.env.PATH ?? "").finally(() => { refreshing = undefined; });
}

export async function refreshServerPath(): Promise<void> {
  if (process.platform === "win32") process.env.PATH = await refreshedPath();
}

/** A Windows child must receive only one case-insensitive PATH key. */
export function terminalEnvironment(path: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toLowerCase() === "path") delete env[key];
  return { ...env, PATH: path };
}
