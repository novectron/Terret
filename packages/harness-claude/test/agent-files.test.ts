import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { claudeAgentRows, readAgent, saveAgent } from "../src/agent-files.ts";

const definition = "---\r\nname: auditor\r\ndescription: Inspect fixtures\r\nfuture:\r\n  - nested: true # keep\r\n---\r\nOld body\r\n";
function setup() {
  const project = mkdtempSync(join(tmpdir(), "terret-agent-file-"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(project, "user"));
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(project, { recursive: true, force: true }); });
  return project;
}

it("maps CLI identities onto scoped Markdown files and leaves plugin and built-in rows read-only", () => {
  const project = setup();
  saveAgent("user", project, "custom.md", "missing", definition);
  saveAgent("project", project, "override.md", "missing", definition);
  const rows = claudeAgentRows([
    { name: "auditor", id: "auditor", scope: "CLI", description: "Inspects files" },
    { name: "Explore", id: "Explore", scope: "Built-in" },
    { name: "tools:review", id: "tools:review", scope: "Plugin" },
  ], project);
  expect(rows).toMatchObject([
    { name: "auditor", scope: "user", agentFile: "custom.md", description: "Inspects files" },
    { name: "auditor", scope: "project", agentFile: "override.md" },
    { name: "Explore", scope: "Built-in" }, { name: "tools:review", scope: "Plugin" },
  ]);
  expect(rows.slice(2).every(r => !r.agentFile && !r.file)).toBe(true);
});

it("atomically replaces an agent, preserves unknown YAML, and refuses stale updates and deletes", () => {
  const project = setup(), file = join(project, ".claude", "agents", "custom.md");
  const save = (version: string, text: string | null) => saveAgent("project", project, "custom.md", version, text);
  save("missing", definition);
  expect(() => save("missing", definition)).toThrow("changed");
  const first = readAgent("project", project, "custom.md");
  const identity = statSync(file, { bigint: true }).ino;
  save(first.version, first.text.replace("Old body", "New body"));
  expect(statSync(file, { bigint: true }).ino).not.toBe(identity);
  expect(readFileSync(file, "utf8")).toBe(definition.replace("Old body", "New body"));
  expect(() => save(first.version, definition)).toThrow("changed");
  expect(() => save(first.version, null)).toThrow("changed");
  save(readAgent("project", project, "custom.md").version, null);
  expect(readdirSync(join(project, ".claude", "agents"))).toEqual([]);
});

it("limits writes to regular Markdown files in the selected scope", () => {
  const project = setup(), dir = join(project, ".claude", "agents");
  for (const name of ["../settings.json", "../else.md", "NUL.md", "x.md:stream.md"]) {
    expect(() => saveAgent("project", project, name, "missing", definition)).toThrow("filename");
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(project, "other.md"), definition);
  linkSync(join(project, "other.md"), join(dir, "linked.md"));
  expect(() => readAgent("project", project, "linked.md")).toThrow("regular");
});
