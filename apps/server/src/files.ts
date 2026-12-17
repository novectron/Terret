import { folderKey, insideFolder } from "@terret/platform";
import type { ParamsOf } from "@terret/protocol";
import { opendir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { validWindowsFileName } from "./local-file.ts";
import { listProjectPaths } from "@terret/git";

const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", "dist", "out", "build", ".next", "target", ".idea", ".vs"]);
const MAX_FILES = 50_000;
const TTL_MS = 15_000;

/**
 * Lists a folder's files for @-mentions: git's view (tracked + untracked,
 * ignored files excluded) in a repository, otherwise a bounded walk that
 * skips the usual heavy folders. Cached briefly per folder.
 */
export class FileIndex {
  private readonly cache = new Map<string, { at: number; files: Promise<string[]> }>();

  async search(cwd: string, query: string, limit: number): Promise<{ path: string; relative: string }[]> {
    const files = await this.list(cwd);
    const q = query.trim().toLowerCase().replaceAll("\\", "/");
    const scored: { rel: string; score: number }[] = [];
    for (const rel of files.slice(0, MAX_FILES)) {
      const score = q ? scoreMatch(rel.toLowerCase(), q) : 1;
      if (score > 0) scored.push({ rel, score });
    }
    scored.sort((a, b) => b.score - a.score || a.rel.length - b.rel.length || a.rel.localeCompare(b.rel));
    return scored.slice(0, limit).map(({ rel }) => ({ relative: rel, path: join(cwd, rel) }));
  }

  async browse(cwd: string, { directory = "", query, refresh }: ParamsOf<"files.list">) {
    const root = await realpath(cwd);
    if (directory && (!validWindowsFileName(directory) || isAbsolute(directory) || directory.split(/[\\/]/).includes("..") ||
      !insideFolder(root, await realpath(resolve(root, directory))))) throw new Error("Invalid project directory.");
    if (refresh) this.cache.delete(folderKey(root));
    const paths = await this.list(root);
    const prefix = directory ? directory + "/" : "";
    const result = new Map<string, boolean>();
    const filter = query?.toLowerCase();
    for (const path of paths.slice(0, MAX_FILES)) {
      if (!path.startsWith(prefix) || !validWindowsFileName(path) || isAbsolute(path) || path.split("/").includes("..")) continue;
      if (filter && !path.toLowerCase().includes(filter)) continue;
      const slash = filter ? -1 : path.indexOf("/", prefix.length);
      result.set(slash < 0 ? path : path.slice(0, slash), slash >= 0);
    }
    const entries = Array.from(result, ([path, directory]) => ({ path, directory }))
      .sort((a, b) => Number(b.directory) - Number(a.directory) || a.path.localeCompare(b.path));
    return { entries: entries.slice(0, 1000), truncated: paths.length > MAX_FILES || entries.length > 1000 };
  }

  private list(cwd: string): Promise<string[]> {
    const key = folderKey(cwd);
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.files;
    const files = this.load(cwd);
    this.cache.set(key, { at: Date.now(), files });
    files.catch(() => this.cache.delete(key));
    return files;
  }

  private async load(cwd: string): Promise<string[]> {
    const listing = await listProjectPaths(cwd);
    if (listing !== null) return listing.slice(0, MAX_FILES + 1);
    return walk(cwd);
  }
}

async function walk(root: string): Promise<string[]> {
  const out: string[] = [];
  const stack = [root];
  while (stack.length && out.length <= MAX_FILES) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = await opendir(dir);
    } catch {
      continue;
    }
    for await (const e of entries) {
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) stack.push(join(dir, e.name));
      } else if (e.isFile()) {
        out.push(relative(root, join(dir, e.name)).replaceAll("\\", "/"));
        if (out.length > MAX_FILES) return out;
      }
    }
  }
  return out;
}

/**
 * Higher is better; 0 means no match. Prefers a match in the file name, then
 * a contiguous match, then a subsequence (characters in order).
 */
export function scoreMatch(path: string, q: string): number {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (name === q) return 1000;
  if (name.startsWith(q)) return 800;
  if (name.includes(q)) return 600;
  if (path.includes(q)) return 400;
  let i = 0;
  for (const ch of path) if (ch === q[i]) i++;
  return i === q.length ? 100 : 0;
}
