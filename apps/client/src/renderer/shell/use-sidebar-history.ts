import type { SyncedConversation } from "@terret/protocol";
import { useEffect, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { historyCache } from "../state/history-cache.ts";
import { queuedRefresh } from "../state/queued-refresh.ts";
import type { FolderFacts } from "./sidebar-history.ts";

const emptyFacts: FolderFacts = { missing: [], repositories: {} };
const emptyCatalog: SyncedConversation[] = [];

const useSyncedConversations = historyCache<SyncedConversation>(
  client => client.request("nativeSessions.synced"),
  (client, _scope, refresh) => [client.on("nativeSessions.changed", refresh)],
);

export function useSyncedHistory() {
  const client = useConnection(s => s.state === "open" && s.settings?.integrations.syncConversations ? s.client : undefined);
  const { rows, error } = useSyncedConversations(client);
  return { catalog: rows ?? emptyCatalog, error: error ?? "", loading: !!client && !rows && !error };
}

export function useSidebarHistory() {
  const client = useConnection(s => s.client);
  const { catalog, error: catalogError } = useSyncedHistory();
  const [facts, setFacts] = useState(emptyFacts);
  const [folderError, setFolderError] = useState("");

  useEffect(() => {
    if (!client) return;
    const queue = queuedRefresh(async () => {
      const result = await client.request("project.sidebarFolders");
      if (queue.active) { setFacts(result); setFolderError(""); }
    }, message => { if (queue.active) setFolderError(message); });
    const offs = [client.on("project.updated", queue.refresh)];
    const refresh = () => { if (client.state === "open") void queue.refresh(); };
    refresh();
    window.addEventListener("focus", refresh);
    return () => { queue.dispose(); offs.forEach(off => off()); window.removeEventListener("focus", refresh); };
  }, [client]);
  return { facts, catalog, error: catalogError || folderError };
}

