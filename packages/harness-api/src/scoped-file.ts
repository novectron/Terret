import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { folderKey, insideFolder } from "@terret/platform";

/** Check from the volume root because a junction above the scope redirects the scope itself. */
export function scopedFile(root: string, file: string, createParents = false): string {
  const target = resolve(file);
  const scope = resolve(root);
  if (!isAbsolute(file) || folderKey(scope) === folderKey(target) || !insideFolder(scope, target))
    throw new Error("The settings file is outside its scope.");
  const parents: string[] = [];
  for (let dir = dirname(target); ; dir = dirname(dir)) {
    parents.push(dir);
    if (dirname(dir) === dir) break;
  }
  for (const dir of parents.reverse()) {
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) {
      checkResolved(dirname(dir));
      if (!createParents) return target;
      mkdirSync(dir, { mode: 0o700 });
      continue;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error("A folder in the settings scope is linked or is not a directory.");
  }
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) throw new Error("The settings file in this scope is linked.");
  checkResolved(stat ? target : dirname(target));
  return target;
}

function checkResolved(path: string) {
  if (folderKey(realpathSync.native(path)) !== folderKey(path)) throw new Error("The settings path in this scope is linked.");
}
