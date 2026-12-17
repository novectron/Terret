import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, resolveSettings } from "@anthropic-ai/claude-agent-sdk";
import { expect, it, onTestFinished, vi } from "vitest";
import { ClaudeHarness } from "../src/harness.ts";
import { FakeQuery } from "./fake-query.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

it.each([
  [["--permission-mode", "acceptEdits"]], [["--permission-mode=acceptEdits"]],
  [["--dangerously-skip-permissions"]], [["--allow-dangerously-skip-permissions"]],
])("leaves inherited permissions to the CLI with launch arguments %j", async extraArgs => {
  const { cwd, harness } = catalogFixture(true);
  writeFileSync(join(cwd, ".claude/settings.local.json"), '{"permissions":{"defaultMode":"default"}}');
  harness.configureCli({ extraArgs });
  expect(await harness.readDefaultMode(cwd)).toBeUndefined();
  harness.configureCli({ extraArgs: ["--verbose"] });
  expect(await harness.readDefaultMode(cwd)).toBe("default");
});

it("leaves inherited permissions to the CLI when managed settings require a policy helper", async () => {
  const { cwd, harness } = catalogFixture(true);
  const settings = await resolveSettings({ cwd });
  const policyHelper = { path: join(cwd, "managed-helper") };
  vi.mocked(resolveSettings).mockResolvedValueOnce({ ...settings, effective: { ...settings.effective, policyHelper },
    sources: [...settings.sources, { source: "managed", settings: { policyHelper } }] });
  expect(await harness.readDefaultMode(cwd)).toBeUndefined();
});

function catalogFixture(silent: boolean) {
  const cwd = mkdtempSync(join(tmpdir(), "catalog-permission-"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(cwd, "user"));
  mkdirSync(join(cwd, ".claude"));
  writeFileSync(join(cwd, ".claude/settings.local.json"), '{"permissions":{"defaultMode":"dontAsk"}}');
  const inputs: FakeQuery[] = [];
  vi.mocked(query).mockImplementation(({ prompt, options }) => {
    const cli = new FakeQuery(prompt as ConstructorParameters<typeof FakeQuery>[0], options!, []);
    inputs.push(cli);
    if (!silent) cli.emit({ type: "system", subtype: "init", permissionMode: "default" });
    return Object.assign(cli, { initializationResult: async () => ({ models: [], commands: [] }) }) as never;
  });
  const harness = new ClaudeHarness({ log() {} }, { executable: process.execPath });
  onTestFinished(async () => {
    inputs.forEach(cli => cli.close());
    await harness.dispose();
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  });
  return { harness, cwd, inputs };
}

it("catalog discovery never delivers a startup message capable of triggering managed hooks", async () => {
  const { harness, cwd, inputs } = catalogFixture(false);
  await harness.catalog(cwd);
  expect(inputs.flatMap(cli => cli.inputs)).toEqual([]);
});

it("returns a ready catalog when the CLI never emits system/init", async () => {
  const { harness, cwd } = catalogFixture(true);
  const catalog = vi.fn();
  void harness.catalog(cwd).then(catalog);
  await vi.waitFor(() => expect(catalog).toHaveBeenCalledWith(expect.objectContaining({ models: [] })));
});

it("reads each project's filtered settings without a CLI, and returns unknown for an absent or unreadable mode", async () => {
  const { harness, cwd, inputs } = catalogFixture(true);
  expect(await harness.readDefaultMode(cwd)).toBe("dontAsk");
  const other = join(cwd, "other");
  mkdirSync(join(other, ".claude"), { recursive: true });
  expect(await harness.readDefaultMode(other)).toBeUndefined();
  writeFileSync(join(other, ".claude/settings.json"), '{"permissions":{"defaultMode":"acceptEdits"}}');
  expect(await harness.readDefaultMode(other)).toBeUndefined();
  writeFileSync(join(other, ".claude/settings.local.json"), '{"permissions":{"defaultMode":"acceptEdits"}}');
  expect(await harness.readDefaultMode(other)).toBe("acceptEdits");
  vi.mocked(resolveSettings).mockRejectedValueOnce(new Error("Settings unreadable"));
  expect(await harness.readDefaultMode(other)).toBeUndefined();
  expect(inputs).toHaveLength(0);
});
