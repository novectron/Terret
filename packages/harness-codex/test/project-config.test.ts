import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readVersionedText } from "@terret/harness-api";
import { expect, it, onTestFinished } from "vitest";
import { editProjectConfig } from "../src/project-config.ts";

it("edits an explicit project table while retaining comments and unrelated values", () => {
  const dir = mkdtempSync(join(tmpdir(), "terret-codex-toml-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "config.toml");
  const input = [
    '# user notes', 'notes = """', '[mcp_servers.example]', '# inside the string', '"""', '',
    '[mcp_servers."example"] # header notes', 'url = "https://example.test/mcp" # keep', 'future = ["a", "b"]',
    '[mcp_servers.example.http_headers]', 'Authorization = "fixture#value"', '', '[memories]', 'use_memories = true', '',
  ].join("\n");
  writeFileSync(file, input);
  const version = readVersionedText(file).version;
  editProjectConfig(file, version, "mcp_servers.example", { url: "https://other.test/mcp" }, true);
  const saved = readFileSync(file, "utf8");
  expect(saved).toBe(input.replace("https://example.test/mcp", "https://other.test/mcp"));
  expect(() => editProjectConfig(file, version, "mcp_servers.example", null, true)).toThrow("changed");
  editProjectConfig(file, readVersionedText(file).version, "mcp_servers.example", null, true);
  const after = readFileSync(file, "utf8");
  expect(after).toContain('# user notes\nnotes = """\n[mcp_servers.example]\n# inside the string\n"""');
  expect(after).toContain("# header notes\n# keep");
  expect(after).toContain("[memories]\nuse_memories = true");
  expect(after).not.toContain("fixture#value");
});
