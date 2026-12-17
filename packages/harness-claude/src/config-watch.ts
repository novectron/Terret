import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { isObject, type ConfigWatchRule } from "@terret/harness-api";
import { claudeConfigPaths } from "./configuration.ts";

const under = (rel: string, ...prefixes: string[]) => prefixes.some((p) => rel === p || rel.startsWith(`${p}/`));
const extensions = ["skills", "commands", "agents", "plugins", "output-styles"];
const settings = ["settings.json", "settings.local.json"];
const projectMcpKeys = ["disabledMcpServers", "enabledMcpjsonServers", "disabledMcpjsonServers"];

/**
 * Claude Code rewrites its own bookkeeping under `plugins` every time it starts or syncs: per-plugin runtime state,
 * the directory cache, sync-round timestamps and the marketplace clones' Git data. None of it changes what the
 * catalog offers, and counting it made each catalog fetch invalidate the catalog again (verified live, 2.1.335).
 */
const bookkeeping = (name: string, rel: string) => name === ".git" || name.startsWith(".last-")
  || rel === "plugins/store" || /^plugins\/plugin-directory-cache[^/]*\.json$/.test(rel);
const LARGE = 256 * 1024;
/** Hashes keyed by size and modification time, so only files that were actually rewritten are read again. */
const hashes = new Map<string, { key: string; hash: string }>();

function hashFile(path: string, size: number, mtimeMs: number): string {
  const key = `${size}:${mtimeMs}`, cached = hashes.get(path);
  if (cached?.key === key) return cached.hash;
  const hash = createHash("sha256").update(readFileSync(path)).digest("hex");
  hashes.set(path, { key, hash });
  return hash;
}

/**
 * Files are compared by content, so a rewrite with identical content (Claude Code does this on start) doesn't
 * count. Extension trees hold whole plugin marketplaces, so their large files are compared by size and time.
 */
function tree(path: string, byContent = false, rel = ""): unknown {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isDirectory()) return readdirSync(path).sort()
    .filter(name => !bookkeeping(name, rel ? `${rel}/${name}` : name))
    .map(name => [name, tree(join(path, name), byContent, rel ? `${rel}/${name}` : name)]);
  if (stat?.isSymbolicLink()) return ["link", readlinkSync(path)];
  if (stat?.isFile()) return byContent || stat.size <= LARGE ? hashFile(path, stat.size, stat.mtimeMs) : [stat.size, stat.mtimeMs];
  return null;
}

function claudeMcp(file: string): string {
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const servers = (value: unknown) => isObject(value) && isObject(value.mcpServers) ? value.mcpServers : {};
  const projects = isObject(data) && isObject(data.projects) ? Object.entries(data.projects) : [];
  const projectServers = projects.map(([path, project]) => {
    const mcp: Record<string, unknown> = {};
    const entries = servers(project);
    if (Object.keys(entries).length) mcp.mcpServers = entries;
    if (isObject(project)) for (const key of projectMcpKeys) {
      const names = project[key];
      if (Array.isArray(names) && names.length) mcp[key] = [...names].sort();
    }
    return [path, mcp] as const;
  })
    .filter(([, mcp]) => Object.keys(mcp).length > 0);
  const selected = JSON.stringify([servers(data), Object.fromEntries(projectServers)], (_key, value: unknown) =>
    isObject(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  return createHash("sha256").update(selected).digest("hex");
}

export function configWatchRules(home = homedir(), env: NodeJS.ProcessEnv = process.env): ConfigWatchRule[] {
  const { settingsDir: dir, mcpFile } = claudeConfigPaths(home, env);
  return [
    { dir, recursive: true, match: r => settings.includes(r) || under(r, ...extensions),
      fingerprint: () => JSON.stringify([...settings.map(name => tree(join(dir, name), true)),
        ...extensions.map(name => tree(join(dir, name), false, name))]) },
    // The CLI rewrites this file on startup. Only its MCP entries affect the catalog.
    { dir: dirname(mcpFile), recursive: false, match: r => r === basename(mcpFile),
      fingerprint: () => claudeMcp(mcpFile) },
  ];
}
