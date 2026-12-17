import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { editorArgs, openInEditor, probeEditors } from "../src/editors.ts";
import { readSessionFile } from "../src/session-file.ts";
import { folder } from "./fabric-fixture.ts";

it("opens a bounded page around a citation, with explicit missing and outside errors", async () => {
  const cwd = folder(), outside = folder();
  writeFileSync(join(cwd, "read.ts"), Array.from({ length: 501 }, (_, i) => String(i + 1)).join("\r\n"));
  const page = await readSessionFile(cwd, "read.ts", 432);
  expect(page.lines[432 - page.first]).toBe("432");
  expect(page.total).toBe(501);
  expect(page.lines.length).toBeLessThan(501);
  expect((await readSessionFile(cwd, "read.ts", 700)).notice).toContain("past the end");
  expect((await readSessionFile(cwd, join(cwd, "read.ts"), 1)).lines[0]).toBe("1");
  writeFileSync(join(cwd, "binary"), Buffer.from([0, 255]));
  expect((await readSessionFile(cwd, "binary", 1)).notice).toContain("Binary");
  await expect(readSessionFile(cwd, "missing", 1)).rejects.toThrow(/not found/);
  writeFileSync(join(outside, "private.txt"), "outside");
  symlinkSync(outside, join(cwd, "escape"), "junction");
  for (const path of [join(outside, "private.txt"), "escape/private.txt"]) {
    await expect(readSessionFile(cwd, path, 1)).rejects.toThrow(/outside/);
    await expect(openInEditor(cwd, path, 1, undefined)).rejects.toThrow(/outside/);
  }
});

it("probes native installations and passes filenames and line numbers as distinct editor arguments", () => {
  const root = folder(), dir = join(root, "Programs", "Microsoft VS Code");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "Code.exe"), "");
  writeFileSync(join(root, "zeditor.exe"), "");
  const installed = probeEditors({ LOCALAPPDATA: root, PATH: root });
  expect(installed.filter(e => e.path)).toEqual([
    { label: "VS Code", path: join(dir, "Code.exe") }, { label: "Zed", path: join(root, "zeditor.exe") },
  ]);
  const target = join(root, "a & b.ts");
  expect(editorArgs("VS Code", target, 12)).toEqual(["--goto", target + ":12"]);
  expect(editorArgs("Zed", target, 12)).toEqual([target + ":12"]);
  expect(editorArgs("WebStorm", target, 12)).toEqual(["--line", "12", target]);
  expect(editorArgs("", target, 12)).toEqual([target]);
});
