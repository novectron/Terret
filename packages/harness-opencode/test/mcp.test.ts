import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openCodeMcp } from "../src/mcp.ts";

it("preserves JSONC, disambiguates files and refuses stale edits", async () => {
  const root = mkdtempSync(join(tmpdir(), "mcp-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "opencode.jsonc");
  writeFileSync(file, '{\n// local\n"mcp":{"servers":{"one":{"type":"local","command":["a",],},},},\n}');
  writeFileSync(join(root, "opencode.json"), "{}");
  const provider = openCodeMcp(root);
  const read = () => provider.mcpConfig!(root, root);
  const add = { action: "save", name: "two", scope: "project", transport: { type: "http", url: "https://example.invalid/service" } } as const;
  expect((await read()).addTargets).toHaveLength(2);
  await expect(provider.changeMcp!(add, root, root)).rejects.toThrow(/Choose/);
  await provider.changeMcp!({ ...add, layerFile: file }, root, root);
  const row = (await read()).rows.find(r => r.name === "two")!;
  expect(row.endpoint).toBe("https://example.invalid");
  const source = readFileSync(file, "utf8");
  expect(source).toContain("// local");
  writeFileSync(file, source + "\n");
  await expect(provider.changeMcp!({ ...add, layerFile: file, version: row.version }, root, root)).rejects.toThrow(/changed/);
  writeFileSync(file, '{"mcp":{"servers":{,}}}');
  await expect(provider.changeMcp!({ ...add, layerFile: file }, root, root)).rejects.toThrow(/parse/);
  expect(readFileSync(file, "utf8")).toBe('{"mcp":{"servers":{,}}}');
});
