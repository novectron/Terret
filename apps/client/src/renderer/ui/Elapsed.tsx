import { useEffect, useRef, useState } from "react";
import { formatDuration } from "./format-duration.ts";

export function Elapsed({ since, end, prefix = "" }: { since: number; end?: number; prefix?: string }) {
  const [now, setNow] = useState(Date.now);
  const ref = useRef<HTMLSpanElement>(null);
  const running = end === undefined;
  useEffect(() => {
    if (!running || !ref.current) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const observer = new IntersectionObserver(([entry]) => {
      clearInterval(timer);
      if (!entry?.isIntersecting) return;
      setNow(Date.now());
      timer = setInterval(() => setNow(Date.now()), 1000);
    });
    observer.observe(ref.current);
    return () => { observer.disconnect(); clearInterval(timer); };
  }, [running]);
  return <span ref={ref} className="elapsed">{prefix}{formatDuration(Math.max(0, (end ?? now) - since))}</span>;
}
