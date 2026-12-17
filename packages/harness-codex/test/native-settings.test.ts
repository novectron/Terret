import { join } from "node:path";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { expect, it, onTestFinished, vi } from "vitest";
import { writeExecutionRule } from "../src/execution-rules.ts";
import type { ConfigLayer } from "../src/generated/protocol.ts";
import { CodexHarness } from "../src/harness.ts";
import { FakeCodex } from "./fake-codex.ts";

function ruleFixture() {
  const root = mkdtempSync(join(tmpdir(), "terret-rules-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  mkdirSync(cwd);
  const codex = join(cwd, ".codex");
  const file = join(codex, "rules", "default.rules");
  const layers: ConfigLayer[] = [{ name: { type: "project", dotCodexFolder: codex }, version: "v", config: {}, disabledReason: null }];
  const edit = { scope: "project", file, version: "missing", key: "execution.allow", ruleAction: "add", value: '["git","status"]' } as const;
  return { root, cwd, codex, file, layers, edit, launch: { file: "unused", env: {} } };
}

it("checks the project's .codex ancestor before creating or replacing a rules file", async () => {
  const { root, cwd, codex, layers, edit, launch } = ruleFixture();
  const outside = join(root, "outside");
  mkdirSync(join(outside, "rules"), { recursive: true });
  symlinkSync(outside, codex, "junction");
  const validate = vi.fn(async () => {});
  await expect(writeExecutionRule(layers, edit, launch, root, cwd, validate)).rejects.toThrow("scope");
  expect(validate).not.toHaveBeenCalled();
  expect(existsSync(join(outside, "rules", "default.rules"))).toBe(false);
});

it("refuses to create rules when the reported checkout sits behind a junction", async () => {
  const { root, cwd, layers, edit, launch } = ruleFixture();
  const alias = join(root, "linked-checkout");
  symlinkSync(cwd, alias, "junction");
  const dotCodexFolder = join(alias, ".codex");
  const layer = { ...layers[0]!, name: { type: "project" as const, dotCodexFolder } };
  const validate = vi.fn(async () => {});
  await expect(writeExecutionRule([layer], { ...edit, file: join(dotCodexFolder, "rules", "default.rules") },
    launch, root, alias, validate)).rejects.toThrow("linked");
  expect(validate).not.toHaveBeenCalled();
  expect(existsSync(join(cwd, ".codex"))).toBe(false);
});

it("serializes saves to the same canonical rules file and refuses a stale edit", async () => {
  const { root, cwd, layers, edit, launch, file } = ruleFixture();
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const proceed = new Promise<void>(resolve => { release = resolve; });
  const validate = vi.fn(async () => { enter(); await proceed; });
  const first = writeExecutionRule(layers, edit, launch, root, cwd, validate);
  await entered;
  const second = writeExecutionRule(layers, { ...edit, value: '["git","diff"]' }, launch, root, cwd, validate);
  const conflict = expect(second).rejects.toThrow("rules file changed");
  release();
  await expect(first).resolves.toContain("Rule saved");
  await conflict;
  expect(validate).toHaveBeenCalledTimes(1);
  expect(readFileSync(file, "utf8")).toBe('prefix_rule(pattern = ["git","status"], decision = "allow")\n');
});

it("shows scoped values and writes only the selected file at the version the person saw", async () => {
  const cwd = "C:/work", user = { type: "user", file: "C:/fake/config.toml", profile: null };
  const project = { type: "project", dotCodexFolder: cwd + "/.codex" };
  let stale = false;
  const fake = new FakeCodex().on("config/read", () => ({
    origins: { model: { name: project, version: "p" } }, layers: [
      { name: user, version: "u", config: { model: "first", api_key: "hidden" }, disabledReason: null },
      { name: project, version: "p", config: { model: "second" }, disabledReason: null },
    ],
  })).on("config/value/write", p => {
    if (!p.keyPath) throw Object.assign(new Error("missing keyPath"), { code: -32602 });
    if (stale) throw new Error("expectedVersion conflict");
    return { status: "ok", version: "new", filePath: p.filePath, overriddenMetadata: null };
  });
  const cli = new CodexHarness({ log() {} }, { connector: fake.connector });
  onTestFinished(() => cli.dispose());
  const layers = await cli.configuration.layers(cwd);
  expect(fake.calls("config/read")).toEqual([{ cwd, includeLayers: true }]);
  expect(layers[0]).toMatchObject({ scope: "user", file: user.file, values: { model: "first" }, overridden: { model: layers[1]!.label } });
  expect(layers[0]!.values).not.toHaveProperty("api_key");
  const file = join(project.dotCodexFolder, "config.toml");
  expect(layers[1]).toMatchObject({ scope: "project", file, version: undefined, overridden: {} });
  const edit = { key: "model", scope: "user", file: user.file, version: "u", value: "third" } as const;
  await cli.configuration.write(cwd, edit);
  expect(fake.calls("config/value/write").at(-1)).toEqual({
    filePath: user.file, expectedVersion: "u", mergeStrategy: "replace", keyPath: "model", value: "third",
  });
  stale = true;
  await expect(cli.configuration.write(cwd, edit)).rejects.toThrow("settings file changed");
  await expect(cli.configuration.write(cwd, { ...edit, file: "C:/fake/auth.json" })).rejects.toThrow();
  await expect(cli.configuration.write(cwd, { ...edit, scope: "project", file, version: "p" })).rejects.toThrow("writable user config");
  expect(fake.calls("config/value/write")).toHaveLength(2);
});
