import { execFile, spawn } from "node:child_process";
import { existsSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { delimiter, dirname, isAbsolute, join, relative } from "node:path";

function inGitTree(path: string): boolean {
  for (let dir = path;; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git")) ||
        (existsSync(join(dir, "HEAD")) && existsSync(join(dir, "objects")) && existsSync(join(dir, "refs")))) return true;
    if (dir === dirname(dir)) return false;
  }
}

function trustedDirectory(dir: string): boolean {
  if (!isAbsolute(dir) || (process.platform === "win32" && !/^(?:[A-Z]:|[\\/]{2})/i.test(dir))) return false;
  try {
    const actual = realpathSync.native(dir);
    return !!relative(realpathSync.native(process.cwd()), actual) && !inGitTree(actual);
  } catch { return false; }
}

export function trustedFile(file: string): boolean {
  if (!trustedDirectory(dirname(file)) || !isFile(file)) return false;
  try { return trustedDirectory(dirname(realpathSync.native(file))); }
  catch { return false; }
}

/**
 * Finds `name` in absolute PATH directories outside checkouts. On Windows, also
 * reports npm-style shims (.cmd/.ps1) so adapters can look past them: Node can't
 * spawn a .cmd without a shell, and adapters must never use `shell: true`.
 */
export function findOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs = (env.PATH ?? env.Path ?? "").split(delimiter).map(dir => dir.trim().replace(/^"(.*)"$/, "$1")).filter(trustedDirectory);
  const exts =
    process.platform === "win32"
      ? [".exe", ".cmd", ".bat", ".ps1", ""]
      : [""];
  const found: string[] = [];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      if (trustedFile(candidate) && !found.includes(candidate)) found.push(candidate);
    }
  }
  return found;
}

/** A saved override is the only candidate, even when its npm install is incomplete. */
export function executableCandidates(name: string, override: string | null | undefined, env: NodeJS.ProcessEnv): string[] {
  if (override) return trustedFile(override) ? [override] : [];
  const candidates = findOnPath(name, env);
  for (const dir of userBinDirs(env)) {
    for (const file of [name + ".exe", name + ".cmd", name]) {
      const path = join(dir, file);
      if (trustedFile(path) && !candidates.includes(path)) candidates.push(path);
    }
  }
  return candidates;
}

export function isWindowsShim(path: string): boolean {
  return /\.(cmd|bat|ps1)$/i.test(path);
}

export function isFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Usual install locations that a Windows installer may leave off PATH. */
export function userBinDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = env.USERPROFILE ?? env.HOME;
  const dirs: string[] = [];
  if (home) dirs.push(join(home, ".local", "bin"));
  if (env.APPDATA) dirs.push(join(env.APPDATA, "npm"));
  if (env.LOCALAPPDATA) dirs.push(join(env.LOCALAPPDATA, "Programs"), join(env.LOCALAPPDATA, "Microsoft", "WinGet", "Links"),
    join(env.LOCALAPPDATA, "Microsoft", "WindowsApps"));
  const programs = env.ProgramFiles ?? env.PROGRAMFILES;
  if (programs) dirs.push(join(programs, "nodejs"), join(programs, "Git", "cmd"));
  return dirs;
}

/** PowerShell treats all five characters as single-quote delimiters. */
export function toPowerShell(argv: string[]): string {
  return "& " + argv.map(arg => "'" + arg.replace(/['\u2018-\u201b]/g, "$&$&") + "'").join(" ");
}

const nativePaths = new Map<string, string>();
export function nativeExecutable(name: string): string | undefined {
  const saved = nativePaths.get(name);
  if (saved) return saved;
  const path = findOnPath(name)
    .find(path => process.platform !== "win32" || /\.exe$/i.test(path));
  if (path) nativePaths.set(name, path);
  return path;
}

export function windowsPowerShell() {
  return join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

export function setupExecutable(name: string) {
  const file = name === "git" ? nativeExecutable(name) : executableCandidates(name, null, process.env)
    .find(path => process.platform !== "win32" || /\.exe$/i.test(path) || name === "npm" && /\.cmd$/i.test(path));
  if (file || name !== "winget" || process.platform !== "win32" || !process.env.LOCALAPPDATA) return file;
  // App execution aliases can reject stat() while exposing the installed package via readlink().
  const dir = join(process.env.LOCALAPPDATA, "Microsoft", "WindowsApps");
  if (!trustedDirectory(dir)) return;
  try {
    const target = readlinkSync(join(dir, "winget.exe"));
    if (/[\\/]Microsoft\.DesktopAppInstaller_[^\\/]+__8wekyb3d8bbwe[\\/]winget\.exe$/i.test(target) && trustedFile(target)) return target;
  } catch { /* App Installer is unavailable. */ }
}

/** Run a resolved setup tool outside the project, including npm's Windows shim. */
export async function readToolOutput(file: string, args: string[], options: { timeout: number; signal?: AbortSignal }) {
  if (process.platform === "win32" && /\.cmd$/i.test(file)) {
    args = ["-NoProfile", "-NonInteractive", "-Command", toPowerShell([file, ...args]) + "; exit $LASTEXITCODE"];
    file = nativeExecutable("pwsh") ?? windowsPowerShell();
  }
  const { stdout } = await promisify(execFile)(file, args, { ...options, cwd: homedir(), windowsHide: true, maxBuffer: 16384 });
  return stdout;
}

export async function setupTool(name: string): Promise<string | undefined> {
  const path = setupExecutable(name);
  if (!path) return;
  const args = name === "powershell" ? ["-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.ToString()"] : ["--version"];
  try {
    const stdout = await readToolOutput(path, args, { timeout: 4000 });
    if (/^(?:git version |v)?\d+\.\d+/im.test(stdout.trim())) return path;
  } catch { /* A broken launcher is unavailable to its consumer. */ }
}

/** Kills a process and all its descendants (agent CLIs spawn shells and tools). */
export function killProcessTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => {});
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }
}
