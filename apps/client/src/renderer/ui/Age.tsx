import { useSyncExternalStore } from "react";
import { usageDateTime } from "../usage/usage-date.ts";

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;

/** The shortest readable age of a moment, such as "5m" or "3d". */
export function shortAge(time: number, now: number) {
  const age = now - time;
  if (age < MINUTE) return "now";
  if (age < HOUR) return Math.floor(age / MINUTE) + "m";
  if (age < DAY) return Math.floor(age / HOUR) + "h";
  return age < 7 * DAY ? Math.floor(age / DAY) + "d" : age < 365 * DAY ? Math.floor(age / (7 * DAY)) + "w" : Math.floor(age / (365 * DAY)) + "y";
}

// Every row shares one timer, and a row renders again only when its own text changes.
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;
function subscribe(listener: () => void) {
  listeners.add(listener);
  timer ??= setInterval(() => { for (const notify of listeners) notify(); }, MINUTE);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) { clearInterval(timer); timer = undefined; }
  };
}

export function Age({ time, className }: { time: number; className?: string }) {
  const read = () => shortAge(time, Date.now());
  const text = useSyncExternalStore(subscribe, read, read);
  return <time className={className} dateTime={new Date(time).toISOString()} title={usageDateTime.format(time)}>{text}</time>;
}
