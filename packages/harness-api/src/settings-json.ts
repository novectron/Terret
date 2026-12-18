import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, linkSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { scopedFile } from "./scoped-file.ts";

export function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// An unterminated string or block comment matches to the end in one pass, with no backtracking. Failing there instead
// would rescan the rest of the file from every later quote or "/*", which a project's settings file could use to hang the server.
const jsonStringsAndComments = /"(?:\\[\s\S]?|[^"\\])*"?|\/\/[^\r\n]*|\/\*(?:[^*]|\*(?!\/))*(?:\*\/)?/g;

/** A line comment, or a block comment that has its closing delimiter. */
function isComment(token: string) {
  return token.startsWith("//") || token.startsWith("/*") && token.length >= 4 && token.endsWith("*/");
}

function withoutComments(source: string): string {
  // Keep an unterminated block comment so JSON.parse still rejects it.
  return source.replace(jsonStringsAndComments, token => isComment(token) ? token.replace(/[^\r\n]/g, " ") : token);
}

export function readVersionedText(file: string, missing = "") {
  scopedFile(dirname(file), file);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("Choose a regular settings file.");
  let source = missing;
  if (stat) {
    const fd = openSync(file, "r");
    try {
      scopedFile(dirname(file), file);
      const opened = fstatSync(fd, { bigint: true });
      const named = lstatSync(file, { bigint: true });
      if (!named.isFile() || opened.nlink !== 1n || opened.ino !== named.ino || opened.dev !== named.dev)
        throw new Error("The settings file changed while opening it.");
      source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(fd));
    } finally { closeSync(fd); }
  }
  return { source, version: stat ? createHash("sha256").update(source).digest("hex") : "missing", mode: stat?.mode };
}

export function readSettingsFile(file: string, { allowBlank = false } = {}) {
  const current = readVersionedText(file, "{\n}\n");
  if (allowBlank && !current.source.trim()) current.source = "{\n}\n";
  let data: unknown;
  let json = withoutComments(current.source).replace(/^\uFEFF/, "");
  if (/\.jsonc$/i.test(file)) {
    json = json.replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, (part, index: number) => {
      if (part !== ",") return part;
      let previous = index - 1;
      while (previous >= 0 && /\s/.test(json[previous]!)) previous--;
      return previous >= 0 && !"[{,:".includes(json[previous]!) ? " " : part;
    });
  }
  try { data = JSON.parse(json); }
  catch (e) {
    // V8 can put the invalid token, including credential text, in its message.
    const details = e instanceof Error ? e.message : "";
    const position = /(?:at position|position) (\d+)(?: \(line \d+ column \d+\))?$/.exec(details);
    const line = position && json.slice(0, Number(position[1])).split(/\r\n|\r|\n/).length;
    throw new Error("Cannot parse settings JSON in " + file + (line ? " at line " + line : "") + ".");
  }
  if (!isObject(data)) throw new Error("Expected a settings object in " + file + " at line 1.");
  return { ...current, data };
}

type Token = { text: string; at: number; end: number };

/** Skip a complete value in already validated JSON, including nested arrays and objects. */
function afterValue(tokens: Token[], start: number) {
  let depth = 0, i = start;
  do {
    const token = tokens[i++]!.text;
    if (token === "{" || token === "[") depth++;
    if (token === "}" || token === "]") depth--;
  } while (depth);
  return i;
}

/** Splice just the selected property. Reserializing the document would reorder numeric keys and round large numbers. */
function editProperty(source: string, path: readonly (string | number)[], value: unknown, preserveComments: boolean): string {
  const stripped = withoutComments(source);
  const tokens = Array.from(stripped.matchAll(/"(?:\\.|[^"\\])*"|[{}[\],:]|[^\s{}[\],:]+/g),
    m => ({ text: m[0], at: m.index, end: m.index + m[0].length }));
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const indent = source.match(/\n([ \t]+)"/)?.[1] ?? "  ";
  const multiline = source.trim().includes("\n");
  function render(item: unknown, depth: number) {
    return JSON.stringify(item, null, multiline ? indent : undefined).replace(/\n/g, newline + indent.repeat(depth));
  }
  function replace(start: number, end: number, text: string) {
    const original = source.slice(start, end);
    let comments = "";
    if (original !== stripped.slice(start, end)) {
      if (preserveComments) throw new Error("This field contains comments. Edit it in the settings file to preserve them.");
      // A replaced rule list still carries the author's notes before the new value.
      for (const [token] of original.matchAll(jsonStringsAndComments))
        if (token.startsWith("/")) comments += token + (token.startsWith("//") ? newline : " ");
    }
    return source.slice(0, start) + comments + text + source.slice(end);
  }
  let object = 0;
  for (const [depth, key] of path.entries()) {
    const array = tokens[object]?.text === "[";
    if (array ? typeof key !== "number" : tokens[object]?.text !== "{" || typeof key !== "string")
      throw new Error("The parent setting has the wrong shape.");
    let index = 0;
    let i = object + 1;
    let property: { start: number; end: number } | undefined;
    while (tokens[i]!.text !== (array ? "]" : "}")) {
      const end = afterValue(tokens, i + (array ? 0 : 2));
      if ((array ? index++ : JSON.parse(tokens[i]!.text)) === key) {
        if (property) throw new Error("This setting occurs twice. Open the file to resolve it.");
        property = { start: i, end };
      }
      i = end + (tokens[end]!.text === "," ? 1 : 0);
    }
    if (property) {
      const { start, end } = property;
      if (depth + 1 < path.length) {
        object = start + (array ? 0 : 2);
        continue;
      }
      if (value !== undefined) return replace(tokens[start + (array ? 0 : 2)]!.at, tokens[end - 1]!.end, render(value, depth + 1));
      const following = tokens[end]!.text === ",";
      const first = following || start === object + 1 ? start : start - 1;
      return replace(tokens[first]!.at, tokens[following ? end : end - 1]!.end, "");
    }
    if (value === undefined) return source;
    if (array && key !== index) throw new Error("The array position changed.");
    const nested = path.slice(depth + 1).reduceRight<unknown>((v, k) => typeof k === "string" ? { [k]: v } : [v], value);
    const empty = i === object + 1;
    const at = tokens[i - 1]!.end;
    const gap = multiline ? newline + indent.repeat(depth + 1) : "";
    const tail = empty && multiline && !source.slice(at, tokens[i]!.at).includes("\n") ? newline + indent.repeat(depth) : "";
    return source.slice(0, at) + (empty || tokens[i - 1]!.text === "," ? "" : ",") + gap + (array ? "" : JSON.stringify(key) + (multiline ? ": " : ":")) + render(nested, depth + 1) + tail + source.slice(at);
  }
  throw new Error("Choose a setting.");
}

export function checkVersion(actual: string, expected: string) {
  if (actual !== expected) throw new Error("The settings file changed. Review its latest values and try again.");
}

export function editSettingsFile(file: string, version: string, path: readonly (string | number)[], value: unknown, scope = dirname(file)) {
  editSettingsFileValues(scopedFile(scope, file), version, [{ path, value }]);
}

export function editSettingsFileValues(file: string, version: string, edits: { path: readonly (string | number)[]; value: unknown }[],
  { preserveComments = false, allowBlank = false } = {}) {
  const current = readSettingsFile(file, { allowBlank });
  checkVersion(current.version, version);
  const source = edits.reduce((text, { path, value }) => editProperty(text, path, value, preserveComments), current.source);
  writeVersionedText(file, current, source);
}

export function writeVersionedText(file: string, current: ReturnType<typeof readVersionedText>, source: string) {
  if (source === current.source) return;
  scopedFile(dirname(file), file, true);
  scopedFile(dirname(file), file);
  const temp = join(dirname(file), "." + randomUUID() + ".tmp");
  try {
    writeFileSync(temp, source, { flag: "wx", mode: current.mode ?? 0o600 });
    checkVersion(readVersionedText(file).version, current.version);
    if (current.version === "missing") linkSync(temp, file);
    else renameSync(temp, file);
  } finally {
    scopedFile(dirname(file), file);
    if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp);
  }
}
