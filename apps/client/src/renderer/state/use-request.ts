import { useEffect, type DependencyList } from "react";
import { errorText } from "../../shared/error-text.ts";

/** Ignore stale replies when a view closes or starts a different request. */
export function useRequest<T>(
  deps: DependencyList,
  load: () => Promise<T> | undefined,
  accept: (data: T, signal: AbortSignal) => void | Promise<void>,
  reject?: (message: string, error: unknown) => void,
  { delay = 0, interval, stopOnError = false }: { delay?: number; interval?: number; stopOnError?: boolean } = {},
) {
  useEffect(() => {
    const request = new AbortController();
    const { signal } = request;
    let polling: ReturnType<typeof setInterval> | undefined;
    let pending = false;
    async function run() {
      if (pending) return;
      pending = true;
      try {
        const result = load();
        if (!result) return;
        const data = await result;
        if (!signal.aborted) await accept(data, signal);
      } catch (error) {
        if (stopOnError) clearInterval(polling);
        if (!signal.aborted) reject?.(errorText(error), error);
      } finally {
        pending = false;
      }
    }
    const timer = delay ? setTimeout(run, delay) : undefined;
    if (interval !== undefined) polling = setInterval(run, interval);
    if (!delay) void run();
    return () => { request.abort(); clearTimeout(timer); clearInterval(polling); };
  }, [delay, interval, stopOnError, ...deps]);
}
