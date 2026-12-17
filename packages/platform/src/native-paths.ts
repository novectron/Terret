import { lstatSync, realpathSync } from "node:fs";
import { posix, relative, win32 } from "node:path";

const windowsPath = (path: string) => /^[a-z]:[\\/]|^[\\/]{2}/i.test(path);

/** Keep a usable cwd for the CLI and a case-insensitive identity for Windows comparisons. */
export function normalizedFolder(path: string): string {
  if (!windowsPath(path)) return posix.normalize(path).replace(/(.)\/$/, "$1");
  const plain = path.replaceAll("/", "\\").replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
  const full = win32.normalize(plain).replace(/^[a-z]:/, drive => drive.toUpperCase());
  return full.length > win32.parse(full).root.length ? full.replace(/\\$/, "") : full;
}

// Expand only the alias itself. Resolving the whole path would hide junctions
// and fail for settings files and Git entries that don't exist yet.
function expandShortNames(path: string): string {
  if (process.platform !== "win32" || !path.includes("~") || !windowsPath(path)) return path;
  return path.replace(/[^\\/]+/g, (name, offset) => {
    if (!/~\d+(?:\.[^.]{1,3})?$/.test(name)) return name;
    const prefix = path.slice(0, offset + name.length);
    try {
      if (!lstatSync(prefix).isSymbolicLink()) return win32.basename(realpathSync.native(prefix));
    } catch { /* Missing or inaccessible paths retain their spelling. */ }
    return name;
  });
}

export function relativePath(from: string, to: string): string {
  return relative(expandShortNames(from), expandShortNames(to));
}

export function folderKey(path: string): string {
  const full = expandShortNames(normalizedFolder(path));
  return windowsPath(full) ? full.toLowerCase() : full;
}

export function insideFolder(root: string, cwd: string): boolean {
  const parent = folderKey(root), child = folderKey(cwd);
  const sep = windowsPath(parent) ? "\\" : "/";
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}
