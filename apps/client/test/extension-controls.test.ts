import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ExtensionRow } from "@terret/protocol";
import { ExtensionEntry } from "../src/renderer/shell/ExtensionEntry.tsx";

describe("native extension actions", () => {
  const row = { id: "fixture", name: "Fixture", source: "Acme", sourceFingerprint: "1".repeat(64), scope: "user" };
  function render(props: Partial<Parameters<typeof ExtensionEntry>[0]> & { row: ExtensionRow }) {
    return renderToStaticMarkup(createElement(ExtensionEntry, { userPreferences: true, kind: "plugins", busy: false,
      confirming: false, confirm: vi.fn(), change: vi.fn(), edit: vi.fn(), open: vi.fn(), ...props }));
  }
  it("hides unprobed writes and asks for the plugin and source before installation", () => {
    expect(render({ row: { ...row, enabled: true } })).not.toContain("<button");
    expect(render({ row: { ...row, enabled: false, toggle: true } })).toContain(">Enable<");
    expect(render({ row: { ...row, install: true } })).not.toContain("Confirm install");
    const confirmation = render({ row: { ...row, install: true }, confirming: true });
    expect(confirmation).toContain("Install Fixture from Acme?");
    expect(confirmation).toContain("Confirm install");
  });
  it.each(["claude", "codex"] as const)("shows the project folder and keeps the %s agent path in its tooltip", harness => {
    const file = "C:/Atlas/" + harness + "/reviewer.md";
    const html = render({ kind: "agents", projectName: "Atlas", row: { ...row, scope: "project", file } });
    expect(html).toContain("Project · Atlas");
    expect(html.split(file)).toHaveLength(2);
    expect(html).toContain(`title="${file}"`);
  });
  it("shows editing only for the current harness's file-backed agents", () => {
    expect(render({ kind: "agents", userPreferences: false, row })).not.toContain("<button");
    expect(render({ kind: "agents", userPreferences: false, row: { ...row, file: "x.md", agentFile: "x.md" } })).toContain(">Edit<");
    const role = render({ kind: "agents", row: { ...row, file: "x.toml" } });
    expect(role).toContain("Open file");
    expect(role).not.toContain(">Edit<");
  });
});
