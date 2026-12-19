import { errorText } from "../../shared/error-text.ts";
import { CHATS_PROJECT_ID, type SessionSummary, type SyncedConversation } from "@terret/protocol";
import { useState } from "react";
import { useConnection } from "../state/connection.ts";
import { trustFolder } from "../state/folder-trust.ts";
import { useWorkspace } from "../state/workspace.ts";
import { useTeams } from "../state/teams.ts";
import { useUi } from "../state/ui.ts";
import { Button } from "../ui/primitives.tsx";
import { DeleteSessionSheet } from "./DeleteSessionSheet.tsx";
import { harnessName, NO_FOLDER } from "./SessionBits.tsx";
import { Screen, ScreenRow } from "./Screen.tsx";
import { useSyncedHistory } from "./use-sidebar-history.ts";

import { displayPath, useHomeDir } from "../ui/path-display.ts";

const nativeKey = (row: SessionSummary | SyncedConversation) => JSON.stringify([row.harness, row.nativeId]);

/** Archived chats, kept out of the sidebar until they are restored or deleted. */
export function ArchiveScreen() {
  const home = useHomeDir();
  const sessions = useWorkspace(s => s.sessions);
  const projects = useWorkspace(s => s.projects);
  const loaded = useWorkspace(s => s.loaded);
  const teams = useTeams(s => s.teams);
  const archivedTeams = useUi(s => s.archivedTeams).flatMap(id => teams[id]?.detail ?? []);
  const client = useConnection(s => s.client);
  const { catalog, error: catalogError, loading } = useSyncedHistory();
  const [deletion, setDeletion] = useState<{ id: string; canDeleteNative: boolean } | null>(null);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const saved = Object.values(sessions);
  const savedNative = new Set(saved.map(nativeKey));
  const archived = [
    ...saved.filter(s => s.archived),
    ...catalog.filter(n => n.archived && n.projectId && !n.hidden && n.removedAt === null && !n.sessionId && !savedNative.has(nativeKey(n))),
  ].sort((a, b) => b.updatedAt - a.updatedAt);
  const deleting = deletion && sessions[deletion.id];

  const confirmDelete = async (sessionId: string) => {
    if (!client) return;
    setError(null);
    try { setDeletion({ id: sessionId, canDeleteNative: await client.request("session.canDeleteNative", { sessionId }) }); }
    catch (err) { setError(errorText(err)); }
  };

  const restore = async (row: SessionSummary | SyncedConversation, key: string) => {
    if (!client) return;
    setRestoring(key);
    setError(null);
    try {
      if (!("id" in row) && row.needsTrust && !await trustFolder(client, row.cwd)) return;
      const session = "id" in row ? row : await client.request("nativeSessions.open", { harness: row.harness, nativeId: row.nativeId });
      await client.request("session.archive", { sessionId: session.id, archived: false });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setRestoring(null);
    }
  };

  const open = async (row: SessionSummary | SyncedConversation) => {
    setError(null);
    try {
      if ("id" in row) useWorkspace.getState().select(row.id);
      else await useWorkspace.getState().openSynced(row);
    } catch (err) { setError(errorText(err)); }
  };

  return <Screen title="Archive">
    {error && <p role="alert" className="sheet-error">{error}</p>}
    {catalogError && <p role="alert" className="sheet-error">{catalogError}</p>}
    {!archived.length && !archivedTeams.length ? <p className="details-note">{loaded && !loading ? "No archived chats or teams." : "Loading…"}</p> : <ul className="screen-list">
      {archivedTeams.map(t => <ScreenRow key={t.id} title={t.name} detail={["Team", projects.find(p => p.id === t.projectId)?.name].filter(Boolean).join(" · ")}
        actions={<Button variant="gray" onClick={() => useUi.getState().setTeamArchived(t.id, false)}>Restore</Button>} />)}
      {archived.map(s => {
        const session = "id" in s ? s : undefined;
        const key = session?.id ?? nativeKey(s);
        const path = home === undefined ? undefined : displayPath(s.cwd, home);
        const place = s.projectId === CHATS_PROJECT_ID ? NO_FOLDER : projects.find(p => p.id === s.projectId)?.name ?? path ?? "…";
        return <ScreenRow key={key} harness={s.harness} title={s.title} detail={`${harnessName(s.harness)} · ${place}`} detailTitle={path} actions={<>
          {(!session?.teamMember || session.nativeGone) && <Button variant={session?.nativeGone ? "gray" : "plain"}
            disabled={restoring !== null || (!session && !client)} onClick={() => void open(s)}>Open</Button>}
          {!session?.nativeGone && <>
            <Button variant="gray" disabled={!client || restoring !== null} onClick={() => void restore(s, key)}>
              {restoring === key ? "Restoring…" : "Restore"}
            </Button>
            {session && <Button disabled={!client || restoring !== null} onClick={() => void confirmDelete(session.id)}>Delete…</Button>}
          </>}
        </>} />;
      })}
    </ul>}
    {deletion && deleting?.archived && <DeleteSessionSheet key={deleting.id} session={deleting} canDeleteNative={deletion.canDeleteNative} onClose={() => setDeletion(null)} />}
  </Screen>;
}
