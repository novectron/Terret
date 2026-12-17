const listeners = new Set<(signal: AbortSignal) => void>();
let latest: AbortSignal | undefined;

export function onNewSessionFocus(listener: (signal: AbortSignal) => void) {
  listeners.add(listener);
  // Coming from another screen, the composer mounts after the request. Any later navigation aborts it.
  if (latest && !latest.aborted) listener(latest);
  return () => { listeners.delete(listener); };
}

export function requestNewSessionFocus(signal: AbortSignal) {
  latest = signal;
  for (const listener of listeners) listener(signal);
}
