import { binding, type ShortcutId } from "@terret/protocol";
import { Maximize2, Minimize2, PanelRight, type LucideIcon } from "lucide-react";
import { useLayoutEffect, useRef, type ComponentType } from "react";
import { useUi } from "../state/ui.ts";
import { useShortcutOverrides } from "../state/shortcuts.ts";
import { moveControlFocus } from "../ui/control-focus.ts";
import { IconButton } from "../ui/primitives.tsx";
import { CONVERSATION_MIN, PANEL_MIN } from "./inspector-sizing.ts";

/** One tab of the panel pane. S is what the open screen passes to its panels. */
export type Panel<S> = {
  id: string;
  title: string;
  icon: LucideIcon;
  shortcut?: ShortcutId;
  /** Takes the pane edge to edge and scrolls by itself, such as a terminal. */
  fill?: boolean;
  /** Works before the conversation has loaded. */
  ready?: boolean;
  available?(subject: S): boolean;
  Body: ComponentType<{ subject: S }>;
};

/** The right pane of every screen. It owns the header, tabs and width; a panel only fills the body. */
export function PanelPane<S>({ panels, subject, selected, onSelect, onClose, loading = false }: {
  panels: readonly Panel<S>[]; subject: S; selected: string; loading?: boolean;
  onSelect(id: string): void; onClose(): void;
}) {
  const expanded = useUi(s => s.panelExpanded);
  const overrides = useShortcutOverrides();
  // An expanded panel hides the screen, so closing it has to bring that back.
  useLayoutEffect(() => () => { useUi.setState({ panelExpanded: false }); }, []);
  const offered = panels.filter(p => p.available?.(subject) ?? true);
  const active = offered.find(p => p.id === selected) ?? offered[0]!;
  return (
    <aside className="panel" aria-label="Panel">
      <PanelResize />
      <header className="panel-header drag">
        <h2>{active.title}</h2>
        <IconButton className="no-drag panel-expand" icon={expanded ? Minimize2 : Maximize2} label={expanded ? "Restore panel" : "Expand panel"}
          onClick={() => useUi.setState({ panelExpanded: !expanded })} />
        <IconButton className="no-drag panel-close" label="Close panel" onClick={onClose}>
          <PanelRight size={16} strokeWidth={1.75} /><span>Close</span>
        </IconButton>
      </header>
      {offered.length > 1 && <div className="panel-tabs" role="tablist" aria-label="Panel"
        onKeyDown={e => moveControlFocus(e, '[role="tab"]', "horizontal", true)}>
        {offered.map(({ id, title, icon: Icon, shortcut }) => (
          <button key={id} type="button" role="tab" id={"panel-tab-" + id} className="panel-tab" aria-selected={id === active.id}
            tabIndex={id === active.id ? 0 : -1} aria-controls="panel-content" aria-label={title}
            title={shortcut ? `${title} (${binding(shortcut, overrides)})` : title} onClick={() => onSelect(id)}>
            <Icon size={16} strokeWidth={1.75} aria-hidden />
          </button>
        ))}
      </div>}
      <div role={offered.length > 1 ? "tabpanel" : undefined} id="panel-content" aria-labelledby={offered.length > 1 ? "panel-tab-" + active.id : undefined}
        className={`panel-body ${active.fill ? "is-flush" : ""}`} aria-busy={loading || undefined}>
        {loading && !active.ready ? <p className="details-note" role="status">Loading conversation…</p> : <active.Body subject={subject} />}
      </div>
    </aside>
  );
}

const STEP = 16;

/** Drag or use the arrow keys to resize the panel. A double-click or Home restores the default width. */
function PanelResize() {
  const width = useUi(s => s.panelWidth);
  const ref = useRef<HTMLDivElement>(null);
  const bounds = () => {
    const body = ref.current?.closest<HTMLElement>(".app-body") ?? document.documentElement;
    return { max: Math.max(PANEL_MIN, body.clientWidth - CONVERSATION_MIN),
      current: ref.current!.parentElement!.getBoundingClientRect().width };
  };
  const clamp = (value: number) => {
    return Math.round(Math.min(bounds().max, Math.max(PANEL_MIN, value)));
  };
  const set = (value: number | null) => useUi.getState().setPanelWidth(value);
  return <div ref={ref} className="panel-resize" role="separator" aria-orientation="vertical" aria-label="Resize panel"
    aria-valuenow={width ?? undefined} aria-valuemin={PANEL_MIN} tabIndex={0}
    title="Drag to resize. Double-click to reset."
    onDoubleClick={() => set(null)}
    onKeyDown={event => {
      const current = bounds().current;
      if (event.key === "ArrowLeft") set(clamp(current + STEP));
      else if (event.key === "ArrowRight") set(clamp(current - STEP));
      else if (event.key === "Home") set(null);
      else return;
      event.preventDefault();
    }}
    onPointerDown={event => {
      if (event.button !== 0) return;
      event.preventDefault();
      const handle = event.currentTarget, app = handle.closest<HTMLElement>(".app");
      const startX = event.clientX, start = bounds().current;
      let next = start;
      handle.setPointerCapture(event.pointerId);
      // Style the variable directly while dragging; the store (and its saved copy) changes once, on release.
      const move = (e: PointerEvent) => {
        next = clamp(start + startX - e.clientX);
        app?.style.setProperty("--panel-width", next + "px");
      };
      const end = () => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", end);
        handle.removeEventListener("pointercancel", end);
        if (next !== start) set(next);
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", end);
      handle.addEventListener("pointercancel", end);
    }} />;
}
