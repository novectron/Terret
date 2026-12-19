import { randomUUID } from "node:crypto";
import { readdirSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { instructionDirectory } from "@terret/harness-api";
import { MemoryNote, MemoryText, MemoryTarget, type MemoryChange, type MemoryEntry } from "@terret/protocol";
import { saveRevision, snapshot } from "./instruction-files.ts";

function folder(root: string, project: string) {
  if (!/^[a-z0-9_-]+$/i.test(project)) throw new Error("Invalid project ID.");
  return join(root, "memory", project);
}

export function removeProjectMemory(root: string, project: string) {
  const dir = folder(root, project);
  if (instructionDirectory(dir)) rmSync(dir, { recursive: true, force: true });
}

function encode(note: MemoryText) {
  return `# ${note.title}\nCategory: ${note.category}\n\n${note.body}\n`;
}

export function projectMemory(root: string, project: string) {
  const dir = folder(root, project);
  function path(id: string) {
    return join(dir, MemoryTarget.shape.id.parse(id) + ".md");
  }
  function read(id: string): MemoryNote {
    const { text, version } = snapshot(path(id));
    if (!version) throw new Error("Note no longer exists.");
    const match = /^# ([^\r\n]+)\r?\nCategory: ([^\r\n]+)\r?\n\r?\n([\s\S]*)$/.exec(text);
    const result = match && MemoryNote.safeParse({ id, version, title: match[1], category: match[2], body: match[3] });
    if (!result?.success) throw new Error("Repair the malformed note before editing.");
    return result.data;
  }
  function list() {
    const entries: MemoryEntry[] = [], invalid: string[] = [];
    if (instructionDirectory(dir)) for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith(".md")) continue;
      try {
        const { id, title, category } = read(name.slice(0, -3));
        entries.push({ id, title, category });
      } catch { invalid.push(name); }
    }
    return { entries, invalid };
  }
  function change(after: MemoryText | null, target?: { id: string; version: string }): MemoryChange {
    const before = target ? read(target.id) : null;
    if (before?.version !== target?.version) throw new Error("Note changed. Read it again before continuing.");
    return { id: target?.id ?? randomUUID(), before, after: after && MemoryText.parse({
      category: after.category, title: after.title, body: after.body,
    }) };
  }
  function apply({ id, before, after }: MemoryChange, recovering = false) {
    const file = path(id);
    const current = snapshot(file);
    // Only a persisted approval may already have committed its file before a restart.
    if (recovering && (after ? current.text.replaceAll("\r\n", "\n") === encode(after) : !current.version)) return;
    const version = before?.version ?? null;
    if (version !== current.version) throw new Error("Note changed. Review the current version before continuing.");
    if (!after) {
      if (!before) throw new Error("Choose a note to delete.");
      unlinkSync(file);
    } else if (!saveRevision(file, { text: encode(after), version }, "with-parent").saved) {
      throw new Error("Note changed. Review the current version before continuing.");
    }
  }
  return { list, read, change, apply };
}
