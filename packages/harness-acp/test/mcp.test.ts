import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { acpMcp } from "../src/mcp.ts";

it("requires an existing compatible file and preserves unrelated entries", async () => {
  const root = mkdtempSync(join(tmpdir(), "acp-mcp-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "settings.json");
  const provider = acpMcp(() => [{ file, scope: "user", required: true }], "serverUrl");
  await expect(provider.mcpConfig!(root)).rejects.toThrow(/Unsupported/);
  writeFileSync(file, JSON.stringify({ mcpServers: { other: { custom: true }, remote: { disabled: true, url: "https://example.invalid" } } }));
  const inventory = await provider.mcpConfig!(root);
  expect(inventory.rows[0]!.editable).toBe(false);
  await provider.changeMcp!({ action: "save", scope: "user", name: "remote", version: inventory.rows[1]!.version,
    transport: { type: "http", url: "https://example.invalid/new" } }, root);
  expect(JSON.parse(readFileSync(file, "utf8")).mcpServers).toEqual({
    other: { custom: true }, remote: { disabled: true, url: "https://example.invalid/new" },
  });
});
