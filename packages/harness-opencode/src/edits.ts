import { isObject, textChange } from "@terret/harness-api";
import type { FileChange } from "@terret/protocol";

function change(file: Record<string, unknown>, path: string): FileChange {
  const status = file.status ?? file.type;
  const kind = status === "added" || status === "add" ? "add" : status === "deleted" || status === "delete" ? "delete" : "update";
  const diff = file.patch ?? file.diff;
  return { path, kind, movePath: typeof file.movePath === "string" ? file.movePath : null,
    diff: typeof diff === "string" ? diff : "" };
}

// Before permission or completion, patch calls contain only the model's patch text.
function patchChanges(patch: string): FileChange[] {
  const changes: FileChange[] = [];
  for (const line of patch.split(/\r?\n/)) {
    const file = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (file) {
      changes.push(change({ type: file[1]!.toLowerCase() }, file[2]!));
      continue;
    }
    const current = changes.at(-1);
    if (!current) continue;
    if (line.startsWith("*** Move to: ")) current.movePath = line.slice("*** Move to: ".length);
    else if (/^[+-]/.test(line)) current.diff += line + "\n";
  }
  return changes;
}

export function editChanges(input: unknown, metadata: Record<string, unknown> = {}, resources: string[] = []): FileChange[] {
  if (Array.isArray(metadata.files)) {
    const files = metadata.files.flatMap(file => {
      if (!isObject(file)) return [];
      const path = file.file ?? file.filePath;
      return typeof path === "string" ? [change(file, path)] : [];
    });
    if (files.length === 1 && !files[0]!.diff && typeof metadata.diff === "string") files[0]!.diff = metadata.diff;
    if (files.length) return files;
  }
  const args = isObject(input) ? input : {};
  const path = metadata.filepath ?? metadata.filePath ?? args.filePath ?? args.path ?? resources[0];
  if (typeof path === "string" && (metadata.diff || metadata.patch)) return [change(metadata, path)];
  if (typeof args.patchText === "string") {
    const files = patchChanges(args.patchText);
    if (files.length) return files;
  }
  const before = args.oldString ?? args.oldText;
  const after = args.newString ?? args.newText ?? args.content;
  if (typeof path === "string" && typeof after === "string")
    return [textChange(path, typeof before === "string" ? before : null, after)];
  return (resources.length ? resources : typeof path === "string" ? [path] : []).map(path => change(metadata, path));
}
