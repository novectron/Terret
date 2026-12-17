import { folderKey, insideFolder } from "@terret/platform";
import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { scopedFile } from "@terret/harness-api";
import type { NativeEdit, NativeLayer } from "@terret/protocol";
import type { ConfigLayer } from "./generated/protocol.ts";
import type { CodexLaunch } from "./resolve.ts";
import { execFile } from "node:child_process";

export const executionKeys = ["execution.allow", "execution.ask", "execution.deny"] as const;
const decisions = { "execution.allow": "allow", "execution.ask": "prompt", "execution.deny": "forbidden" } as const;
const saves = new Map<string, Promise<unknown>>();

async function readRules(path: string) {
  const stat = await lstat(path).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("Choose a regular Codex rules file.");
  const source = stat ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readFile(path)) : "";
  return { source, mode: stat?.mode, version: stat ? createHash("sha256").update(source).digest("hex") : "missing" };
}

/** Only splice complete prefix rules. Keep comments and unrecognized Starlark verbatim. */
function prefixRules(source: string) {
  const rules: { start: number; end: number; tokens: string; key: typeof executionKeys[number] }[] = [];
  const pattern = /^(prefix_rule\s*\(\s*pattern\s*=\s*(\[(?:\s|"(?:\\.|[^"\\])*"|,)*\])\s*,\s*decision\s*=\s*"(allow|prompt|forbidden)"\s*,?\s*\))/gm;
  for (const match of source.matchAll(pattern)) {
    try {
      const tokens: unknown = JSON.parse(match[2]!);
      const key = executionKeys.find(k => decisions[k] === match[3]);
      if (key && Array.isArray(tokens) && tokens.every(t => typeof t === "string")) {
        rules.push({ key, start: match.index, end: match.index + match[1]!.length, tokens: JSON.stringify(tokens) });
      }
    } catch { /* A native rule can use Starlark syntax that JSON does not support. */ }
  }
  return rules;
}

export async function executionLayers(layers: ConfigLayer[]): Promise<NativeLayer[]> {
  const byFile = new Map<string, NativeLayer>();
  for (const layer of layers) {
    const { name, disabledReason } = layer;
    const folder = name.type === "project" ? name.dotCodexFolder
      : "file" in name && name.type !== "packagedDefaults" ? dirname(name.file) : undefined;
    if (!folder) continue;
    const scope = name.type === "user" || name.type === "project" ? name.type : undefined;
    const dir = join(folder, "rules");
    const dirStat = await lstat(dir).catch(() => undefined);
    if (dirStat && (!dirStat.isDirectory() || dirStat.isSymbolicLink())) continue;
    const files = dirStat ? await readdir(dir).catch(() => []) : [];
    if (scope && !disabledReason && !files.includes("default.rules")) files.push("default.rules");
    for (const name of files.filter(file => file.endsWith(".rules")).sort()) {
      const file = join(dir, name);
      if (byFile.has(file)) continue;
      const label = (scope === "user" ? "User" : scope === "project" ? "Project" : "Managed") + " rules (" + name + ")";
      const view: NativeLayer = { label, file, scope, note: disabledReason ?? undefined, values: {}, overridden: {}, editableKeys: [...executionKeys] };
      try {
        const { source, version } = await readRules(file);
        if (scope && !disabledReason) view.version = version;
        for (const rule of prefixRules(source)) {
          const list = view.values[rule.key] ??= [];
          if (Array.isArray(list)) list.push(rule.tokens);
        }
        if (source.trim()) view.values["Rules file"] = source.trim();
      } catch (err) { view.note = err instanceof Error ? err.message : String(err); }
      byFile.set(file, view);
    }
  }
  return [...byFile.values()];
}

export function executionKey(key: string): key is typeof executionKeys[number] {
  return Object.hasOwn(decisions, key);
}

export async function writeExecutionRule(layers: ConfigLayer[], edit: NativeEdit, launch: CodexLaunch, home: string, cwd?: string,
  validate = validateRules) {
  if (!executionKey(edit.key) || !edit.ruleAction || !edit.value) throw new Error("Choose a Codex execution rule.");
  const name = basename(edit.file);
  const layer = layers.find(({ name: source, disabledReason }) => !disabledReason && (
    edit.scope === "user" && source.type === "user" && join(dirname(source.file), "rules", name) === edit.file ||
    edit.scope === "project" && source.type === "project" && join(source.dotCodexFolder, "rules", name) === edit.file));
  const root = layer?.name.type === "project" ? dirname(layer.name.dotCodexFolder) : home;
  if (!layer || !name.endsWith(".rules") || layer.name.type === "project" && (!cwd || !insideFolder(root, cwd)))
    throw new Error("Choose an editable rules file reported for this folder.");
  const file = scopedFile(root, edit.file);
  const key = folderKey(file);
  const rule = { ...edit, key: edit.key, value: edit.value };
  const work = (saves.get(key) ?? Promise.resolve()).catch(() => {}).then(() => saveRule(root, file, rule, temp => validate(temp, launch)));
  saves.set(key, work);
  try { return await work; }
  finally { if (saves.get(key) === work) saves.delete(key); }
}

async function saveRule(root: string, file: string, edit: NativeEdit & { key: typeof executionKeys[number]; value: string },
  validate: (file: string) => Promise<void>) {
  const checkScope = (createParents = false) => scopedFile(root, file, createParents);
  checkScope();
  const current = await readRules(file);
  if (current.version === "missing" && basename(file) !== "default.rules") throw new Error("Choose an existing rules file.");
  if (current.version !== edit.version) throw new Error("The rules file changed. Review its latest values and try again.");
  let tokens: unknown;
  try { tokens = JSON.parse(edit.value); } catch { throw new Error('Enter an array of command tokens, such as ["git", "status"].'); }
  if (!Array.isArray(tokens) || !tokens.length || !tokens.every(t => typeof t === "string" && t.length && !/[\x00-\x1f]/.test(t)))
    throw new Error("Enter one or more nonempty command tokens.");
  const value = JSON.stringify(tokens);
  const found = prefixRules(current.source).find(rule => rule.key === edit.key && rule.tokens === value);
  const newline = current.source.includes("\r\n") ? "\r\n" : "\n";
  const source = edit.ruleAction === "add"
    ? found ? current.source : current.source + (current.source && !current.source.endsWith("\n") ? newline : "") +
      'prefix_rule(pattern = ' + value + ', decision = "' + decisions[edit.key] + '")' + newline
    : found ? current.source.slice(0, found.start) + current.source.slice(found.end) : current.source;
  if (source === current.source) return "Rule is already up to date.";
  checkScope(true);
  const dir = dirname(file);
  const temp = join(dir, "." + randomUUID() + ".tmp");
  writeFileSync(temp, source, { flag: "wx", mode: current.mode ?? 0o600 });
  try {
    await validate(temp);
    checkScope();
    if ((await readRules(file)).version !== current.version) throw new Error("The rules file changed. Review its latest values and try again.");
    checkScope();
    renameSync(temp, file);
  } finally {
    // A replaced parent must never redirect cleanup to another scope.
    checkScope();
    rmSync(temp, { force: true });
  }
  return "Rule saved. Codex applies it when it reloads execution rules.";
}

/** Parse the proposed file without executing any command named in its rules. */
function validateRules(file: string, launch: CodexLaunch) {
  return new Promise<void>((resolve, reject) => execFile(launch.file, ["execpolicy", "check", "--rules", file, "terret-rule-check"],
    { env: { ...process.env, ...launch.env }, windowsHide: true, timeout: 10000 }, err => err
      ? reject(new Error("Codex could not validate the edited rules. Check the file in the CLI.")) : resolve()));
}
