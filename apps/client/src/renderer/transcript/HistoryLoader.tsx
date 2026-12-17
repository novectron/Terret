import { errorText } from "../../shared/error-text.ts";
import { useEffect, useRef, useState } from "react";
import { loadPage, useSessionView } from "../state/session-view.ts";
import { Button } from "../ui/primitives.tsx";

/** Load earlier pages near the top and keep the button available for keyboard users. */
export function HistoryLoader({ sessionId, onBeforeLoad, onFocusFirst }: { sessionId: string; onBeforeLoad(): void; onFocusFirst(): void }) {
  const start = useSessionView(s => s.sessionId === sessionId ? s.start : 0);
  const changed = useSessionView(s => s.changed !== null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const button = useRef<HTMLButtonElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const loading = useRef(false);
  const before = useRef(onBeforeLoad);
  before.current = onBeforeLoad;
  // A keyboard reader who loads the last page lands on the first message, not on a vanished button.
  const keyboard = useRef(false);
  const focusFirst = useRef(onFocusFirst);
  focusFirst.current = onFocusFirst;
  useEffect(() => {
    if (start || !keyboard.current) return;
    keyboard.current = false;
    focusFirst.current();
  }, [start]);

  async function load() {
    if (loading.current || !start) return;
    loading.current = true;
    keyboard.current = document.activeElement === button.current;
    setPending(true);
    setError("");
    try {
      before.current();
      await loadPage(sessionId, { kind: "older", before: start });
    } catch (err) {
      setError(errorText(err));
    } finally {
      loading.current = false;
      setPending(false);
    }
  }

  // Re-observing after each page fires again while the top is still in reach.
  useEffect(() => {
    const target = sentinel.current, root = target?.closest(".transcript");
    if (!target || !start || error) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) void load();
    }, { root, rootMargin: "800px 0px 0px 0px" });
    observer.observe(target);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [start, error, sessionId]);

  if (!start && !changed) return null;
  return <div ref={sentinel} className="history-loader">
    {changed && <span role="status">Earlier messages changed</span>}
    {start > 0 && (error
      ? <span role="alert">{error} <Button onClick={() => { setError(""); void load(); }}>Retry</Button></span>
      : <Button variant="plain" aria-disabled={pending} ref={button} onClick={() => void load()}>
        {pending ? "Loading earlier messages…" : "Load earlier messages"}</Button>)}
  </div>;
}
