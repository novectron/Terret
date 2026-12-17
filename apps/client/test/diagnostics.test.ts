import { APP_VERSION, HarnessProbe } from "@terret/protocol";
import { expect, it } from "vitest";
import { diagnosticRows, diagnosticsText } from "../src/renderer/shell/diagnostics.ts";

const paths = { dataDir: "D:\\Terret\\data", homeDir: "C:\\Users\\Alice" };
const harnesses = [{ id: "claude", displayName: "Claude Code" }, { id: "codex", displayName: "Codex" }];
const installed = HarnessProbe.parse({
  installed: true, version: "2.1.3", path: "c:/USERS/alice/bin/claude.exe",
  team: { capable: false, reason: "private reason" },
  auth: { state: "signed-in", account: "private account", detail: "secret token" }, error: "private transcript",
});

it("abbreviates home on screen and copies only support facts as plain text", () => {
  const probes = { claude: installed, codex: { ...installed, version: "0.99.0-alpha.3", versionStatus: "newer-than-tested" as const, testedVersions: { minimum: "0.98.0", latest: "0.98.0" }, path: "C:\\Users\\Alice2\\codex.exe" } };
  expect(diagnosticRows(paths, harnesses, probes)[1]).toEqual(["Claude Code", "2.1.3 · ~/bin/claude.exe"]);
  expect(diagnosticsText(paths, harnesses, probes)).toBe([
    "Terret: " + APP_VERSION,
    "Claude Code: 2.1.3 · ~/bin/claude.exe",
    "Codex: 0.99.0-alpha.3 · Newer than tested (last tested 0.98.0) · C:\\Users\\Alice2\\codex.exe",
    "Data folder: D:\\Terret\\data",
  ].join("\n"));
});

it("omits arbitrary version output, invalid paths and errors from missing binaries", () => {
  const probes = {
    codex: { ...installed, version: "1.0.0\nBearer private", versionStatus: "newer-than-tested" as const, testedVersions: { minimum: "0.98.0", latest: "not a public version" }, path: "C:\\bin\nprivate" },
    claude: { ...installed, installed: false },
  };
  expect(diagnosticsText({ ...paths, dataDir: paths.homeDir }, harnesses, probes)).toBe([
    "Terret: " + APP_VERSION, "Claude Code: Not installed", "Codex: Version unavailable · Unavailable", "Data folder: ~",
  ].join("\n"));
});

it("reports unavailable probes truthfully with and without a server", () => {
  expect(diagnosticsText(paths, harnesses, {})).toContain("Claude Code: Unavailable\nCodex: Unavailable\n");
  expect(diagnosticsText(paths, harnesses)).toContain("Claude Code: Unavailable (server offline)\nCodex: Unavailable (server offline)\n");
});
