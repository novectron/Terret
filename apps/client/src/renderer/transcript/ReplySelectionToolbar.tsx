import { Button } from "../ui/primitives.tsx";
import { moveControlFocus } from "../ui/control-focus.ts";
import { MessageSquarePlus, MessagesSquare, Quote } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";

/** What a reply selection can do: quote it into the composer, or ask about it in a side chat. */
export type QuoteActions = { cli: string; quote(text: string, reply: string): boolean; aside?(text: string): boolean };

type SelectionAnchor = { source: HTMLElement; range: Range; text: string };
type Size = { width: number; height: number };
const MENU: Size = { width: 230, height: 34 }, REPLY: Size = { width: 340, height: 132 };
const elementOf = (node: Node) => node instanceof Element ? node : node.parentElement;

function captureSelection(viewport: HTMLElement): SelectionAnchor | undefined {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return;
  const range = selection.getRangeAt(0).cloneRange();
  const start = elementOf(range.startContainer);
  const source = start?.closest<HTMLElement>(".item-assistant > .markdown");
  if (!source || !viewport.contains(source) || start?.closest(".code-actions")) return;
  // A paragraph selection can end on the empty boundary of the next block.
  if (!source.contains(range.endContainer)) {
    const outside = range.cloneRange();
    outside.setStartAfter(source);
    if (outside.toString().trim()) return;
    range.setEnd(source, source.childNodes.length);
  }
  const text = selection.toString();
  if (text.trim()) return { source, range, text };
}

function position({ source, range }: SelectionAnchor, root: HTMLElement, viewport: HTMLElement, size: Size) {
  if (!viewport.contains(source) || source.closest("[inert], [hidden]") || range.collapsed || !source.contains(range.startContainer)) return;
  const bounds = viewport.getBoundingClientRect();
  const lines = Array.from(range.getClientRects()).filter(rect => rect.height && rect.width &&
    rect.bottom > bounds.top && rect.top < bounds.bottom && rect.right > bounds.left && rect.left < bounds.right);
  const line = lines[0];
  if (!line) return;
  const origin = root.getBoundingClientRect();
  const left = Math.min(Math.max(bounds.left + 6, line.left), Math.max(bounds.left + 6, bounds.right - size.width - 6));
  const above = line.top - bounds.top >= size.height + 4;
  const top = above ? line.top - 4 : Math.min(bounds.bottom - size.height - 4, Math.max(bounds.top + 4, lines.at(-1)!.bottom + 4));
  return { left: left - origin.left, top: top - origin.top, above };
}

/**
 * Selecting reply text offers a side question or quote. Quote opens a
 * reply field beside the selection; sending it adds the quote to the composer as a chip.
 */
export function ReplySelectionToolbar({ root, actions }: { root: RefObject<HTMLDivElement | null>; actions: QuoteActions }) {
  const toolbar = useRef<HTMLElement>(null);
  const observer = useRef<MutationObserver>(null);
  const selected = useRef<SelectionAnchor>(undefined);
  const replying = useRef(false);
  const openReply = useRef<() => void>(undefined);
  const [point, setPoint] = useState<ReturnType<typeof position>>();
  const [reply, setReply] = useState<string>();
  const [tabStop, setTabStop] = useState<"aside" | "quote">();
  function clear() {
    observer.current?.disconnect();
    CSS.highlights.delete("reply-quote");
    selected.current = undefined;
    replying.current = false;
    setPoint(undefined);
    setReply(undefined);
    setTabStop(undefined);
  }
  useEffect(() => {
    const element = root.current!;
    const viewport = element.querySelector<HTMLElement>(".transcript")!;
    let frame = 0;
    let dragging = false;
    const mutations = new MutationObserver(() => refresh());
    observer.current = mutations;
    function refresh() {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (dragging) return;
        const focused = !!toolbar.current?.contains(document.activeElement);
        // The reply field takes the document selection, so the quote keeps its captured range.
        const anchor = (replying.current ? undefined : captureSelection(viewport)) ?? (focused || replying.current ? selected.current : undefined);
        const next = anchor && position(anchor, element, viewport, replying.current ? REPLY : MENU);
        if (!anchor || !next) {
          if (focused) viewport.focus({ preventScroll: true });
          clear();
          return;
        }
        if (!selected.current) mutations.observe(viewport, { subtree: true, childList: true, characterData: true });
        selected.current = anchor;
        setPoint(next);
      });
    }
    openReply.current = () => {
      // The reply field takes the selection; the quoted text stays marked.
      if (selected.current) CSS.highlights.set("reply-quote", new Highlight(selected.current.range));
      replying.current = true;
      setReply("");
      refresh();
    };
    const pointerDown = (event: PointerEvent) => {
      if (toolbar.current?.contains(event.target as Node)) return;
      dragging = viewport.contains(event.target as Node);
      clear();
    };
    const pointerUp = () => { dragging = false; refresh(); };
    const key = (event: KeyboardEvent) => {
      const first = toolbar.current?.querySelector<HTMLElement>('button[tabindex="0"]');
      if (event.key !== "Tab" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.isComposing || event.defaultPrevented ||
        !first || replying.current || toolbar.current!.contains(event.target as Node) || viewport.closest("[inert]")) return;
      if (event.target !== document.body && !viewport.contains(event.target as Node)) return;
      event.preventDefault();
      event.stopPropagation();
      first.focus({ preventScroll: true });
    };
    document.addEventListener("selectionchange", refresh);
    document.addEventListener("scroll", refresh, true);
    document.addEventListener("pointerdown", pointerDown, true);
    document.addEventListener("pointerup", pointerUp, true);
    document.addEventListener("pointercancel", pointerUp, true);
    document.addEventListener("keydown", key, true);
    window.addEventListener("resize", refresh);
    return () => {
      CSS.highlights.delete("reply-quote");
      mutations.disconnect();
      cancelAnimationFrame(frame);
      document.removeEventListener("selectionchange", refresh);
      document.removeEventListener("scroll", refresh, true);
      document.removeEventListener("pointerdown", pointerDown, true);
      document.removeEventListener("pointerup", pointerUp, true);
      document.removeEventListener("pointercancel", pointerUp, true);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", refresh);
    };
  }, [root]);

  if (!point) return null;
  const dismiss = (refocus: boolean) => {
    window.getSelection()?.removeAllRanges();
    clear();
    if (refocus) root.current?.querySelector<HTMLElement>(".transcript")?.focus({ preventScroll: true });
  };
  const run = (action: (text: string) => boolean | undefined) => {
    const anchor = selected.current, viewport = root.current?.querySelector<HTMLElement>(".transcript");
    if (anchor && viewport && position(anchor, root.current!, viewport, MENU) && action(anchor.text)) dismiss(false);
  };
  const escape = (event: ReactKeyboardEvent) => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    dismiss(true);
  };
  const style = { left: point.left, top: point.top };

  if (reply !== undefined) return <form ref={toolbar as RefObject<HTMLFormElement | null>} className="reply-quote-popover"
    data-above={point.above || undefined} style={style} onKeyDown={escape}
    onSubmit={event => { event.preventDefault(); run(text => actions.quote(text, reply)); }}>
    <blockquote className="reply-quote-preview">{selected.current?.text.trim()}</blockquote>
    <div className="reply-quote-field focus-field">
      <input autoFocus aria-label={`Reply to ${actions.cli}`} placeholder={`Reply to ${actions.cli}`} value={reply}
        onChange={event => setReply(event.target.value)} />
      <Button type="submit" aria-label="Add quote to the prompt" title="Add quote to the prompt">
        <MessageSquarePlus size={16} aria-hidden="true" />
      </Button>
    </div>
  </form>;

  return <div ref={toolbar as RefObject<HTMLDivElement | null>} role="toolbar" aria-label="Selected text" className="reply-selection-toolbar"
    data-above={point.above || undefined} style={style} onPointerDown={e => e.preventDefault()} onKeyDown={e => { escape(e); moveControlFocus(e, "button"); }}>
    {actions.aside && <Button tabIndex={!tabStop || tabStop === "aside" ? 0 : -1} onFocus={() => setTabStop("aside")} onClick={() => run(text => actions.aside?.(text))}>
      <MessagesSquare size={14} aria-hidden="true" /> Ask in side chat
    </Button>}
    {actions.aside && <span className="reply-selection-divider" aria-hidden="true" />}
    <Button tabIndex={!actions.aside || tabStop === "quote" ? 0 : -1} onFocus={() => setTabStop("quote")} onClick={() => openReply.current?.()}>
      <Quote size={14} aria-hidden="true" /> Quote
    </Button>
  </div>;
}
