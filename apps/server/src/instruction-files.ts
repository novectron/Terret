import { regularInstruction as regular } from "@terret/harness-api";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { FileRevision, InstructionFile } from "@terret/protocol";

export function snapshot(path: string): FileRevision {
  const original = regular(path);
  if (!original) return { text: "", version: null };
  const fd = openSync(path, "r");
  try {
    const info = fstatSync(fd, { bigint: true });
    const identity = lstatSync(path, { bigint: true });
    if (!identity.isFile() || info.nlink !== 1n || info.dev !== identity.dev || info.ino !== identity.ino) {
      throw new Error("The file changed while opening it. Reopen it to continue.");
    }
    const bytes = readFileSync(fd);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return { text, version: createHash("sha256").update(path).update(String(info.mtimeNs)).update(bytes).digest("hex") };
  } finally { closeSync(fd); }
}

function selected(files: InstructionFile[], id: string) {
  const file = files.find(f => f.id === id);
  if (!file) throw new Error("This file is no longer listed. Reopen the file list.");
  if (!file.edit)
    throw new Error("This instruction source is listed for provenance only.");
  return { path: file.path, edit: file.edit };
}

export function readInstruction(files: InstructionFile[], id: string) {
  return snapshot(selected(files, id).path);
}

export function saveInstruction(files: InstructionFile[], id: string, edit: FileRevision) {
  const { path, edit: capability } = selected(files, id);
  return saveRevision(path, edit, capability.create);
}

export function saveRevision(path: string, edit: FileRevision, create?: "file" | "with-parent") {
  const before = snapshot(path);
  if (before.version !== edit.version) return { saved: false, revision: before };
  if (before.version === null && !create) throw new Error("This instruction source cannot be created.");
  const endings = before.text.match(/\r\n|\n|\r/g) ?? [];
  let line = 0;
  const text = edit.text.replace(/\r\n|\n|\r/g, ending => endings[line++] ?? endings.at(-1) ?? ending);
  const parent = dirname(path);
  if (create === "with-parent") mkdirSync(parent, { recursive: true });
  const temp = join(parent, "." + randomUUID() + ".tmp");
  const fd = openSync(temp, "wx", regular(path)?.mode ?? 0o600);
  try {
    try { writeFileSync(fd, text); } finally { closeSync(fd); }
    // Keep the final comparison and rename together so two Terret saves cannot interleave.
    const current = snapshot(path);
    if (current.version !== edit.version) return { saved: false, revision: current };
    if (edit.version === null) {
      try { linkSync(temp, path); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        return { saved: false, revision: snapshot(path) };
      }
      unlinkSync(temp);
    } else renameSync(temp, path);
    return { saved: true, revision: snapshot(path) };
  } finally {
    try { unlinkSync(temp); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  }
}
