import type { Harness, NativeSessionQuery } from "@terret/harness-api";
import { bounded } from "./history-policy.ts";
import type { Logger } from "./log.ts";

export async function* nativeSessionPages(harness: Harness, query: NativeSessionQuery, log: Logger, pageTimeout?: number) {
  const controller = new AbortController();
  const signal = query.signal ? AbortSignal.any([query.signal, controller.signal]) : controller.signal;
  const pages = harness.history?.list?.({ ...query, signal })[Symbol.asyncIterator]();
  if (!pages) return;
  try {
    while (!signal.aborted) {
      const page = await (pageTimeout ? bounded(signal, pageTimeout, () => pages.next()) : pages.next());
      signal.throwIfAborted();
      if (page.done) return;
      yield page.value;
    }
    signal.throwIfAborted();
  } finally {
    controller.abort();
    // A native iterator may still be waiting on I/O after a timeout.
    void pages.return?.().catch(err => log.warn("could not close native session listing", { harness: harness.id, err: String(err) }));
  }
}
