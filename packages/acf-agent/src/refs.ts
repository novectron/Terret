export type MessageRef =
  | { kind: "message"; number: number }
  | { kind: "decision"; id: string }
  | { kind: "thread"; name: string }
  | { kind: "file"; path: string };

export function isThreadName(value: unknown): value is string {
  return typeof value === "string" && !/^\d+$/.test(value) && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
}

/** Use the same portable spelling for the database, tool arguments and reply chips. */
export function parseRef(value: unknown): MessageRef | null {
  if (typeof value !== "string") return null;
  if (value.startsWith("#")) {
    const name = value.slice(1);
    if (/^\d+$/.test(name)) {
      const number = Number(name);
      return Number.isSafeInteger(number) && number > 0 && String(number) === name ? { kind: "message", number } : null;
    }
    return isThreadName(name) ? { kind: "thread", name } : null;
  }
  if (value.startsWith("decision:")) {
    const id = value.slice(9);
    return /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id) ? { kind: "decision", id } : null;
  }
  if (!value.startsWith("path:")) return null;
  const path = value.slice(5);
  if (path !== path.trim() || /[\\:<>"|?*\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path) ||
      /^~(\/|$)/.test(path) || path.split("/").some(part => !part || /[. ]$/.test(part))) return null;
  return { kind: "file", path };
}

// A quoted file label can contain the separator or look like another ref. Its path stays literal.
function noteLabel(ref: MessageRef): string {
  switch (ref.kind) {
    case "message": return "#" + ref.number;
    case "thread": return "#" + ref.name;
    case "decision": return "decision " + ref.id;
    case "file": return /^(#|decision )|[,\[\]]/.test(ref.path) ? `"${ref.path}"` : ref.path;
  }
}

export function formatNoteRef(value: string): string {
  const ref = parseRef(value);
  if (!ref) throw new Error("Invalid message ref");
  return ", re " + noteLabel(ref);
}

export function parseNoteRefs(suffix: string): string[] | null {
  const refs: string[] = [];
  const tokens = /, re ("[^"]+"|[^",\[\]]+)/gy;
  while (tokens.lastIndex < suffix.length) {
    const token = tokens.exec(suffix);
    if (!token) return null;
    const label = token[1]!;
    let value: string;
    if (label.startsWith("#")) value = label;
    else if (label.startsWith("decision ")) value = "decision:" + label.slice(9);
    else value = "path:" + (label.startsWith('"') ? label.slice(1, -1) : label);
    const ref = parseRef(value);
    if (!ref || noteLabel(ref) !== label) return null;
    refs.push(value);
  }
  return refs;
}
