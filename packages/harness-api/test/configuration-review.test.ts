import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { hookExecutable } from "../src/configuration-review.ts";
import { readSettingsFile } from "../src/settings-json.ts";

it.each([
  { source: '{\n  "setting" 1\n}', suffix: " at line 2." },
  { source: '{\n  "setting": PRIVATE_FIXTURE_TOKEN\n}', suffix: "." },
])("reports only sanitized settings JSON location details", ({ source, suffix }) => {
  const folder = mkdtempSync(join(tmpdir(), "settings-json-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, "settings.json");
  writeFileSync(file, source);
  expect(() => readSettingsFile(file)).toThrow(new Error("Cannot parse settings JSON in " + file + suffix));
});

function settingsFile(source: string) {
  const folder = mkdtempSync(join(tmpdir(), "settings-json-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, "settings.json");
  writeFileSync(file, source);
  return file;
}

it("strips comments but still rejects an unterminated block comment", () => {
  expect(readSettingsFile(settingsFile('{ // note\n  "a": /* x */ "/* not a comment */"\n}')).data)
    .toEqual({ a: "/* not a comment */" });
  expect(() => readSettingsFile(settingsFile('{ "a": 1 } /* open'))).toThrow("Cannot parse settings JSON");
});

it.each([
  { name: "string", source: '{ "a": "' + '\\"'.repeat(200_000) },
  { name: "block comment", source: "{ /*" + "a/*".repeat(200_000) },
])("rejects a large unterminated $name in linear time", ({ source }) => {
  const file = settingsFile(source);
  const started = performance.now();
  expect(() => readSettingsFile(file)).toThrow("Cannot parse settings JSON");
  // A rescan from every later quote or "/*" took about 20 seconds here.
  expect(performance.now() - started).toBeLessThan(1000);
});

describe("hookExecutable", () => {
  it("shows only the program's file name", () => {
    expect(hookExecutable("node hook.js --token abc")).toBe("node");
    expect(hookExecutable('"C:\\Program Files\\nodejs\\node.exe" hook.js')).toBe("node.exe");
    expect(hookExecutable('"C:\\Tools\\My Tool.exe" run')).toBe("My Tool.exe");
  });

  it("hides quoted data and names that are not programs", () => {
    expect(hookExecutable("'Jane Doe' | Out-String")).toBe("Command hook");
    expect(hookExecutable('"Jane Doe" | Out-String')).toBe("Command hook");
    expect(hookExecutable('"C:\\Tools\\Jane Doe" run')).toBe("Command hook");
    expect(hookExecutable("TOKEN=abc node hook.js")).toBe("Command hook");
    expect(hookExecutable("https://user:pass@example.com")).toBe("Command hook");
  });
});
