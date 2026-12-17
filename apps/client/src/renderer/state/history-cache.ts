import type { TerretClient } from "@terret/client-sdk";
import { useSyncExternalStore } from "react";
import { queuedRefresh } from "./queued-refresh.ts";

type Snapshot<Row> = { rows?: Row[]; error?: string };
type Source<Row> = { read(): Snapshot<Row>; refresh(): void; subscribe(listener: () => void): () => void };
const empty = {};
const noop = () => () => {};
const noSnapshot = () => empty;

export function historyCache<Row>(
  read: (client: TerretClient, scope: string) => Promise<Row[]>,
  listen: (client: TerretClient, scope: string, refresh: () => void) => (() => void)[],
) {
  const caches = new WeakMap<TerretClient, Map<string, Source<Row>>>();
  function source(client: TerretClient, scope: string) {
    let lists = caches.get(client);
    if (!lists) { lists = new Map(); caches.set(client, lists); }
    const current = lists.get(scope);
    if (current) return current;
    let snapshot: Snapshot<Row> = empty;
    const listeners = new Set<() => void>();
    let stop: () => void;
    let refresh: (() => void) | undefined;
    const publish = (next: Snapshot<Row>) => {
      snapshot = next;
      listeners.forEach(notify => notify());
    };
    const entry: Source<Row> = {
      read: () => snapshot,
      refresh: () => refresh?.(),
      subscribe(notify) {
        listeners.add(notify);
        if (listeners.size === 1) {
          const queue = queuedRefresh(async () => {
            const rows = await read(client, scope);
            if (queue.active) publish({ rows });
          }, error => { if (queue.active) publish({ ...snapshot, error }); });
          refresh = queue.refresh;
          const offs = listen(client, scope, queue.refresh);
          void queue.refresh();
          stop = () => { refresh = undefined; queue.dispose(); offs.forEach(off => off()); };
        }
        return () => {
          listeners.delete(notify);
          if (!listeners.size) stop();
        };
      },
    };
    lists.set(scope, entry);
    return entry;
  }
  return function useHistory(client?: TerretClient, scope = "") {
    const entry = client ? source(client, scope) : undefined;
    const snapshot = useSyncExternalStore<Snapshot<Row>>(entry?.subscribe ?? noop, entry?.read ?? noSnapshot, noSnapshot);
    return { ...snapshot, refresh: entry?.refresh };
  };
}
