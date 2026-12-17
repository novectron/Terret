import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { claudeSettingsFile } from "../../../packages/harness-claude/src/settings-files.ts";
import { editSettingsFile, readSettingsFile } from "@terret/harness-api";

function fixture(source: string) {
  const dir = mkdtempSync(join(tmpdir(), "mgr-claude-settings-")), file = join(dir, "settings.json");
  writeFileSync(file, source);
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, file };
}

it("rejects a project rule edit if its Claude configuration folder is a junction", () => {
  const { file, dir } = fixture('{"permissions":{"deny":["Write"]}}');
  const project = join(dir, "project");
  mkdirSync(project);
  symlinkSync(dir, join(project, ".claude"), "junction");
  const target = claudeSettingsFile("project", project);
  expect(() => editSettingsFile(target, readSettingsFile(file).version, ["permissions", "deny"], ["Bash"], project)).toThrow("scope");
  expect(readFileSync(file, "utf8")).toBe('{"permissions":{"deny":["Write"]}}');
});

it("atomically replaces just the chosen property, preserving unknown text, order, indentation and CRLF", () => {
  const source = '{\r\n\t"12": 9007199254740993123,\r\n\t"0": [ 1, {"x": "},]"} ],\r\n\t"permissions": {\r\n\t\t"allow": ["Read"],\r\n\t\t"extra": 1.00\r\n\t}\r\n}\r\n';
  const { file, dir } = fixture(source);
  const original = statSync(file, { bigint: true }).ino;
  editSettingsFile(file, readSettingsFile(file).version, ["permissions", "deny"], ["Write"]);
  expect(statSync(file, { bigint: true }).ino).not.toBe(original);
  expect(readFileSync(file, "utf8")).toBe(source.replace('"extra": 1.00', '"extra": 1.00,\r\n\t\t"deny": [\r\n\t\t\t"Write"\r\n\t\t]'));
  expect(readdirSync(dir)).toEqual(["settings.json"]);
  expect(() => editSettingsFile(file, "old", ["model"], "haiku")).toThrow("changed");
});

it("reads and preserves one leading UTF-8 BOM", () => {
  const source = '\uFEFF{"model":"old"}\r\n';
  const { file } = fixture(source);
  const { version, data } = readSettingsFile(file);
  expect(data.model).toBe("old");
  editSettingsFile(file, version, ["model"], "new");
  expect(readFileSync(file)).toEqual(Buffer.from(source.replace("old", "new")));
  writeFileSync(file, "\uFEFF" + source);
  expect(() => readSettingsFile(file)).toThrow("Cannot parse");
});

it("refuses malformed files and invalid parent properties without rewriting them", () => {
  const { file } = fixture('{"permissions":');
  expect(() => editSettingsFile(file, "missing", ["model"], "haiku")).toThrow("Cannot parse");
  expect(readFileSync(file, "utf8")).toBe('{"permissions":');
  writeFileSync(file, '{"permissions":false}');
  expect(() => editSettingsFile(file, readSettingsFile(file).version, ["permissions", "deny"], ["Read"])).toThrow("parent");
  expect(readFileSync(file, "utf8")).toBe('{"permissions":false}');
});

it("creates nested properties in compact files and refuses ambiguous duplicate keys", () => {
  const { file } = fixture('{}\n');
  editSettingsFile(file, readSettingsFile(file).version, ["permissions", "allow"], ["Read"]);
  expect(readFileSync(file, "utf8")).toBe('{"permissions":{"allow":["Read"]}}\n');
  editSettingsFile(file, readSettingsFile(file).version, ["permissions"], undefined);
  expect(readFileSync(file, "utf8")).toBe('{}\n');
  writeFileSync(file, '{"model":"first","model":"second"}');
  expect(() => editSettingsFile(file, readSettingsFile(file).version, ["model"], "new")).toThrow("twice");
});
