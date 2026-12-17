import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { expandSavedPrompts, savedPrompts } from "../src/prompts.ts";

it("lists metadata and reads the current prompt body only for dispatch", async () => {
  const home = mkdtempSync(join(tmpdir(), "codex-prompts-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, "prompts"), file = join(dir, "check.md");
  mkdirSync(dir);
  writeFileSync(file, "---\ndescription: Review changes\nargument-hint: target\n---\nOriginal body");
  const log = () => {};
  expect(await savedPrompts(home, log)).toEqual([{ name: "prompts:check", description: "Review changes", argumentHint: "target", kind: "prompt" }]);
  writeFileSync(file, "Review the new $1");
  await expect(expandSavedPrompts([{ type: "text", text: "", savedPrompt: { name: "prompts:check", arguments: "diff" } }], home, log))
    .resolves.toEqual([{ type: "text", text: "Review the new diff" }]);
});
