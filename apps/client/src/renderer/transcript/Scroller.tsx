import { prefersReducedMotion } from "../ui/motion.ts";
import { ArrowDown } from "lucide-react";
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { rememberPosition, savedPosition } from "../state/transcript-state.ts";
import { IconButton } from "../ui/primitives.tsx";

/** Follow new output while the reader is within this distance of the end. */
const FOLLOW_MARGIN = 40;
/** How long a clicked toggle or a navigation target stays put while its neighbors finish measuring. */
const HOLD_MS = 700;

function targetRect(target: HTMLElement | Range) {
  return (target instanceof Range ? target.getClientRects()[0] : undefined) ?? target.getBoundingClientRect();
}

export type ScrollerHandle = {
  /** Follow the end again, as after the user sends a prompt. */
  follow(smooth?: boolean): void;
  /** Bring a row into view and stop following. */
  reveal(element: HTMLElement | Range): void;
  /** Keep the first visible row in place across the next prepended page. */
  keepAnchor(): void;
  isFollowing(): boolean;
};

/**
 * One scroll model: the view either follows the end or stays where the reader left it.
 * Only the reader leaves following (scrolling up, opening a disclosure); reaching the end resumes it.
 */
export function Scroller({ chatId, prependKey, label, children, ref }: {
  chatId: string; prependKey: number; label: string; children: ReactNode; ref?: Ref<ScrollerHandle>;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const lastTop = useRef(0);
  const hold = useRef<{ element: HTMLElement | Range; offset: number; until: number }>(undefined);
  const anchor = useRef<{ element: HTMLElement; top: number }>(undefined);
  const [showJump, setShowJump] = useState(false);

  // Space added below the content so a held line can stay put when what is below it collapses.
  const pad = useRef(0);
  const raw = (el: HTMLElement) => el.scrollHeight - el.clientHeight - el.scrollTop;
  const distance = (el: HTMLElement) => raw(el) - pad.current;
  function setPad(next: number) {
    if (next === pad.current) return;
    pad.current = next;
    column.current!.style.paddingBottom = next ? next + "px" : "";
  }
  function setTop(el: HTMLElement, top: number) {
    el.scrollTop = top;
    lastTop.current = el.scrollTop;
  }
  function updateJump(el: HTMLElement) {
    const show = !following.current && distance(el) > FOLLOW_MARGIN * 2;
    setShowJump(current => current === show ? current : show);
  }
  function holdElement(element: HTMLElement | Range) {
    const el = scroller.current!;
    hold.current = { element, offset: targetRect(element).top - el.getBoundingClientRect().top, until: performance.now() + HOLD_MS };
  }

  /** Re-apply the scroll rule after content changed size. */
  function settle() {
    const el = scroller.current;
    if (!el) return;
    const held = hold.current;
    if (held && (performance.now() > held.until || !(held.element instanceof Range ? held.element.startContainer : held.element).isConnected)) {
      hold.current = undefined;
      // A collapse can leave the reader at the end: follow from there.
      if (distance(el) <= FOLLOW_MARGIN) following.current = true;
    }
    if (hold.current) {
      const { element, offset } = hold.current;
      const top = el.scrollTop + targetRect(element).top - el.getBoundingClientRect().top - offset;
      const short = top - (el.scrollHeight - el.clientHeight);
      if (short > 0) setPad(pad.current + short);
      setTop(el, top);
    } else {
      // Keep only the pad the current position still needs.
      if (pad.current) setPad(Math.max(0, Math.round(pad.current - raw(el))));
      if (following.current) setTop(el, el.scrollHeight);
    }
    updateJump(el);
  }

  function firstVisibleRow() {
    const el = scroller.current, list = column.current;
    if (!el || !list) return;
    const top = el.getBoundingClientRect().top;
    const rows = list.querySelectorAll<HTMLElement>("[data-key]");
    // Rows are in order: find the first that reaches into the viewport.
    let lo = 0, hi = rows.length - 1, found: HTMLElement | undefined;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1, rect = rows[mid]!.getBoundingClientRect();
      if (rect.bottom > top) { found = rows[mid]; hi = mid - 1; } else lo = mid + 1;
    }
    if (!found) return;
    const foundTop = found.getBoundingClientRect().top;
    return { element: found, top: foundTop, offset: foundTop - top };
  }

  function remember() {
    const first = firstVisibleRow();
    rememberPosition(chatId, { key: first?.element.dataset.key ?? "", offset: first?.offset ?? 0, following: following.current });
  }

  function follow(smooth = false) {
    const el = scroller.current;
    if (!el) return;
    following.current = true;
    hold.current = undefined;
    if (smooth && !prefersReducedMotion()) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    else setTop(el, el.scrollHeight);
    updateJump(el);
  }

  useImperativeHandle(ref, () => ({
    follow,
    reveal(element) {
      const el = scroller.current;
      if (!el) return;
      following.current = false;
      const rect = targetRect(element);
      const view = el.getBoundingClientRect();
      const offset = Math.max(0, Math.min((view.height - rect.height) / 2, view.height / 3));
      setTop(el, el.scrollTop + rect.top - view.top - offset);
      holdElement(element);
      updateJump(el);
    },
    keepAnchor() { anchor.current = firstVisibleRow(); },
    isFollowing: () => following.current,
  }));

  // Restore where the reader was in this chat, or start at the end.
  useLayoutEffect(() => {
    const el = scroller.current!;
    const saved = savedPosition(chatId);
    const row = saved && !saved.following && saved.key
      ? column.current!.querySelector<HTMLElement>(`[data-key="${CSS.escape(saved.key)}"]`) : null;
    if (row) {
      following.current = false;
      setTop(el, el.scrollTop + row.getBoundingClientRect().top - el.getBoundingClientRect().top - saved!.offset);
      holdElement(row);
    } else setTop(el, el.scrollHeight);
    updateJump(el);
    const observer = new ResizeObserver(settle);
    observer.observe(el);
    observer.observe(column.current!);
    return () => { observer.disconnect(); remember(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatId]);

  useLayoutEffect(settle);

  // An older page went in above: put the row the reader saw back where it was.
  useLayoutEffect(() => {
    const kept = anchor.current, el = scroller.current;
    anchor.current = undefined;
    if (!kept || !el || !kept.element.isConnected) return;
    setTop(el, el.scrollTop + kept.element.getBoundingClientRect().top - kept.top);
  }, [prependKey]);

  const rememberTimer = useRef(0);
  useEffect(() => () => clearTimeout(rememberTimer.current), []);

  function onScroll() {
    const el = scroller.current!;
    const top = el.scrollTop;
    // Scrolling up pauses following even near the end; a clamp from shrinking content does not.
    if (top < lastTop.current - 1 && raw(el) > 1) following.current = false;
    // Moving down into the last stretch, or sitting at the very end, resumes it.
    else if (!hold.current && distance(el) <= FOLLOW_MARGIN && (top > lastTop.current + 1 || raw(el) <= 1)) following.current = true;
    lastTop.current = top;
    updateJump(el);
    clearTimeout(rememberTimer.current);
    rememberTimer.current = window.setTimeout(remember, 150);
  }
  /** Any reading input ends a hold, so the reader is never fought. */
  const release = () => { hold.current = undefined; };

  return <div className="transcript-shell">
    <div ref={scroller} className="transcript" tabIndex={0} aria-label={label} onScroll={onScroll}
      onWheel={event => { release(); if (event.deltaY < 0) following.current = false; }}
      onTouchStart={release} onKeyDown={release}
      onPointerDown={event => { if (event.target === event.currentTarget) release(); }}
      onClickCapture={event => {
        const trigger = (event.target as Element).closest<HTMLElement>("[aria-expanded], summary");
        if (!trigger || !column.current?.contains(trigger)) return;
        // Keep the clicked line under the pointer while the disclosure opens or closes.
        following.current = false;
        holdElement(trigger);
      }}>
      <div ref={column} className="transcript-column">{children}</div>
    </div>
    <IconButton inert={!showJump} icon={ArrowDown} label="Scroll to latest" className="transcript-jump" onClick={() => {
      scroller.current?.focus({ preventScroll: true });
      follow(true);
    }} />
  </div>;
}
