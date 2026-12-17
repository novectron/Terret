import { insideFolder } from "@terret/platform";
import { realpath, stat } from "node:fs/promises";
import { relative, resolve } from "node:path";

import { readBoundedFile, validWindowsFileName } from "./local-file.ts";

/** Check both names before handing a file to the viewer or a native editor. */
export async function sessionFile(cwd: string, path: string) {
  if (!validWindowsFileName(path)) throw new Error("Invalid file path.");
  const absolute = resolve(cwd, path);
  const outside = "This file is outside the session folder.";
  if (!insideFolder(cwd, absolute)) throw new Error(outside);
  try {
    const root = await realpath(cwd);
    const canonical = await realpath(absolute);
    if (!insideFolder(root, canonical)) throw new Error(outside);
    const info = await stat(canonical, { bigint: true });
    if (await realpath(canonical) !== canonical) throw new Error("The file changed. Open it again.");
    if (!info.isFile()) throw new Error("This path is not a regular file.");
    return { path: canonical, info, relative: relative(root, canonical) };
  } catch (err) {
    if (["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) throw new Error("File not found in the session folder.");
    throw err;
  }
}

const LIMIT = 4 * 1024 * 1024;
const PAGE = 200;

export async function readSessionFile(cwd: string, path: string, line: number) {
  const target = await sessionFile(cwd, path);
  const empty = { path: target.relative, lines: [] as string[], first: 1, total: 0 };
  if (target.info.size > LIMIT) return { ...empty, notice: "This file is too large to preview (4 MiB limit)." };
  const content = await readBoundedFile(target.path, target.info, "The file changed. Open it again.", () => Number(target.info.size), false);
  try {
    if (!content.includes(0)) {
      const lines = new TextDecoder("utf-8", { fatal: true }).decode(content).split(/\r?\n/);
      const index = Math.min(line, lines.length) - 1;
      const start = Math.floor(index / PAGE) * PAGE;
      return { ...empty, first: start + 1, lines: lines.slice(start, start + PAGE), total: lines.length,
        notice: line > lines.length ? "The cited line is past the end of this file." : "" };
    }
  } catch { /* An unrecognized encoding still opens in the editor. */ }
  return { ...empty, notice: "Binary or non-UTF-8 file." };
}
