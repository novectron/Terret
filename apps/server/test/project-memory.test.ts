import { afterEach, expect, it } from "vitest";
import { linkSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectMemory, removeProjectMemory } from "../src/project-memory.ts";

const root = mkdtempSync(join(tmpdir(), "terret-notes-"));
const notes = projectMemory(root, "one");
const note = { title: "Layout", category: "Project" as const, body: "Use a compact layout." };
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("recovers approvals once, rejects stale changes and keeps projects separate", () => {
  const add = notes.change(note);
  notes.apply(add);
  notes.apply(add, true);
  expect(notes.list().entries).toHaveLength(1);
  expect(projectMemory(root, "two").list().entries).toEqual([]);
  const saved = notes.read(add.id);
  const remove = notes.change(null, saved);
  notes.apply(notes.change({ ...note, title: "Spacing" }, saved));
  expect(() => notes.apply(remove)).toThrow(/changed/);
  expect(notes.read(add.id).title).toBe("Spacing");
  removeProjectMemory(root, "one");
  removeProjectMemory(root, "one");
  expect(notes.list().entries).toEqual([]);
});

it("flags malformed and linked notes and rejects unsafe identifiers", () => {
  const add = notes.change(note);
  notes.apply(add);
  const path = join(root, "memory", "one", add.id + ".md");
  writeFileSync(path, "broken");
  expect(notes.list().invalid).toEqual([add.id + ".md"]);
  expect(() => notes.read("../test")).toThrow();
  linkSync(path, path + ".link");
  expect(() => notes.read(add.id)).toThrow(/unlinked/);
  expect(() => removeProjectMemory(root, "..")).toThrow();
});
