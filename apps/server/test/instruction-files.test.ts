import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readInstruction, saveInstruction } from "../src/instruction-files.ts";

it("creates an editable source in the adapter's chosen format and directory", () => {
  const root = mkdtempSync(join(tmpdir(), "terret-instructions-"));
  try {
    const path = join(root, "config", "instructions.txt");
    const source = { id: "global", scope: "Global", path };
    expect(() => readInstruction([source], source.id)).toThrow("provenance");
    const existingOnly = [{ ...source, edit: { timing: "On next launch" } }];
    expect(() => saveInstruction(existingOnly, source.id, { text: "New file", version: null })).toThrow("cannot be created");
    const files = [{ ...source, edit: { timing: "On next launch", create: "with-parent" as const } }];
    expect(readInstruction(files, source.id)).toEqual({ text: "", version: null });
    expect(saveInstruction(files, source.id, { text: "Prefer small patches.", version: null }).saved).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("Prefer small patches.");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
