import type { StateCreator } from "zustand";
import type { WorkspaceStore } from "./workspace.ts";
import { useConnection } from "./connection.ts";
import type { HarnessCatalog } from "@terret/protocol";
import { errorText } from "../../shared/error-text.ts";

export type CatalogEntry = { revision?: number; catalog?: HarnessCatalog; loading?: boolean; stale?: boolean; error?: string };

export const catalogKey = (harness: string, cwd: string, sessionId?: string) =>
  `${harness}|${cwd.toLowerCase()}${sessionId ? "|" + sessionId : ""}`;

const catalogRequests = new Map<string, Promise<void>>();

export const catalogActions: StateCreator<WorkspaceStore, [], [], Pick<WorkspaceStore,
  "catalog" | "ensureCatalog" | "invalidateCatalogs">> = (set, get) => ({
  invalidateCatalogs(harness, cwd) {
    const catalogs = { ...get().catalogs };
    for (const [key, entry] of Object.entries(catalogs)) {
      if (entry && (!harness || (cwd === undefined ? key.startsWith(`${harness}|`) :
        key === catalogKey(harness, cwd) || key.startsWith(catalogKey(harness, cwd) + "|")))) {
        catalogs[key] = { ...entry, stale: true, revision: (entry.revision ?? 0) + 1 };
      }
    }
    set({ catalogs });
  },

  catalog(harness, cwd) {
    return get().catalogs[catalogKey(harness, cwd)]?.catalog ?? null;
  },

  ensureCatalog(harness, cwd, sessionId) {
    const key = catalogKey(harness, cwd, sessionId);
    const entry = get().catalogs[key];
    if (entry?.loading) return catalogRequests.get(key);
    if (entry && !entry.stale) return;
    const { client: c, state } = useConnection.getState();
    if (!c || state !== "open") return;
    const finish = (catalog?: HarnessCatalog, error?: string) => {
      const current = get().catalogs[key];
      if (!current?.loading) return;
      // An edit during the request makes this reply obsolete. Retry after it settles.
      const connection = useConnection.getState();
      const stale = current.stale || c !== connection.client || connection.state !== "open";
      set({ catalogs: { ...get().catalogs, [key]: { revision: current.revision, catalog: stale ? current.catalog : catalog,
        stale, error: stale ? undefined : error } } });
      if (stale && connection.state === "open") return get().ensureCatalog(harness, cwd, sessionId);
    };
    set({ catalogs: { ...get().catalogs, [key]: { revision: entry?.revision, catalog: entry?.catalog, loading: true } } });
    const request: Promise<void> = c.request("harness.catalog", { harness, cwd: cwd || undefined, ...(sessionId && { sessionId }) })
      .then(finish, error => finish(undefined, errorText(error)));
    catalogRequests.set(key, request);
    void request.finally(() => { if (catalogRequests.get(key) === request) catalogRequests.delete(key); });
    return request;
  },
});
