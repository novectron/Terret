import type { InstructionFile, InstructionSource } from "@terret/protocol";
import { folderKey, insideFolder } from "@terret/platform";
import { lstatSync } from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";

/** A project can contain links. Only ordinary files can be exposed to the editor. */
export function directory(path: string, optional = false): boolean {
  const parent = dirname(path);
  if (parent !== path && !directory(parent, optional)) return false;
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && !info.isDirectory()) {
    if (optional) return false;
    throw new Error("Expected a directory at " + path);
  }
  return !!info;
}

export function regular(path: string) {
  if (!directory(dirname(path))) return undefined;
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error("Only regular, unlinked files can be edited.");
  return info;
}

export function loadedInstructionFiles(files: InstructionFile[], loaded: InstructionSource[] | undefined, home: string, cwd: string, sourceEdit: (path: string, scope: string) => InstructionFile["edit"]) {
  if (!loaded) return files;
  const existing = new Map(files.map(file => [folderKey(file.path), { ...file, loaded: false }]));
  const active: InstructionFile[] = [];
  for (const { path, scope, ...info } of loaded) {
    if (!isAbsolute(path)) continue;
    const key = folderKey(path), file = existing.get(key);
    existing.delete(key);
    if (active.some(item => folderKey(item.path) === key)) continue;
    const kind = scope ?? (insideFolder(home, path) ? "User" : "Project");
    // Imported sources can point away from directories the user selected.
    const edit = insideFolder(home, path) || insideFolder(cwd, path) ? sourceEdit(path, kind) : undefined;
    let contents: InstructionFile["contents"];
    try { if (!regular(path)) contents = "unavailable"; } catch { contents = "unavailable"; }
    if (!contents && !edit) contents = "inventory-only";
    active.push({ ...(file ?? { id: "loaded/" + path, path, scope: kind, label: basename(path) }),
      ...info, loaded: true, contents, edit: contents ? undefined : file?.edit ?? edit });
  }
  return [...active, ...existing.values()];
}

