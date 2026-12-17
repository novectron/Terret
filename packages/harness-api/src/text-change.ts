import type { FileChange } from "@terret/protocol";

export function textChange(path: string, oldText: string | null | undefined, newText: string,
  kind: FileChange["kind"] = oldText == null ? "add" : "update"): FileChange {
  const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const before = lines(oldText ?? "");
  const after = lines(newText);
  let start = 0;
  while (start < before.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < Math.min(before.length, after.length) - start &&
    before.at(-1 - end) === after.at(-1 - end)) end++;
  const removed = before.slice(start, before.length - end);
  const added = after.slice(start, after.length - end);
  const range = (length: number) => [start + Number(length > 0), length].join(",");
  const render = (prefix: string, line: string) =>
    prefix + line + (line.endsWith("\n") ? "" : "\n\\ No newline at end of file\n");
  const patch = [
    "--- " + (kind === "add" ? "/dev/null" : "a/" + path) + "\n",
    "+++ " + (kind === "delete" ? "/dev/null" : "b/" + path) + "\n",
    "@@ -" + range(removed.length) + " +" + range(added.length) + " @@\n",
    ...removed.map(line => render("-", line)), ...added.map(line => render("+", line)),
  ].join("");
  return { path, kind, movePath: null, diff: added.length || removed.length ? patch : "" };
}
