import { applySettingsPatch, binding, defaultSettings, Settings, SettingsPatch, shortcutConflict, shortcutIds, type ShortcutId } from "@terret/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { dispatchShortcut } from "../src/renderer/state/shortcuts.ts";

afterEach(() => vi.unstubAllGlobals());

it("keeps the desktop, composer and approval defaults", () => {
  expect(Object.fromEntries(shortcutIds.map(id => [id, binding(id)]))).toEqual({
    nextPane: "F6", previousPane: "Shift+F6", sidebar: "Ctrl+B", search: "Ctrl+K", newSession: "Ctrl+N", settings: "Ctrl+,", terminal: "Ctrl+`", changes: "Ctrl+Shift+D", find: "Ctrl+F",
    send: "Enter", steer: "Ctrl+Enter", interrupt: "Ctrl+Shift+Enter", stop: "Escape", previous: "ArrowUp",
    allow: "Enter", remember: "Ctrl+Enter", deny: "Escape", closeTask: "Escape", dismissError: "Escape", answer: "Enter",
  });
});

it("persists partial rebindings and rejects conflicts including a conflicting reset", () => {
  const custom = applySettingsPatch(defaultSettings(), { shortcuts: { sidebar: "F8" } });
  const next = applySettingsPatch(custom, { shortcuts: { search: "Ctrl+B" } });
  expect(next.shortcuts).toEqual({ sidebar: "F8", search: "Ctrl+B" });
  expect(shortcutConflict("allow", "Ctrl+Shift+Enter", next.shortcuts)).toBe("interrupt");
  expect(() => applySettingsPatch(next, { shortcuts: { sidebar: null } })).toThrow(/already used/);
  expect(applySettingsPatch(next, { shortcuts: { search: null } }).shortcuts).toEqual({ sidebar: "F8" });
  expect(applySettingsPatch(next, { shortcuts: null }).shortcuts).toEqual({});
});

it("refuses fixed editing and menu shortcuts in settings and patches", () => {
  for (const key of ["Ctrl+C", "Ctrl+V", "Ctrl+A", "Ctrl+Z", "Ctrl+X", "Ctrl+Y", "Ctrl+W", "Ctrl+R",
    "Ctrl+Shift+R", "Ctrl+Shift+I", "Ctrl+M", "Alt+F4", "F11", "Ctrl+0", "Ctrl+-", "Ctrl+Shift++"]) {
    const shortcuts = { allow: key, sidebar: "F8" };
    expect(() => SettingsPatch.parse({ shortcuts })).toThrow(/reserved/);
    expect(() => Settings.parse({ ...defaultSettings(), shortcuts })).toThrow(/reserved/);
  }
});

function press(id: ShortcutId, matches: string[], value = "", inert = false, chord = "F8") {
  vi.stubGlobal("document", { querySelector: () => ({ inert }) });
  const target = {
    value,
    closest: (selector: string) => matches.find(tag => selector.split(", ").includes(tag)),
    classList: { contains: (name: string) => matches.includes(name) },
  };
  const parts = chord.split("+");
  const e = { key: parts.at(-1), ctrlKey: parts.includes("Ctrl"), altKey: parts.includes("Alt"), metaKey: parts.includes("Meta"),
    shiftKey: parts.includes("Shift"), target, preventDefault: vi.fn() } as unknown as KeyboardEvent;
  const action = vi.fn();
  const handled = dispatchShortcut(e, { [id]: chord }, { [id]: action });
  expect(action).toHaveBeenCalledTimes(handled ? 1 : 0);
  expect(e.preventDefault).toHaveBeenCalledTimes(handled ? 1 : 0);
  return handled;
}

it("dispatches a rebound key only in its eligible focus context", () => {
  expect(press("nextPane", [".sheet-scrim"], "", false, "F6")).toBe(false);
  expect(press("sidebar", [])).toBe(true);
  expect(press("sidebar", ["input"])).toBe(false);
  expect(press("sidebar", ["[role=textbox]"])).toBe(false);
  expect(press("send", ["textarea", "composer-input"], "draft")).toBe(true);
  expect(press("allow", ["textarea", "composer-input"])).toBe(true);
  for (const focus of [["button", ".request-card"], ["input"], ["[data-own-escape]"], [".sheet-scrim"]])
    expect(press("allow", focus)).toBe(false);
  expect(press("allow", ["textarea", "composer-input"], "draft")).toBe(false);
  expect(press("deny", ["button", ".request-card"])).toBe(true);
  expect(press("deny", ["input", ".request-card"])).toBe(false);
  expect(press("allow", [], "", true)).toBe(false);
});

it("runs modified app shortcuts while typing in the composer or terminal", () => {
  for (const id of ["nextPane", "previousPane", "sidebar", "search", "newSession", "settings", "changes", "terminal"] as const) {
    expect(press(id, ["textarea", "composer-input"], "draft", false, binding(id))).toBe(true);
    expect(press(id, ["textarea", "xterm-helper-textarea"], "", false, binding(id))).toBe(true);
  }
  for (const chord of ["Alt+K", "Meta+K"]) expect(press("search", ["input"], "", false, chord)).toBe(true);
  for (const chord of ["Enter", "Escape", "F8", "Shift+F8"]) expect(press("search", ["input"], "", false, chord)).toBe(false);
  expect(press("search", ["textarea", ".sheet-scrim"], "", false, "Ctrl+K")).toBe(false);
});
