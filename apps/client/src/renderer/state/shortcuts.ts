import { binding, shortcutIds, shortcuts, type ShortcutId, type ShortcutOverrides } from "@terret/protocol";
import { useEffect, useRef } from "react";
import { useConnection } from "./connection.ts";
import { hasOpenPopup } from "../ui/open-popups.ts";

export const useShortcutOverrides = () => useConnection(s => s.settings?.shortcuts);

type Key = Pick<KeyboardEvent, "key" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey">;
export function keyBinding(e: Key) {
  const key = e.key.length === 1 ? e.key.toUpperCase() : e.key;
  return [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Meta", key].filter(Boolean).join("+");
}

type KeyEvent = Key & Pick<KeyboardEvent, "target" | "preventDefault" | "defaultPrevented" | "isComposing">;
type Handlers = Partial<Record<ShortcutId, (() => void) | false | null | undefined>>;

function permitsFocus(id: ShortcutId, e: KeyEvent) {
  const target = e.target as HTMLElement;
  const scope = shortcuts[id][2];
  if (scope === "approval" && hasOpenPopup()) return false;
  if (target.closest?.(".sheet-scrim, [inert]") || document.querySelector<HTMLElement>(".app")?.inert) return false;
  if (target.closest?.("[data-own-escape]") && !(id === "settings" && target.closest(".popover-positioned"))) return false;
  if ((id === "nextPane" || id === "previousPane") && e.key === "F6") return !hasOpenPopup();
  if (scope === "question" || scope === "composer") return true; // Attached directly to the owning input.
  const field = target.closest?.("input, textarea, select, [contenteditable]:not([contenteditable=false]), [role=textbox]");
  if (scope === "app") return !field || e.ctrlKey || e.altKey || e.metaKey;
  // The terminal's shell keeps its own keys, unlike app chords, which are caught first.
  if (scope === "conversation") return !target.closest?.(".xterm, [role=dialog]") && (!field || e.ctrlKey || e.altKey || e.metaKey);
  if (scope === "tasks" || scope === "team") return !field;
  if (target.classList?.contains("composer-input")) return !(target as HTMLTextAreaElement).value.trim();
  if (field) return false;
  if (target === document.body) return true;
  if (id === "deny" && target.closest?.(".request-card")) return true;
  return !target.closest?.("button, a, [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=option], [tabindex]");
}

/** Local handlers supply only actions available in this view. Approval runs in capture phase. */
export function dispatchShortcut(e: KeyEvent, overrides: ShortcutOverrides | undefined, handlers: Handlers) {
  if (e.defaultPrevented || e.isComposing) return false;
  const chord = keyBinding(e);
  for (const id of shortcutIds) {
    const handle = handlers[id];
    if (!handle || chord !== binding(id, overrides) || !permitsFocus(id, e)) continue;
    e.preventDefault();
    handle();
    return true;
  }
  return false;
}

/** One listener per mounted scope, with the latest handlers and persisted bindings. */
export function useWindowShortcuts(handlers: Handlers, capture = false) {
  const current = useRef(handlers);
  current.current = handlers;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (dispatchShortcut(event, useConnection.getState().settings?.shortcuts, current.current) && capture) event.stopPropagation();
    };
    window.addEventListener("keydown", onKey, capture);
    return () => window.removeEventListener("keydown", onKey, capture);
  }, [capture]);
}
