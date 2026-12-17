import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as executables from "@terret/platform";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { resolveClaude } from "../../../packages/harness-claude/src/resolve.ts";
import { CodexHarness } from "../../../packages/harness-codex/src/harness.ts";
import { resolveCodex } from "../../../packages/harness-codex/src/resolve.ts";
import { defaultSettings } from "@terret/protocol";
import { Store } from "@terret/store";
import { expect, it, onTestFinished, vi } from "vitest";
import { SettingsService } from "../src/settings.ts";

it.each(["claude", "codex"] as const)("accepts the %s npm shim and resolves its native launch", id => {
  const prefix = mkdtempSync(join(tmpdir(), "terret-shim-"));
  const store = Store.open(":memory:");
  onTestFinished(() => { store.close(); rmSync(prefix, { recursive: true, force: true }); vi.restoreAllMocks(); });
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  const shim = join(prefix, id + ".cmd");
  writeFileSync(shim, "");
  const pkg = join(prefix, "node_modules", id === "claude" ? "@anthropic-ai" : "@openai", id === "claude" ? "claude-code" : "codex");
  const triple = process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  const native = id === "claude" ? join(pkg, "bin", "claude.exe") : join(pkg, "vendor", triple, "bin", "codex.exe");
  const trustedFile = executables.trustedFile;
  vi.spyOn(executables, "trustedFile").mockImplementation(path => path === native || trustedFile(path));
  const ctx = { log() {} };
  const adapter = id === "claude" ? new ClaudeHarness(ctx) : new CodexHarness(ctx);
  const saved = new SettingsService(store, [adapter]).update({ agents: { [id]: { executable: shim } } }).agents[id]!.executable;
  expect(saved).toBe(shim);
  if (id === "claude") expect(resolveClaude(saved)).toBe(native);
  else expect(resolveCodex(saved)).toEqual({ file: native, env: { CODEX_MANAGED_BY_NPM: "1", CODEX_MANAGED_PACKAGE_ROOT: pkg } });
});

it("persists onboarding choices across reloads", () => {
  const store = Store.open(":memory:");
  try {
    const settings = new SettingsService(store);
    expect(settings.get()).toEqual(defaultSettings());
    settings.update({ profile: { name: "Sam" }, integrations: { enabled: false, syncConversations: true }, checkpoints: { retentionDays: 7 } });
    settings.update({ onboarding: { completed: true }, server: { continueAfterRestart: true }, appearance: { dynamic: true },
      updates: { app: "off", harnesses: { demo: "off" } } });
    expect(new SettingsService(store).get()).toEqual(settings.get());
    expect(settings.get()).toMatchObject({ onboarding: { completed: true }, server: { continueAfterRestart: true }, appearance: { dynamic: true } });
  } finally {
    store.close();
  }
});

it("keeps onboarding incomplete if writing to the store fails", () => {
  const store = Store.open(":memory:");
  try {
    const settings = new SettingsService(store);
    vi.spyOn(store, "setJson").mockImplementationOnce(() => { throw new Error("Write failed"); });
    const finish = () => settings.update({ onboarding: { completed: true } });
    expect(finish).toThrow("Write failed");
    expect(settings.get().onboarding.completed).toBe(false);
    expect(finish().onboarding.completed).toBe(true);
  } finally {
    store.close();
  }
});

it("persists composer editor choices without changing the file editor selection", () => {
  const store = Store.open(":memory:");
  try {
    const settings = new SettingsService(store);
    settings.update({ editor: { preferred: "VS Code", executable: "" } });
    settings.update({ editor: { vim: true, external: "preferred" } });
    expect(new SettingsService(store).get().editor).toEqual({ preferred: "VS Code", executable: "", vim: true, external: "preferred" });
  } finally { store.close(); }
});
