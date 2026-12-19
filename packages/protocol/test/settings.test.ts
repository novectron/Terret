import { describe, expect, it } from "vitest";
import { CustomPalette, DEFAULT_ACCENT, PaletteColors, Settings, SettingsPatch, applySettingsPatch, defaultSettings, editDefaults, resolveDefaults } from "../src/index.ts";

describe("settings", () => {
  it("has defaults for everything", () => {
    expect(defaultSettings()).toEqual({
      updates: { app: "notify", harnesses: {} },
      modelFavorites: {},
      agents: {},
      acpAgents: {},
      profile: { name: "" },
      integrations: { enabled: true, projectMemory: "propose", chatAccess: "referenced", syncConversations: false, agentTeams: true, delegation: true, delegationChildren: null, delegationDepth: null },
      onboarding: { completed: false },
      server: { onLastClientDisconnect: "keep-running", continueAfterRestart: false },
      conversations: { autoTitle: true },
      checkpoints: { retentionDays: 30 },
      appearance: { theme: "system", dynamic: false, accent: DEFAULT_ACCENT, palette: "quartz", customPalettes: {},
        density: "regular", font: "noto-sans", replyFont: "noto-sans" },
      shortcuts: {},
      notifications: { enabled: true, sound: "system" },
    });
  });

  it("loads older profiles and keeps app and agent update preferences independent", () => {
    const { updates, ...older } = defaultSettings();
    expect(Settings.parse(older).updates).toEqual(updates);
    const first = applySettingsPatch(defaultSettings(), { updates: { app: "off", harnesses: { first: "off" } } });
    const next = applySettingsPatch(first, { updates: { harnesses: { second: "notify" } } });
    expect(next.updates).toEqual({ app: "off", harnesses: { first: "off", second: "notify" } });
    expect(SettingsPatch.safeParse({ updates: { app: "install" } }).success).toBe(false);
    expect(SettingsPatch.safeParse({ updates: { harnesses: { demo: "auto" } } }).success).toBe(false);
  });

  it("accepts whole retention days from one upward and preserves the choice across patches", () => {
    for (const retentionDays of [1, 90]) {
      const patch = SettingsPatch.parse({ checkpoints: { retentionDays } });
      const current = applySettingsPatch(defaultSettings(), patch);
      expect(current.checkpoints.retentionDays).toBe(retentionDays);
      expect(applySettingsPatch(current, { checkpoints: {}, profile: { name: "Sam" } }).checkpoints).toEqual(current.checkpoints);
    }
    for (const retentionDays of [0, -1, 1.5, "7"]) {
      const invalid = { ...defaultSettings(), checkpoints: { retentionDays } };
      expect(Settings.safeParse(invalid).success).toBe(false);
      expect(SettingsPatch.safeParse(invalid).success).toBe(false);
    }
  });

  it("preserves profile, integrations and onboarding when a patch omits their keys", () => {
    const choices = { profile: { name: "Sam" }, integrations: { enabled: false }, onboarding: { completed: true } };
    const current = applySettingsPatch(defaultSettings(), SettingsPatch.parse(choices));
    expect(current).toMatchObject(choices);
    expect(applySettingsPatch(current, SettingsPatch.parse({ notifications: { enabled: false } }))).toMatchObject(choices);
    const emptySections = SettingsPatch.parse({ profile: {}, integrations: {}, onboarding: {} });
    expect(applySettingsPatch(current, emptySections)).toEqual(current);
    expect(applySettingsPatch(current, { profile: { name: "" } })).toEqual({ ...current, profile: { name: "" } });
  });

  it("patches without resetting omitted keys", () => {
    const custom = applySettingsPatch(defaultSettings(), { appearance: { theme: "light", accent: "#123456", dynamic: true, palette: "paper", density: "compact", font: "system" } });
    const patch = SettingsPatch.parse({ appearance: { theme: "dark" } });
    const next = applySettingsPatch(custom, patch);
    expect(next.appearance).toEqual({ theme: "dark", dynamic: true, accent: "#123456", palette: "paper", customPalettes: {},
      density: "compact", font: "system", replyFont: "noto-sans" });
  });

  it("adds, replaces and removes custom palettes without touching the others", () => {
    const colors = Object.fromEntries(Object.keys(PaletteColors.shape).map(name => [name, "#123456"]));
    const palette = CustomPalette.parse({ name: "Mine", light: colors, dark: colors });
    const patch = (customPalettes: object) => SettingsPatch.parse({ appearance: { customPalettes } });
    const both = applySettingsPatch(defaultSettings(), patch({ "custom-a": palette, "custom-b": palette }));
    const renamed = applySettingsPatch(both, patch({ "custom-a": { ...palette, name: "Renamed" } }));
    expect(renamed.appearance.customPalettes).toEqual({ "custom-a": { ...palette, name: "Renamed" }, "custom-b": palette });
    expect(applySettingsPatch(renamed, patch({ "custom-a": null })).appearance.customPalettes).toEqual({ "custom-b": palette });
    // These values end up in a style sheet.
    for (const bad of [{ 'custom-a"] {}': palette }, { paper: palette }, { "custom-a": { ...palette, light: { ...colors, label: "red; }" } } },
      { "custom-a": { ...palette, light: { ...colors, "--x": "#123456" } } }]) {
      expect(() => patch(bad)).toThrow();
    }
  });

  it("rejects malformed accents in patches and stored data", () => {
    expect(SettingsPatch.safeParse({ appearance: { accent: "blue" } }).success).toBe(false);
    expect(Settings.safeParse({ ...defaultSettings(), appearance: { ...defaultSettings().appearance, accent: null } }).success).toBe(false);
  });
});

it("round-trips favorites per CLI and preserves the other catalog when removing a star", () => {
  const claude = applySettingsPatch(defaultSettings(), { modelFavorite: { harness: "claude", model: "opus", favorite: true } });
  const saved = applySettingsPatch(claude, { modelFavorite: { harness: "codex", model: "gpt", favorite: true } });
  const restored = Settings.parse(JSON.parse(JSON.stringify(saved)));
  expect(applySettingsPatch(restored, { modelFavorite: { harness: "codex", model: "gpt", favorite: false } }).modelFavorites).toEqual({ claude: ["opus"], codex: [] });
});

it("merges and clears arbitrary adapterOptions across default layers without per-key schema lists", () => {
  const global = editDefaults(undefined, { harness: "third", set: { adapterOptions: { verbosity: "quiet", retries: 2 } } });
  const updated = editDefaults(global, { harness: "third", set: { adapterOptions: { verbosity: "loud" } }, clearAdapterOption: "retries" });
  expect(updated.third?.adapterOptions).toEqual({ verbosity: "loud" });
  const resolved = resolveDefaults("third", { adapterOptions: { extra: true } },
    { third: { adapterOptions: { verbosity: "project" } } }, updated, null);
  expect(resolved.adapterOptions).toEqual({ extra: true, verbosity: "project" });
});
