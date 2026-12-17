import { insideFolder } from "@terret/platform";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { resolve } from "node:path";

type TeamFile = { path: string; dev: bigint; ino: bigint };
export type FileOrigin = { cwd: string; checkout?: { root: string; identity: string } };

export function checkoutIdentity(root: string) {
  try {
    const stat = lstatSync(root, { bigint: true });
    if (stat.isDirectory() && stat.ino) return `${stat.dev}/${stat.ino}`;
  } catch { /* The checkout may have been removed. */ }
}

/** Check the physical target too. A junction inside a team folder can point into Terret data. */
export function resolveTeamFile(path: string, { cwd, checkout }: FileOrigin, dataDir: string): TeamFile | undefined {
  const file = resolve(cwd, path), root = checkout?.root ?? cwd;
  if (!insideFolder(root, file) || (!checkout && insideFolder(dataDir, file))) return;
  try {
    const real = realpathSync(file);
    const realRoot = realpathSync(root), data = realpathSync(dataDir);
    if (!insideFolder(realRoot, real)) return;
    if (checkout ? !insideFolder(resolve(data, "worktrees"), realRoot) || checkoutIdentity(root) !== checkout.identity : insideFolder(data, real)) return;
    const stat = statSync(real, { bigint: true });
    if (stat.isFile() && realpathSync(real) === real) return { path: real, dev: stat.dev, ino: stat.ino };
  } catch { /* A missing file or folder is no longer a usable ref. */ }
}

/** File chips can point at unchanged files, which have no diff to display in Changes. */
export async function previewFile(target: TeamFile) {
  const file = await open(target.path, "r");
  try {
    // Another process can replace the checked path while the open is pending.
    const stat = await file.stat({ bigint: true });
    if (stat.dev !== target.dev || stat.ino !== target.ino) throw new Error("The referenced file changed. Open it again.");
    const limit = 128 * 1024;
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await file.read(buffer);
    const truncated = bytesRead > limit;
    const bytes = buffer.subarray(0, Math.min(bytesRead, limit));
    try {
      const text = bytes.includes(0) ? null : new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: truncated });
      return { text, truncated };
    } catch { return { text: null, truncated }; }
  } finally { await file.close(); }
}
