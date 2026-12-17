import { checkVersion, readVersionedText, writeVersionedText } from "@terret/harness-api";

type Value = string | string[] | boolean | undefined;
type Entry = { start: number; end: number; key: string; valueAt: number; valueEnd: number };
type Table = { name: string; start: number; end: number; entries: Entry[] };
type Edit = Record<string, Value> | null;

function keyName(key: string) {
  if (key.startsWith('"')) {
    try { return JSON.parse(key) as string; } catch { return key; }
  }
  return key.startsWith("'") ? key.slice(1, -1) : key;
}

function tableName(label: string) {
  const parts = label.match(/"(?:\\.|[^"\\])*"|'[^']*'|[\w-]+/g) ?? [];
  return parts.map(part => keyName(part).replaceAll(".", "\\.")).join(".");
}

/** Identify table and value boundaries without interpreting unrelated TOML. */
function tables(source: string) {
  // Mask strings and comments for line and bracket matching while retaining original offsets.
  const blocks: { start: number; end: number }[] = [];
  const comments: { start: number; text: string }[] = [];
  const code = source.replace(/"""(?:\\[\s\S]|"(?!"")|[^"\\])*"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*/g,
    (token, start: number) => {
      if (token.startsWith("#")) comments.push({ start, text: token });
      else if (token.includes("\n")) blocks.push({ start, end: start + token.length });
      return token.replace(/[^\r\n]/g, token.startsWith("#") ? " " : "x");
    });
  const result: Table[] = [{ name: "", start: 0, end: source.length, entries: [] }];
  let table = result[0]!, nesting = 0, entry: Entry | undefined;
  const maskLines = code.matchAll(/[^\r\n]*(?:\r?\n|$)/g);
  for (const match of maskLines) {
    const start = match.index, end = start + match[0].length;
    if (end === start) continue;
    const text = match[0].trimEnd();
    const header = /^\s*(\[+)(.*?)\]+\s*$/.exec(text);
    if (!nesting && header) {
      table.end = start;
      const at = start + text.indexOf("[") + header[1]!.length;
      const name = tableName(source.slice(at, at + header[2]!.length));
      // Arrays of tables aren't accepted for the editable table itself.
      table = { name: header[1] === "[" ? name : "[]" + name, start, end: source.length, entries: [] };
      result.push(table);
      continue;
    }
    if (!nesting && !entry) {
      const field = /^\s*(.*?)\s*=\s*/.exec(text);
      if (field) {
        const valueAt = start + field[0].length;
        const at = start + field[0].indexOf(field[1]!);
        entry = { start, end, key: tableName(source.slice(at, at + field[1]!.length)), valueAt, valueEnd: start + text.length };
      }
    }
    for (const token of text.matchAll(/[{}[\]]/g)) nesting += token[0] === "[" || token[0] === "{" ? 1 : -1;
    if (entry && nesting <= 0 && !blocks.some(block => block.start < end && block.end > end)) {
      nesting = 0;
      entry.end = end;
      entry.valueEnd = start + text.length;
      table.entries.push(entry);
      entry = undefined;
    }
  }
  return { tables: result, comments };
}

function writableTable(parsed: ReturnType<typeof tables>, name: string, exists: boolean, fields: string[]) {
  const exact = parsed.tables.find(table => table.name === name);
  if (exists && !exact) return false;
  for (const table of parsed.tables) {
    if (table === exact || table.name.startsWith(name + ".")) continue;
    if (table.name === "[]" + name || table.name.startsWith("[]" + name + ".")) return false;
    for (const entry of table.entries) {
      const path = table.name ? table.name + "." + entry.key : entry.key;
      if (path === name || path.startsWith(name + ".") || name.startsWith(path + ".")) return false;
    }
  }
  return !exact?.entries.some(entry => fields.includes(entry.key) &&
    parsed.comments.some(comment => comment.start >= entry.valueAt && comment.start < entry.valueEnd));
}

export function canEditProjectTable(source: string, name: string, exists: boolean, fields: string[] = []) {
  return writableTable(tables(source), name, exists, fields);
}

export function editProjectConfig(file: string, version: string, name: string, edits: Edit, exists: boolean) {
  const current = readVersionedText(file);
  checkVersion(current.version, version);
  const { source } = current;
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const parsed = tables(source);
  const fieldsToReplace = edits ? Object.keys(edits).filter(key => edits[key] !== undefined) : [];
  if (!writableTable(parsed, name, exists, fieldsToReplace))
    throw new Error("Open the configuration file to edit this setting.");
  const matching = parsed.tables.filter(table => table.name === name || table.name.startsWith(name + "."));
  const exact = matching.find(table => table.name === name);
  let text = source;
  if (edits === null) {
    if (!matching.length) throw new Error("The setting no longer exists.");
    for (const table of matching.reverse()) {
      const comments = parsed.comments.filter(comment => comment.start >= table.start && comment.start < table.end).map(comment => comment.text);
      text = text.slice(0, table.start) + (comments.length ? comments.join(newline) + newline : "") + text.slice(table.end);
    }
  } else {
    const changes: { start: number; end: number; replacement: string }[] = [];
    const fields: string[] = [];
    for (const [key, value] of Object.entries(edits)) {
      if (value === undefined) {
        // Credentials may be inline, dotted, or in a child table. Remove each representation together.
        const child = name + "." + key;
        const ranges = [...(exact?.entries.filter(entry => entry.key === key || entry.key.startsWith(key + ".")) ?? []),
          ...matching.filter(table => table.name === child || table.name.startsWith(child + "."))];
        for (const { start, end } of ranges) {
          const comments = parsed.comments.filter(comment => comment.start >= start && comment.start < end);
          changes.push({ start, end, replacement: comments.map(comment => comment.text + newline).join("") });
        }
        continue;
      }
      const existing = exact?.entries.find(entry => entry.key === key);
      if (existing) {
        changes.push({ start: existing.valueAt, end: existing.valueEnd, replacement: JSON.stringify(value) });
      } else fields.push(key + " = " + JSON.stringify(value));
    }
    if (fields.length) {
      if (!exact && matching.length) throw new Error("Use an explicit table before editing this configuration.");
      const at = exact?.end ?? source.length;
      const prefix = at && !source.slice(0, at).endsWith("\n") ? newline : "";
      changes.push({ start: at, end: at, replacement: prefix + (exact ? "" : newline + "[" + name + "]" + newline) + fields.join(newline) + newline });
    }
    for (const { start, end, replacement } of changes.sort((a, b) => b.start - a.start))
      text = text.slice(0, start) + replacement + text.slice(end);
  }
  writeVersionedText(file, current, text);
}
