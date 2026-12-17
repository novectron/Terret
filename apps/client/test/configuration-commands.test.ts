import { buildInput, harnessInfo, harnessPresentation } from "./harness-fixture.ts";
import { expect, it } from "vitest";
import { composerCommandPlan } from "../src/renderer/shell/composer-commands.ts";

function configurationCommand(draft: Parameters<typeof composerCommandPlan>[0], harness: string) {
  const { action } = composerCommandPlan(draft, { configuration: harnessPresentation(harness).configurationCommands, native: [], host: [], reuse: [], compact: false });
  return action.kind === "configuration" ? action.section : undefined;
}
import { appendMcpResource, editDraftText, emptyDraft } from "../src/renderer/shell/composer-input.ts";

it("opens native configuration commands without capturing literal prompts", () => {
  expect(configurationCommand(editDraftText(emptyDraft, "/hooks"), "codex")).toBe("hooks");
  expect(configurationCommand(editDraftText(emptyDraft, "/mcp verbose"), "claude")).toBe("mcp");
  expect(configurationCommand(editDraftText(emptyDraft, "/hooks", "literal"), "claude")).toBeUndefined();
  expect(configurationCommand(editDraftText(emptyDraft, "/mcp plain text"), "codex")).toBeUndefined();
  expect(harnessPresentation("claude").configurationCommands!.map(command => command.name)).not.toContain("presets");
  expect(harnessPresentation("codex").configurationCommands!.map(command => command.name)).not.toContain("apps");
});

it.each(["claude", "codex"])("sends /init through the ordinary %s composer input", harness => {
  const draft = editDraftText(emptyDraft, "/init");
  expect(configurationCommand(draft, harness)).toBeUndefined();
  const input = buildInput(draft, harness)!;
  expect(input).toEqual([{ type: "text", text: "/init" }]);
});

it("shows the resource picker only for the CLI with a catalog", () => {
  expect(harnessInfo.claude!.capabilities.mcpResourceCatalog).toBeFalsy();
  expect(harnessInfo.codex!.capabilities.mcpResourceCatalog).toBe(true);
});

it("appends an MCP resource name and its server reference to the draft", () => {
  const draft = appendMcpResource(editDraftText(emptyDraft, "Summarize this"), "docs", "Release notes");
  expect(buildInput(draft, "codex")).toEqual([
    { type: "text", text: 'Summarize this\n\nMCP resource "Release notes" from server "docs"' },
  ]);
});
