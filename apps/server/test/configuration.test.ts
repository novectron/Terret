import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { readInstruction, saveInstruction } from "../src/instruction-files.ts";
import { instructionFiles as claudeInstructions } from "../../../packages/harness-claude/src/instruction-files.ts";
import { instructionFiles as codexInstructions } from "../../../packages/harness-codex/src/instruction-files.ts";

function instructionFiles({ harness, cwd, home }: { harness: string; cwd: string; home?: string }, loaded?: import("@terret/protocol").InstructionSource[]) {
  return harness === "claude" ? claudeInstructions(cwd, home, loaded) : codexInstructions(cwd, home, loaded);
}
import { readAgent, saveAgent } from "../../../packages/harness-claude/src/agent-files.ts";
import { readAgent as readCodexAgent, saveAgent as saveCodexAgent } from "../../../packages/harness-codex/src/agent-files.ts";
import { editSettingsFile, readSettingsFile } from "@terret/harness-api";

function folder() {
  const path = mkdtempSync(join(tmpdir(), "configuration-"));
  onTestFinished(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

it("shows the native instruction chain in order, including nested overrides and read-only imports", async () => {
  const root = folder(), cwd = join(root, "project"), home = join(root, "home");
  mkdirSync(cwd); mkdirSync(home);
  const baseline = join(root, "AGENTS.md"), override = join(cwd, "AGENTS.override.md");
  writeFileSync(baseline, "base");
  writeFileSync(override, "effective instruction");
  const files = await instructionFiles({ cwd, home, harness: "codex" }, [{ path: baseline }, { path: override }]);
  expect(files).toMatchObject([
    { path: baseline, loaded: true, contents: "inventory-only" },
    { path: override, id: "project", loaded: true, edit: { create: "file" } },
    { path: join(home, "AGENTS.md"), loaded: false },
  ]);
  const imported = files[0]!;
  expect(() => readInstruction(files, imported.id)).toThrow("provenance");
  expect(() => saveInstruction(files, imported.id, { version: null, text: "overwrite" })).toThrow("provenance");
  expect(readInstruction(files, "project").text).toBe("effective instruction");
});

it("keeps CLI-reported settings imports and missing instructions as provenance only", async () => {
  const cwd = folder(), settings = join(cwd, ".mcp.json"), importing = join(cwd, "CLAUDE.md"), gone = join(cwd, "gone.md");
  writeFileSync(settings, '{"secret":"hidden"}');
  const files = await instructionFiles({ cwd, home: join(cwd, ".claude"), harness: "claude" },
    [{ path: settings, importedBy: importing }, { path: gone, importedBy: importing }]);
  expect(files.slice(0, 2)).toMatchObject([
    { path: settings, contents: "inventory-only", loaded: true, importedBy: importing },
    { path: gone, contents: "unavailable", loaded: true, importedBy: importing },
  ]);
  for (const file of files.slice(0, 2)) {
    expect(() => readInstruction(files, file.id)).toThrow("provenance");
    expect(() => saveInstruction(files, file.id, { version: null, text: "replacement" })).toThrow("provenance");
  }
  expect(readFileSync(settings, "utf8")).toBe('{"secret":"hidden"}');
});

it("keeps imported skill and agent definitions with hooks out of the instruction editor", async () => {
  const cwd = folder(), home = join(cwd, "home");
  const skill = join(cwd, ".claude", "skills", "fixture", "SKILL.md");
  const agent = join(cwd, ".claude", "agents", "fixture.md");
  const userAgent = join(home, "agents", "fixture.md");
  const instructions = join(cwd, ".claude", "rule.md");
  const header = '---\nname: fixture\n"hooks": { Stop: [{ hooks: [{ type: command, command: "echo fixture" }] }] }\n---\n';
  mkdirSync(join(cwd, ".claude", "skills", "fixture"), { recursive: true });
  mkdirSync(join(cwd, ".claude", "agents"));
  mkdirSync(join(home, "agents"), { recursive: true });
  for (const path of [skill, agent, userAgent]) writeFileSync(path, header + "Definition");
  writeFileSync(instructions, "---\npaths: src/**\n---\nInstructions");
  const files = await instructionFiles({ cwd, home, harness: "claude" },
    [skill, agent, userAgent, instructions].map(path => ({ path, importedBy: join(cwd, "CLAUDE.md") })));
  for (const file of files.slice(0, 3)) {
    expect(file).toMatchObject({ contents: "inventory-only", loaded: true });
    expect(() => readInstruction(files, file.id)).toThrow("provenance");
    expect(() => saveInstruction(files, file.id, { text: "Replacement", version: null })).toThrow("provenance");
  }
  expect(readInstruction(files, files[3]!.id).text).toContain("Instructions");
});

it("refuses settings and role reads and writes through a junction above the checkout or CLI home", () => {
  const root = folder(), destination = join(root, "destination"), alias = join(root, "junction");
  const project = join(destination, "checkout"), config = join(project, ".claude", "settings.json");
  mkdirSync(join(project, ".claude"), { recursive: true });
  writeFileSync(config, '{"kept":true}');
  const version = readSettingsFile(config).version;
  const aliasProject = join(alias, "checkout"), aliasConfig = join(aliasProject, ".claude", "settings.json");
  symlinkSync(destination, alias, "junction");
  expect(() => readSettingsFile(aliasConfig)).toThrow("linked");
  expect(() => editSettingsFile(aliasConfig, version, ["kept"], false)).toThrow("linked");
  expect(() => readAgent("project", aliasProject, "fixture.md")).toThrow("linked");
  expect(() => saveCodexAgent("user", undefined, "fixture.toml", "missing", "text", aliasProject)).toThrow("linked");
  expect(readFileSync(config, "utf8")).toBe('{"kept":true}');
});

it.each([
  { position: "without a parser position", token: "PRIVATE_FIXTURE_TOKEN", location: "" },
  { position: "with a parser position", token: '"PRIVATE_FIXTURE_TOKEN",', location: " at line 4" },
])("reports malformed settings $position without credential text", ({ token, location }) => {
  const file = join(folder(), "settings.json");
  writeFileSync(file, '{\n  "name": "fixture",\n  "token": ' + token + '\n}\n');
  expect(() => readSettingsFile(file)).toThrow(new Error("Cannot parse settings JSON in " + file + location + "."));
});

it("version-checks standalone Codex roles and keeps author comments and unknown keys", () => {
  const cwd = folder();
  const filename = "reviewer.toml";
  const fields = '# kept\nname = "reviewer"\ndescription = "Review changes"\ndeveloper_instructions = "Read the diff"\nunknown_future_key = "kept"\n';
  saveCodexAgent("project", cwd, filename, "missing", fields);
  const revision = readCodexAgent("project", cwd, filename);
  expect(revision.text).toBe(fields);
  saveCodexAgent("project", cwd, filename, revision.version, fields.replace("Read the diff", "Review the diff"));
  expect(() => saveCodexAgent("project", cwd, filename, revision.version, fields)).toThrow("changed");
  expect(readCodexAgent("project", cwd, filename).text).toContain('unknown_future_key = "kept"');
});
