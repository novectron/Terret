import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { ClaudeHarness } from "../src/harness.ts";
import { claudeUpdate } from "../src/updates.ts";

const instructions = "https://example.invalid/install";
const tool = async (name: string) => name;
const native = join(homedir(), ".local", "bin", "claude.exe");

function settings() {
  const root = mkdtempSync(join(tmpdir(), "claude-update-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  vi.stubEnv("CLAUDE_CONFIG_DIR", root);
  vi.stubEnv("ProgramFiles", root);
  return join(root, "settings.json");
}
afterEach(() => { vi.unstubAllEnvs(); });

it("reads only the version without querying authentication or starting a conversation", async () => {
  const log = settings() + ".log";
  const script = "require('fs').appendFileSync(process.argv[1], process.argv[2]); console.log('2.1.346 (Claude Code)')";
  const harness = new ClaudeHarness({ log() {} }, { executable: process.execPath, extraArgs: ["-e", script, "--", log] });
  onTestFinished(() => harness.dispose());
  const update = await harness.updates.probe(tool);
  expect(update).toMatchObject({ version: "2.1.346", action: { command: ["claude", "update"] } });
  expect(update?.source).toBeUndefined();
  expect(readFileSync(log, "utf8")).toBe("--version");
});

it("selects the native channel without requiring npm and follows the npm tag for npm installs", async () => {
  const file = settings();
  const latest = await claudeUpdate(native, [], async () => undefined, instructions);
  expect(latest.source).toEqual({ kind: "text", url: "https://downloads.claude.ai/claude-code-releases/latest" });
  writeFileSync(file, '{"autoUpdatesChannel":"stable"}');
  expect((await claudeUpdate(native, [], tool, instructions)).source)
    .toEqual({ kind: "text", url: "https://downloads.claude.ai/claude-code-releases/stable" });
  const npm = "C:/prefix/node_modules/@anthropic-ai/claude-code/bin/claude.exe";
  expect((await claudeUpdate(npm, [], tool, instructions)).source)
    .toEqual({ kind: "npm", executable: "npm", package: "@anthropic-ai/claude-code", tag: "stable" });
  expect((await claudeUpdate(npm, [], async () => undefined, instructions)).source).toBeUndefined();
  expect((await claudeUpdate(native, ["--settings=other.json"], tool, instructions)).source).toBeUndefined();
  for (const invalid of ["{", '{"autoUpdatesChannel":"preview"}']) {
    writeFileSync(file, invalid);
    const unknown = await claudeUpdate(native, [], tool, instructions);
    expect(unknown.source).toBeUndefined();
    expect(unknown.action?.command).toEqual(["claude", "update"]);
  }
});

it("uses only WinGet for a WinGet installation and provides instructions if unavailable", async () => {
  const path = "C:/WinGet/Links/claude.exe";
  expect(await claudeUpdate(path, [], tool, instructions)).toMatchObject({
    route: "winget", source: { kind: "winget", executable: "winget", id: "Anthropic.ClaudeCode" },
    action: { command: ["winget", "upgrade", "--id", "Anthropic.ClaudeCode", "--exact", "--source", "winget"] },
  });
  const missing = await claudeUpdate(path, [], async () => undefined, instructions);
  expect(missing.source).toBeUndefined();
  expect(missing.action?.updateUrl).toBe(instructions);
});
