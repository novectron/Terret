import { errorText } from "../../shared/error-text.ts";

/** Drain invalidations in order. A notification during a read always gets another pass. */
export function queuedRefresh(read: () => Promise<void>, onError: (message: string) => void) {
  let running = false, dirty = false, disposed = false;
  const refresh = async () => {
    dirty = true;
    if (running || disposed) return;
    running = true;
    try {
      while (dirty && !disposed) {
        dirty = false;
        try { await read(); }
        catch (err) { if (!disposed) onError(errorText(err)); }
      }
    } finally { running = false; }
  };
  return { refresh, dispose() { disposed = true; }, get active() { return !disposed; } };
}
