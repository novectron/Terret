import { createContext } from "react";

export type PopupLayer = {
  parent: PopupLayer | null;
  anchor: HTMLElement;
  opener: HTMLElement | null;
  popup: HTMLElement;
  close(restoreFocus: boolean): void;
};

export const PopupParent = createContext<PopupLayer | null>(null);
const open = new Set<PopupLayer>();

const inside = (layer: PopupLayer, target: Node) => layer.anchor.contains(target) || layer.popup.contains(target);

export function popupOpener(anchor: HTMLElement) {
  const control = "button:not(:disabled), [tabindex]:not(:disabled)";
  const focused = document.activeElement;
  if (anchor.matches(control)) return anchor;
  if (focused instanceof HTMLElement && focused.matches(control) && anchor.contains(focused)) return focused;
  return anchor.querySelector<HTMLElement>('[aria-haspopup][aria-expanded="true"]:not(:disabled)') ?? anchor.querySelector<HTMLElement>(control);
}

function outside(event: MouseEvent) {
  if (!(event.target instanceof Node)) return;
  const target = event.target;
  const keep = new Set<PopupLayer>();
  for (const layer of open) {
    if (inside(layer, target)) for (let ancestor: PopupLayer | null = layer; ancestor; ancestor = ancestor.parent) keep.add(ancestor);
  }
  for (const layer of open) if (!keep.has(layer)) layer.close(false);
}

function escape(event: KeyboardEvent) {
  if (event.key !== "Escape" || event.defaultPrevented) return;
  const target = event.target;
  if (!(target instanceof Node)) return;
  const layer = [...open].reverse().find(layer => inside(layer, target));
  if (!layer) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  layer.close(true);
}

export function closeOpenPopups() {
  for (const layer of open) layer.close(false);
  document.dispatchEvent(new Event("close-popups"));
}

export function popupReturnFocus(active: HTMLElement | null) {
  let layer = active && [...open].find(popup => inside(popup, active));
  while (layer && layer.parent) layer = layer.parent;
  return layer ? layer.opener : active;
}

export function hasOpenPopup(container?: HTMLElement | null) {
  return container === undefined ? open.size > 0 : !!container && [...open].some(layer => container.contains(layer.anchor));
}

export function tabFromPopup(layer: PopupLayer | null) {
  if (!layer) return;
  while (layer.parent) layer = layer.parent;
  // Continue native focus traversal from the invoker, in either direction.
  layer.opener?.focus({ preventScroll: true });
  layer.popup.hidePopover();
  layer.close(false);
}

export function registerPopup(layer: PopupLayer) {
  if (!open.size) {
    // Commit a focused control's blur before unmounting its popup.
    document.addEventListener("click", outside, true);
    document.addEventListener("keydown", escape);
  }
  open.add(layer);
  return () => {
    open.delete(layer);
    if (!open.size) {
      document.removeEventListener("click", outside, true);
      document.removeEventListener("keydown", escape);
    }
  };
}
