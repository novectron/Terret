import { Check, ChevronRight } from "lucide-react";
import { useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import { useHarnessColors } from "./harness-colors.ts";
import { useExitPresence } from "./Reveal.tsx";
import { PopupParent, tabFromPopup, popupOpener, registerPopup, type PopupLayer } from "./open-popups.ts";

type Placement = { side?: "top" | "bottom"; align?: "start" | "end"; width?: number; className?: string; label?: string };

export function Popover({ trigger, children, onOpenChange, ...placement }: Placement & {
  trigger: (props: { open: boolean; toggle: (event?: SyntheticEvent<HTMLElement>) => void }) => ReactNode;
  children: (close: () => void) => ReactNode;
  onOpenChange?(open: boolean): void;
}) {
  const [opening, setOpening] = useState<{ anchor: HTMLElement; opener: HTMLElement | null }>();
  const open = !!opening;
  const anchor = useRef<HTMLDivElement>(null);
  const notify = useRef(onOpenChange);
  notify.current = onOpenChange;
  useEffect(() => {
    if (!open) return;
    notify.current?.(true);
    return () => notify.current?.(false);
  }, [open]);
  function toggle(event?: SyntheticEvent<HTMLElement>) {
    if (opening) {
      opening.opener?.focus({ preventScroll: true });
      setOpening(undefined);
    } else if (anchor.current) {
      setOpening({ anchor: anchor.current, opener: event?.currentTarget ?? popupOpener(anchor.current) });
    }
  }
  return <>
    <div className="popover-anchor" ref={anchor}>{trigger({ open, toggle })}</div>
    <PopupSurface {...placement} anchor={opening?.anchor ?? anchor.current} opener={opening?.opener} open={open} onClose={() => setOpening(undefined)}>
      {children}
    </PopupSurface>
  </>;
}

/** A fixed surface in the top layer can inherit its owner’s palette without being clipped. */
export function PopupSurface({
  anchor, open, onClose, side = "top", align = "start", width = 280, className = "", label, opener, harness,
  children,
}: Placement & {
  anchor: HTMLElement | null; opener?: HTMLElement | null; open: boolean; onClose(): void; harness?: string;
  children: (close: () => void) => ReactNode;
}) {
  const anchorName = "--popover-" + useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const [activation, setActivation] = useState({ anchor, open, key: 0 });
  // Keep the closing contents through the fade, then remount them to restore initial focus.
  if (open !== activation.open || anchor !== activation.anchor) {
    setActivation({ anchor, open, key: activation.key + (open ? 1 : 0) });
  }
  const popup = useRef<HTMLDivElement>(null);
  const present = useExitPresence(open, popup);
  const parent = useContext(PopupParent);
  const sheet = anchor?.closest("dialog.sheet-scrim");
  const colors = useHarnessColors(harness);
  const paletteOwner = harness === undefined ? anchor?.closest("[data-chat-harness]") : null;
  const owner = paletteOwner ?? sheet ?? (present ? document.body : null);
  const dismiss = useRef(onClose);
  dismiss.current = onClose;
  const layer = useMemo<PopupLayer | null>(() => {
    if (!open || !anchor) return null;
    const invoker = opener ?? popupOpener(anchor);
    return {
      anchor, opener: invoker, parent,
      get popup() { return popup.current!; },
      close(restoreFocus) {
        if (restoreFocus) invoker?.focus({ preventScroll: true });
        dismiss.current();
      },
    };
  }, [open, anchor, opener, parent]);
  useLayoutEffect(() => {
    if (!layer) return;
    const surface = layer.popup;
    if (!surface.matches(":popover-open")) surface.showPopover({ source: layer.opener ?? layer.anchor });
    const unregister = registerPopup(layer);
    if (label) surface.focus({ preventScroll: true });
    return unregister;
  }, [layer, label, owner]);
  useLayoutEffect(() => {
    if (!present || !anchor) return;
    const previous = anchor.style.getPropertyValue("anchor-name");
    anchor.style.setProperty("anchor-name", [previous, anchorName].filter(Boolean).join(", "));
    return () => {
      const names = anchor.style.getPropertyValue("anchor-name").split(", ").filter(name => name !== anchorName);
      if (names.length) anchor.style.setProperty("anchor-name", names.join(", "));
      else anchor.style.removeProperty("anchor-name");
    };
  }, [anchor, anchorName, present]);

  return owner && present && createPortal(
    <div className={"popover popover-positioned " + className} popover="manual" ref={popup} inert={!open} data-own-escape {...colors}
      data-side={side} data-align={align} data-sheet={!!sheet} style={{ ...colors?.style,
        positionAnchor: anchorName, "--popup-preferred-width": width + "px",
      } as CSSProperties} tabIndex={label ? -1 : undefined} role={label ? "dialog" : undefined} aria-label={label}>
      <div className="popover-content" key={activation.key}>
        <PopupParent.Provider value={layer}>{children(() => layer?.close(true))}</PopupParent.Provider>
      </div>
    </div>, owner);
}

export type MenuItem<T extends string> = {
  id: T;
  label: string;
  description?: string;
  title?: string;
  icon?: ReactNode;
  badge?: string;
  selected?: boolean;
  danger?: boolean;
  disabled?: boolean;
  /** Items sharing a section are grouped; a change of section draws a separator, and a named section a heading. */
  section?: string;
  /** Draws a separator above this item without a heading. */
  separatorBefore?: boolean;
  /** One of a set of mutually exclusive choices in a command menu. */
  radio?: boolean;
  submenu?: boolean;
};

/** A submenu can share the parent's scroll surface while keeping its own dismissal layer. */
export function SubmenuPage({ anchor, close, children }: {
  anchor: HTMLButtonElement; close(restoreFocus: boolean): void; children: ReactNode;
}) {
  const parent = useContext(PopupParent);
  const popup = useRef<HTMLDivElement>(null);
  const dismiss = useRef(close);
  dismiss.current = close;
  useLayoutEffect(() => {
    if (!parent || !popup.current) return;
    return registerPopup({ parent, anchor, opener: anchor, popup: popup.current, close: restore => dismiss.current(restore) });
  }, [parent, anchor]);
  return <div ref={popup} className="submenu-page">{children}</div>;
}

/** A keyboard-navigable list for popovers (↑/↓, Enter). */
export function Menu<T extends string>({
  items,
  onSelect,
  header,
  label,
  autoFocus = true,
  focusDisabled = false,
  role = "listbox",
}: {
  items: MenuItem<T>[];
  onSelect: (id: T, anchor: HTMLButtonElement) => void;
  header?: ReactNode;
  label?: string;
  /** Only one menu in a popover takes focus; the others follow the pointer. */
  autoFocus?: boolean;
  /** Disabled choices can explain their state while staying unavailable for selection. */
  focusDisabled?: boolean;
  /** "menu" for commands, "listbox" for choosing a value. */
  role?: "menu" | "listbox";
}) {
  const layer = useContext(PopupParent);
  const base = useId();
  const itemId = (id: T) => `${base}-item-${encodeURIComponent(id)}`;
  // Consecutive items of one section form a group; a separator flag or a change of section starts the next.
  const groups: MenuItem<T>[][] = [];
  items.forEach((item, i) => {
    if (!i || item.separatorBefore || item.section !== items[i - 1]!.section) groups.push([]);
    groups.at(-1)!.push(item);
  });
  const enabled = items.flatMap((item, i) => (item.disabled && !focusDisabled ? [] : [i]));
  const step = (from: number, dir: 1 | -1) => {
    const after = dir > 0 ? enabled.filter((i) => i > from) : enabled.filter((i) => i < from).reverse();
    return after[0] ?? from;
  };
  const defaultIndex = items.findIndex(item => item.selected && (role === "listbox" || item.radio));
  const [active, setActive] = useState<T>();
  const [hovered, setHovered] = useState<T>();
  const chosen = items.findIndex(item => item.id === active);
  const index = chosen >= 0 && enabled.includes(chosen) ? chosen
    : enabled.includes(defaultIndex) ? defaultIndex : role === "menu" ? enabled[0] ?? 0 : -1;
  const accessibleLabel = label ?? (typeof header === "string" ? header : undefined) ??
    (autoFocus ? layer?.opener?.getAttribute("aria-label") || layer?.opener?.textContent?.trim() || layer?.opener?.title : undefined);
  const item = items[index];
  const activeElementId = item && itemId(item.id);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { if (autoFocus) ref.current?.focus({ preventScroll: true }); }, [autoFocus]);
  useEffect(() => {
    if (activeElementId && document.activeElement === ref.current) {
      document.getElementById(activeElementId)?.scrollIntoView({ block: "nearest" });
    }
  }, [activeElementId, index]);
  return (
    <div
      className="menu"
      role={role}
      aria-activedescendant={activeElementId}
      aria-label={accessibleLabel}
      aria-labelledby={!accessibleLabel && header ? base + "-heading" : undefined}
      tabIndex={-1}
      ref={ref}
      onKeyDown={(e) => {
        if (e.key === "Tab" && (role === "menu" || autoFocus)) {
          tabFromPopup(layer);
          return;
        }
        if (e.key === "ArrowDown") setActive(items[index < 0 ? enabled[0] ?? -1 : step(index, 1)]?.id);
        else if (e.key === "ArrowUp") setActive(items[index < 0 ? enabled.at(-1) ?? -1 : step(index, -1)]?.id);
        else if (e.key === "Home") setActive(items[enabled[0] ?? -1]?.id);
        else if (e.key === "End") setActive(items[enabled.at(-1) ?? -1]?.id);
        else if (e.key === "Enter" || e.key === " " || (e.key === "ArrowRight" && item?.submenu)) {
          const anchor = activeElementId && document.getElementById(activeElementId);
          if (item && !item.disabled && anchor instanceof HTMLButtonElement) onSelect(item.id, anchor);
        } else return;
        e.preventDefault();
        setHovered(undefined);
        if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) ref.current?.focus({ preventScroll: true });
      }}
    >
      {header && <div id={base + "-heading"} className="menu-header" role="presentation">{header}</div>}
      {groups.map((group, g) => {
        const buttons = group.map(item => <button
          key={item.id}
          type="button"
          id={itemId(item.id)}
          tabIndex={-1}
          title={item.title}
          role={role === "menu" ? (item.selected === undefined ? "menuitem" : item.radio ? "menuitemradio" : "menuitemcheckbox") : "option"}
          aria-selected={role === "listbox" ? item.selected : undefined}
          aria-checked={role === "menu" && item.selected !== undefined ? item.selected : undefined}
          aria-haspopup={item.submenu ? "menu" : undefined}
          aria-disabled={item.disabled || undefined}
          aria-labelledby={focusDisabled ? itemId(item.id) + "-label" : undefined}
          aria-describedby={focusDisabled && item.description ? itemId(item.id) + "-desc" : undefined}
          disabled={item.disabled && !focusDisabled}
          className={`menu-item ${item.id === (hovered ?? (active ?? items[defaultIndex]?.id)) ? "is-active" : ""} ${item.danger ? "is-danger" : ""}`}
          data-keyboard-active={item.id === items[index]?.id || undefined}
          onMouseEnter={() => setHovered(item.id)}
          onMouseLeave={() => setHovered(undefined)}
          onClick={e => { setActive(item.id); if (!item.disabled) onSelect(item.id, e.currentTarget); }}
        >
          <span className={item.icon ? "menu-check menu-icon" : "menu-check"}>
            {item.icon ?? (item.selected && <Check size={14} strokeWidth={2.25} />)}
          </span>
          <span className="menu-text">
            <span id={itemId(item.id) + "-label"} className="menu-label">{item.label}</span>
            {item.description && <span id={itemId(item.id) + "-desc"} className="menu-description">{item.description}</span>}
          </span>
          {item.selected && item.icon && <Check size={14} className="menu-check" />}
          {item.badge && <span className="menu-badge">{item.badge}</span>}
          {item.submenu && <ChevronRight size={14} aria-hidden="true" />}
        </button>);
        const section = group[0]!.section;
        return [
          g > 0 && <div key={"sep" + g} className="menu-separator" role="separator" />,
          section ? <div key={"group" + g} role="group" aria-labelledby={base + "h" + g}>
            <div id={base + "h" + g} className="menu-header">{section}</div>{buttons}</div> : buttons,
        ];
      })}
    </div>
  );
}
