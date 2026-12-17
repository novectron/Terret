import type { KeyboardEvent } from "react";

export function moveControlFocus(event: KeyboardEvent<HTMLElement>, selector: string,
  axis: "horizontal" | "vertical" | "both" = "horizontal", activate = false) {
  const { key, currentTarget, target } = event;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented) return;
  const forward = (axis !== "vertical" && key === "ArrowRight") || (axis !== "horizontal" && key === "ArrowDown");
  const backward = (axis !== "vertical" && key === "ArrowLeft") || (axis !== "horizontal" && key === "ArrowUp");
  if (!forward && !backward && key !== "Home" && key !== "End") return;
  const controls = [...currentTarget.querySelectorAll<HTMLButtonElement>(selector)].filter(button => !button.disabled);
  const index = controls.findIndex(button => button.contains(target as Node));
  if (index < 0) return;
  const next = key === "Home" ? controls[0] : key === "End" ? controls.at(-1) :
    controls[(index + (forward ? 1 : -1) + controls.length) % controls.length];
  if (!next) return;
  event.preventDefault();
  next.focus();
  if (activate && next !== controls[index]) next.click();
}
/** Cycle through mounted panes, including when focus is inside the terminal. */
export function focusPane(direction: 1 | -1) {
  const targets = [
    [".sidebar", ".session-row[aria-current=true]", ".sidebar-actions button"],
    [".content .transcript-focus", ".transcript"],
    [".content .composer", ".composer-input"],
    [".screen", "button, input, select"],
    [".app-body > .panel", ".panel-tab[aria-selected=true]"],
  ] as const;
  const panes = targets.flatMap(([selector, first, fallback]) => {
    const pane = document.querySelector<HTMLElement>(selector);
    const target = pane?.querySelector<HTMLElement>(first) ?? (fallback && pane?.querySelector<HTMLElement>(fallback));
    return pane && target && !target.matches(":disabled") && target.checkVisibility() ? [{ pane, target }] : [];
  });
  const current = panes.findIndex(({ pane }) => pane.contains(document.activeElement));
  const next = current < 0 ? (direction > 0 ? 0 : panes.length - 1) : (current + direction + panes.length) % panes.length;
  panes[next]?.target.focus();
}
