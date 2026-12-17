import { z } from "zod";

export const shortcuts = {
  nextPane: ["Focus next pane", "F6", "app"],
  previousPane: ["Focus previous pane", "Shift+F6", "app"],
  sidebar: ["Toggle sidebar", "Ctrl+B", "app"],
  search: ["Search conversations", "Ctrl+K", "app"],
  newSession: ["New chat", "Ctrl+N", "app"],
  settings: ["Open Settings", "Ctrl+,", "app"],
  terminal: ["Toggle terminal", "Ctrl+`", "app"],
  changes: ["Toggle changes", "Ctrl+Shift+D", "app"],
  find: ["Find in conversation", "Ctrl+F", "conversation"],
  send: ["Send or queue message", "Enter", "composer"],
  steer: ["Send immediately", "Ctrl+Enter", "composer"],
  interrupt: ["Interrupt and send", "Ctrl+Shift+Enter", "composer"],
  stop: ["Stop turn", "Escape", "composer"],
  previous: ["Recall last message", "ArrowUp", "composer"],
  allow: ["Allow once or proceed", "Enter", "approval"],
  remember: ["Allow for this session", "Ctrl+Enter", "approval"],
  deny: ["Deny or cancel request", "Escape", "approval"],
  closeTask: ["Close task details", "Escape", "tasks"],
  dismissError: ["Dismiss team error", "Escape", "team"],
  answer: ["Submit question answer", "Enter", "question"],
} as const;

export type ShortcutId = keyof typeof shortcuts;
export const shortcutIds = Object.keys(shortcuts) as ShortcutId[];
const Action = z.enum(shortcutIds);
// Plain typing and Tab stay available for text entry and keyboard navigation.
const chord = /^(Ctrl\+)?(Alt\+)?(Shift\+)?(Meta\+)?(.+)$/u;
const reserved = new Set([
  // Text editing and Electron's standard Windows File, Edit, View and Window menus.
  "Ctrl+A", "Ctrl+C", "Ctrl+V", "Ctrl+X", "Ctrl+Y", "Ctrl+Z", "Ctrl+Shift+Z", "Ctrl+Shift+V",
  "Ctrl+W", "Ctrl+Q", "Alt+F4", "Ctrl+M", "Ctrl+R", "Ctrl+Shift+R", "Ctrl+Shift+I", "F11",
  "Ctrl+0", "Ctrl+-", "Ctrl+=", "Ctrl++", "Ctrl+Shift+=", "Ctrl+Shift++",
]);
const validChord = z.string().max(48).refine(value => {
  const parts = chord.exec(value);
  if (!parts) return false;
  const [, ctrl, alt, , meta, key = ""] = parts;
  if (/^(Enter|Escape|ArrowUp|F(?:[1-9]|1[0-9]|2[0-4]))$/.test(key)) return true;
  return !!(ctrl || alt || meta) && (/^[^\s\p{Cc}]$/u.test(key) && key === key.toUpperCase());
}, "Use a modified key or a function key.");
export const ShortcutBinding = validChord.refine(key => !reserved.has(key), "That shortcut is reserved.");
export const ShortcutOverrides = z.partialRecord(Action, ShortcutBinding);
export type ShortcutOverrides = z.infer<typeof ShortcutOverrides>;
export const ShortcutPatch = z.partialRecord(Action, ShortcutBinding.nullable()).nullable();

export function binding(id: ShortcutId, overrides?: ShortcutOverrides) {
  return overrides?.[id] ?? shortcuts[id][1];
}

export function shortcutConflict(id: ShortcutId, key: string, overrides: ShortcutOverrides) {
  const scope = shortcuts[id][2];
  return shortcutIds.find(other => {
    if (other === id || binding(other, overrides) !== key) return false;
    const otherScope = shortcuts[other][2];
    if (scope === otherScope || scope === "app" || otherScope === "app") return true;
    // An approval can capture a composer's key. Only the original shared defaults
    // intentionally overlap (for example Enter in an empty composer).
    const overlap = (scope === "approval" && otherScope === "composer") || (scope === "composer" && otherScope === "approval") ||
      (scope === "tasks" && otherScope === "team") || (scope === "team" && otherScope === "tasks");
    return overlap &&
      (key !== shortcuts[id][1] || key !== shortcuts[other][1]);
  });
}

export function patchShortcuts(current: ShortcutOverrides, patch: z.infer<typeof ShortcutPatch> | undefined) {
  if (patch === null) return {};
  const next = { ...current };
  for (const id of shortcutIds) {
    const value = patch?.[id];
    if (value === null || value === shortcuts[id][1]) delete next[id];
    else if (value !== undefined) next[id] = value;
  }
  for (const id of shortcutIds) {
    const other = shortcutConflict(id, binding(id, next), next);
    if (other) throw new Error(`Shortcut already used by ${shortcuts[other][0]}.`);
  }
  return next;
}
