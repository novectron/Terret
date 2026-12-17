export type DiffLine = {
  id: number;
  kind: "hunk" | "ctx" | "add" | "del" | "note";
  text: string;
  old?: number;
  new?: number;
};
export type DiffLayout = "unified" | "split";
export type DiffSide = "old" | "new" | "unified";
export type LineRange = { side: DiffSide; anchor: number; end: number };
export type ReviewComment = { label: string; text: string; paths: string[] };

/** Only hunk bodies carry source coordinates. A source line can itself start with +++ or ---. */
export function parseDiffLines(patch: string) {
  const lines: DiffLine[] = [];
  // Some CLI approvals send an added or deleted file as signed lines without a hunk header.
  const headerless = /^[+-]/.test(patch) && !/^--- [^\n]*\n\+\+\+ /.test(patch);
  let before = 1, after = 1, inHunk = headerless;
  let added = 0, removed = 0;
  for (const raw of patch.split("\n")) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    const id = lines.length;
    if (header) {
      before = Number(header[1]);
      after = Number(header[2]);
      inHunk = true;
      lines.push({ id, kind: "hunk", text: raw });
    } else if (inHunk && raw.startsWith("-")) {
      removed++;
      lines.push({ id, kind: "del", text: raw.slice(1), old: before++ });
    } else if (inHunk && raw.startsWith("+")) {
      added++;
      lines.push({ id, kind: "add", text: raw.slice(1), new: after++ });
    } else if (inHunk && raw.startsWith(" ")) {
      lines.push({ id, kind: "ctx", text: raw.slice(1), old: before++, new: after++ });
    } else if (inHunk && raw.startsWith("\\")) {
      lines.push({ id, kind: "note", text: raw });
    } else if (raw.startsWith("diff --git ")) inHunk = false;
  }
  return { lines, added, removed };
}

type SplitRow = { old?: DiffLine; new?: DiffLine; heading?: DiffLine };

/** Align a run of deletions with its replacements, leaving the shorter side blank. */
export function splitDiffLines(lines: DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let left: DiffLine[] = [], right: DiffLine[] = [];
  function flush() {
    if (!left.length && !right.length) return;
    for (let i = 0; i < Math.max(left.length, right.length); i++) rows.push({ old: left[i], new: right[i] });
    left = [];
    right = [];
  }
  for (const line of lines) {
    if (line.kind === "del") left.push(line);
    else if (line.kind === "add") right.push(line);
    else if (line.kind === "note" && (left.length || right.length)) {
      (right.length ? right : left).push(line);
    } else {
      flush();
      rows.push(line.kind === "ctx" ? { old: line, new: line } : { heading: line });
    }
  }
  flush();
  return rows;
}

export function includesLine(range: LineRange, line: DiffLine) {
  return line.id >= Math.min(range.anchor, range.end) && line.id <= Math.max(range.anchor, range.end)
    && (range.side === "unified" ? line.old !== undefined || line.new !== undefined : line[range.side] !== undefined);
}

/** Snapshot the precise side, path and text now, since the file can change before Send. */
export function reviewComment(lines: DiffLine[], range: LineRange, oldPath: string, newPath = oldPath): ReviewComment | null {
  const chosen = lines.slice(Math.min(range.anchor, range.end), Math.max(range.anchor, range.end) + 1)
    .filter(line => includesLine(range, line));
  if (!chosen.length) return null;
  const oldOnly = range.side === "old" || (range.side === "unified" && chosen.some(l => l.kind === "del") && !chosen.some(l => l.kind === "add"));
  const sides = chosen.map(l => oldOnly || l.new === undefined ? "old" : "new");
  const mixed = sides.includes("old") && sides.includes("new");
  const labels = [], paths = new Set<string>();
  for (const side of ["old", "new"] as const) {
    const numbers = chosen.flatMap((line, i) => sides[i] === side ? [line[side]!] : []);
    if (numbers.length) {
      const path = side === "old" ? oldPath : newPath;
      paths.add(path);
      const first = numbers[0], last = numbers.at(-1);
      labels.push(path + ":" + first + (first === last ? "" : "–" + last));
    }
  }
  const label = labels.join(" → ");
  const quoted = chosen.map((line, i) => "> " + (mixed ? sides[i] + " " : "") + line[sides[i]!] + ": " + line.text);
  const sideLabel = mixed ? "" : oldOnly ? " (before)" : " (after)";
  return { label, paths: [...paths], text: "Review comment on " + label + sideLabel + "\n" + quoted.join("\n") };
}
