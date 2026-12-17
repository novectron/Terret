import { windowsPowerShell, insideFolder } from "@terret/platform";
import { windowsArgument } from "./terminal-processes.ts";
import { spawn } from "node:child_process";
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { findOnPath, isFile, trustedFile } from "@terret/platform";
import { splitCliArgs, type Settings } from "@terret/protocol";
import { sessionFile } from "./session-file.ts";

type Editor = {
  label: string; exe: string; aliases?: string[]; folder: string; style: "goto" | "position" | "jetbrains"; args?: string[];
  cli?: string;
};
const editors: Editor[] = [
  { label: "VS Code", exe: "Code.exe", folder: "Microsoft VS Code", style: "goto", cli: "code" },
  { label: "Cursor", exe: "Cursor.exe", folder: "Cursor", style: "goto", cli: "cursor", args: ["--classic"] },
  { label: "VS Code Insiders", exe: "Code - Insiders.exe", folder: "Microsoft VS Code Insiders", style: "goto", cli: "code-insiders" },
  { label: "VSCodium", exe: "VSCodium.exe", folder: "VSCodium", style: "goto", cli: "codium" },
  { label: "Trae", exe: "Trae.exe", folder: "Trae", style: "goto" },
  { label: "Kiro", exe: "Kiro.exe", folder: "Kiro", style: "goto", args: ["ide"] },
  { label: "Antigravity", exe: "Antigravity.exe", aliases: ["antigravity-ide.exe", "agy-ide.exe"], folder: "Antigravity", style: "goto" },
  { label: "Devin", exe: "devin-desktop.exe", folder: "Devin", style: "goto" },
  { label: "Zed", exe: "zed.exe", aliases: ["zeditor.exe"], folder: "Zed", style: "position" },
  ...Object.entries({ "IntelliJ IDEA": "idea", Aqua: "aqua", CLion: "clion", DataGrip: "datagrip",
    DataSpell: "dataspell", GoLand: "goland", PhpStorm: "phpstorm", PyCharm: "pycharm", Rider: "rider",
    RubyMine: "rubymine", RustRover: "rustrover", WebStorm: "webstorm", "Android Studio": "studio" })
    .map(([label, command]): Editor => ({ label, folder: label, exe: command + "64.exe", aliases: [command + ".exe"], style: "jetbrains" })),
];

const absolute = (path: string) => process.platform === "win32" ? /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(path) : isAbsolute(path);

function executable(path: string) {
  return absolute(path) && /\.exe$/i.test(path) && isFile(path);
}

function editorForExecutable(exe: string) {
  return editors.find(e => [e.exe, ...e.aliases ?? []].some(name => name.toLowerCase() === basename(exe).toLowerCase()));
}

function outsideFolders(folders: readonly string[]) {
  const canonical = (path: string) => {
    try { return realpathSync(path); }
    catch { return path; }
  };
  const roots = [...folders, ...folders.map(canonical)];
  return (path: string) => {
    if (!absolute(path)) return false;
    const resolved = canonical(path);
    return !roots.some(root => insideFolder(root, path) || insideFolder(root, resolved));
  };
}

function editorPath(env: NodeJS.ProcessEnv, allowed: (path: string) => boolean) {
  return (env.PATH ?? env.Path ?? "").split(delimiter).map(path => path.replace(/^"|"$/g, "")).filter(allowed);
}

export function probeEditors(env = process.env, folders: readonly string[] = []) {
  const allowed = outsideFolders(folders);
  const roots = [env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Programs"), env.ProgramFiles, env["ProgramFiles(x86)"]]
    .filter((root): root is string => !!root && absolute(root));
  const pathDirs = editorPath(env, allowed);
  const installs = roots.flatMap(root => [root, join(root, "JetBrains"), join(root, "Google")]).flatMap(root => {
    try { return readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => join(root, e.name)); }
    catch { return []; }
  });
  return editors.map(editor => {
    const folders = installs.filter(dir => basename(dir).toLowerCase().startsWith(editor.folder.toLowerCase()));
    const candidates = [...folders.flatMap(dir => [dir, join(dir, "bin")]), ...pathDirs,
      ...pathDirs.filter(dir => basename(dir).toLowerCase() === "bin").map(dir => dirname(dir))];
    const names = [editor.exe, ...editor.aliases ?? []];
    const path = candidates.flatMap(dir => names.map(name => join(dir, name))).find(path => allowed(path) && trustedFile(path));
    return { label: editor.label, path: path ?? null };
  });
}

export function editorArgs(editor: string, path: string, line: number) {
  const target = editors.find(e => e.label === editor);
  if (!target) return [path];
  if (target.style === "jetbrains") return ["--line", String(line), path];
  const location = path + ":" + line;
  return target.style === "position" ? [location] : [...(target.args ?? []), "--goto", location];
}

export async function openInEditor(cwd: string, path: string, line: number, settings: Settings["editor"], folders: readonly string[] = [cwd]) {
  const file = await sessionFile(cwd, path);
  const installed = probeEditors(process.env, folders);
  const preferred = settings?.preferred;
  const editor = preferred ? installed.find(e => e.label === preferred) : installed.find(e => e.path);
  const exe = settings?.executable || editor?.path;
  if (!exe || !executable(exe)) throw new Error("Choose an installed editor or an executable in Settings.");
  const label = preferred || editorForExecutable(exe)?.label || "";
  await new Promise<void>((resolve, reject) => {
    const child = spawn(exe, editorArgs(label, file.path, line), { cwd, detached: true, stdio: "ignore", windowsHide: true });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

/** Use the same CLI entry as code.cmd, including the versioned layout of Windows updates. */
function electronEditorCli(exe: string, name: string) {
  const root = dirname(exe);
  try {
    const shim = readFileSync(join(root, "bin", name + ".cmd"), "utf8");
    const version = /%~dp0\.\.\\([a-z\d]+)\\resources\\app\\out\\cli\.js/i.exec(shim)?.[1];
    if (version) {
      const path = join(root, version, "resources", "app", "out", "cli.js");
      if (isFile(path)) return path;
    }
  } catch { /* A custom installation may only have the unversioned CLI. */ }
  const path = join(root, "resources", "app", "out", "cli.js");
  if (isFile(path)) return path;
  throw new Error("The selected editor's command-line launcher is missing. Check Settings → General.");
}

const canWait = (editor: Editor) => !!editor.cli || editor.style === "position" || editor.style === "jetbrains";

function editorCommand(settings: Settings["editor"], env: NodeJS.ProcessEnv, folders: readonly string[]) {
  if (settings?.external === "off") throw new Error("External editing is off in Settings → General.");
  const raw = settings?.external !== "preferred" && (env.VISUAL?.trim() || env.EDITOR?.trim());
  if (raw) {
    let argv: string[];
    try { argv = executable(raw) ? [raw] : splitCliArgs(raw); }
    catch { throw new Error("Close the unmatched quote in VISUAL or EDITOR."); }
    const [name, ...args] = argv;
    const allowed = outsideFolders(folders);
    const known = editors.find(e => e.cli && e.cli === basename(name ?? "").replace(/\.cmd$/i, "").toLowerCase());
    const bare = !!name && basename(name) === name && !/[\\/:]/.test(name);
    const found = name && (absolute(name) ? [name] : bare ? findOnPath(name, { PATH: editorPath(env, allowed).join(delimiter) }) : []);
    const exe = found && found.filter(allowed).flatMap(path => known && /\.cmd$/i.test(path)
      ? [join(dirname(path), "..", known.exe)] : [path]).find(path => /\.exe$/i.test(path) && allowed(path) && trustedFile(path))
      || (known && bare ? probeEditors(env, folders).find(e => e.label === known.label)?.path : undefined);
    if (!exe) throw new Error("VISUAL or EDITOR must name an installed executable. Check Settings → General.");
    const editor = editorForExecutable(exe);
    return { exe, editor, args, wait: !!editor && canWait(editor) };
  }
  const installed = probeEditors(env, folders);
  const preferred = settings?.preferred;
  const selected = preferred ? installed.find(e => e.label === preferred)
    : installed.find(e => e.path && editors.some(editor => editor.label === e.label && canWait(editor)));
  const exe = settings?.executable || selected?.path;
  if (!exe || !executable(exe)) throw new Error("Set VISUAL or EDITOR, or choose an installed editor in Settings → General.");
  const editor = editorForExecutable(exe);
  if (editor && !canWait(editor)) throw new Error("Choose an editor that can wait for the draft to close, or configure VISUAL or EDITOR.");
  return { exe, editor, args: [], wait: true };
}

/** Start-Process gives a console editor usable input while the desktop server runs hidden. */
function launchConsoleEditor(exe: string, args: string[], env: NodeJS.ProcessEnv) {
  const script = "$ErrorActionPreference = 'Stop'; " +
    "$child = Start-Process -FilePath $env:TERRET_EDITOR_EXE -ArgumentList $env:TERRET_EDITOR_ARGS -PassThru; " +
    "$child.WaitForExit(); exit $child.ExitCode";
  return {
    exe: windowsPowerShell(),
    args: ["-NoProfile", "-NonInteractive", "-Command", script],
    env: { ...env, TERRET_EDITOR_EXE: exe, TERRET_EDITOR_ARGS: args.map(windowsArgument).join(" ") },
  };
}

export async function waitForComposerEditor(path: string, settings: Settings["editor"], environment: NodeJS.ProcessEnv, folders: readonly string[]) {
  const { exe, editor, args, wait } = editorCommand(settings, environment, folders);
  const env = { ...environment };
  delete env.ELECTRON_RUN_AS_NODE;
  if (wait && !args.some(arg => arg === "-w" || arg === "--wait")) args.push("--wait");
  for (const arg of editor?.args ?? []) if (!args.includes(arg)) args.unshift(arg);
  let launch = { exe, args: [...args, path], env };
  if (editor?.cli) {
    delete env.VSCODE_DEV;
    env.ELECTRON_RUN_AS_NODE = "1";
    launch.args.unshift(electronEditorCli(exe, editor.cli));
  } else if (!editor && process.platform === "win32") launch = launchConsoleEditor(exe, launch.args, env);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(launch.exe, launch.args, { cwd: dirname(path), env: launch.env, windowsHide: true, stdio: "ignore" });
    child.unref(); // The user can close the editor even after Terret exits.
    child.once("error", err => reject(new Error("Couldn’t launch the draft editor: " + err.message)));
    child.once("exit", (code, signal) => code === 0 ? resolve() : reject(new Error(
      "The draft editor exited unsuccessfully (" + (signal ?? code) + ").")));
  });
}
