import { useAction } from "../ui/use-action.ts";
import { PrivatePath } from "../ui/Disclosure.tsx";
import { errorText } from "../../shared/error-text.ts";
import type { Project, TeamDetail } from "@terret/protocol";
import { SessionDefaults } from "./SessionDefaults.tsx";
import { ScriptsSheet } from "../panels/ProjectScripts.tsx";
import { Ellipsis } from "lucide-react";
import { useState } from "react";
import { useConnection } from "../state/connection.ts";
import { confirmFolder } from "../state/folder-trust.ts";
import { Menu, Popover } from "../ui/Popover.tsx";
import { Button, Sheet, SheetActions, IconButton } from "../ui/primitives.tsx";

type Team = Pick<TeamDetail, "id" | "name">;

export function FolderMenu({ project, onImport }: { project: Project | Pick<Project, "path" | "name">; onImport?(): void }) {
  const client = useConnection(s => s.client);
  const [defaultsId, setDefaultsId] = useState<string>();
  const [scriptsId, setScriptsId] = useState<string>();
  const [teams, setTeams] = useState<Team[] | null>(null);
  const [error, setError] = useState("");
  const saved = "id" in project ? project : undefined;
  async function run(action: string) {
    if (!client) return;
    try {
      // A repository can first appear as the heading for its linked worktrees.
      if ((!saved || saved.discovered) && action === "pin") {
        if (!await confirmFolder(client, project.path)) return;
        await client.request("project.add", { path: project.path, pin: true });
        return;
      }
      if (!saved && !await confirmFolder(client, project.path)) return;
      const projectId = saved?.id ?? (await client.request("project.add", { path: project.path, pin: false })).id;
      if (action === "defaults") setDefaultsId(projectId);
      if (action === "scripts") setScriptsId(projectId);
      if (action === "pin") await client.request("project.pin", { projectId, pinned: !saved?.pinned });
      if (action === "hide") await client.request("project.hide", { projectId });
      // The sidebar doesn't load team details when integrations are off. Their databases still exist.
      if (action === "delete") setTeams(await client.request("team.list", { projectId }));
    } catch (err) { setError(errorText(err)); }
  }
  return <>
    <Popover side="bottom" align="end" width={200} trigger={({ toggle }) =>
      <IconButton className="project-add" label={`Folder actions for ${project.name}`}
        title="Folder actions" onClick={toggle}><Ellipsis size={14} /></IconButton>}>
      {close => <Menu role="menu" items={[
        ...(onImport ? [{ id: "import", label: "Chats from your CLIs…" }] : []),
        { id: "pin", label: saved?.pinned ? "Unpin" : "Pin to top" },
        ...(saved && !saved.discovered ? [{ id: "scripts", label: "Project scripts…" }] : []),
        { id: "defaults", label: "Project defaults\u2026" },
        { id: "hide", label: "Hide folder", description: "Remove from the sidebar" },
        ...(saved ? [{ id: "delete", label: "Delete folder…", danger: true, separatorBefore: true }] : []),
      ]} onSelect={id => { close(); if (id === "import") onImport?.(); else void run(id); }} />}
    </Popover>
    {scriptsId && <ScriptsSheet projectId={scriptsId} close={() => setScriptsId(undefined)} />}
    {defaultsId && <Sheet title={project.name + " defaults"} onClose={() => setDefaultsId(undefined)}>
      <SessionDefaults project={{ id: defaultsId, path: project.path }} />
    </Sheet>}
    {teams && saved && <DeleteFolderSheet project={saved} teams={teams} onClose={() => setTeams(null)} />}
    {error && <Sheet title="Folder action failed" onClose={() => setError("")}><p role="alert" className="sheet-error">{error}</p></Sheet>}
  </>;
}

export function DeleteFolderSheet({ project, teams, onClose }: { project: Project; teams: Team[]; onClose(): void }) {
  const client = useConnection(s => s.client);
  const { pending: busy, error, act: perform } = useAction();
  const [confirmed, setConfirmed] = useState(teams);
  async function remove() {
    if (!client || busy) return;
    await perform(async () => {
      try {
        await client.request("project.delete", { projectId: project.id, confirmedTeamIds: confirmed.map(t => t.id) });
        onClose();
      } catch (err) {
        try { setConfirmed(await client.request("team.list", { projectId: project.id })); } catch { /* Can retry the confirmation. */ }
        throw err;
      }
    });
  }
  return <Sheet title="Delete folder from Terret?" confirm busy={busy} onClose={onClose}>
    <p className="sheet-text">Permanently delete all conversations, shared memory and checkpoints for “{project.name}” from Terret?</p>
    <p className="sheet-text sheet-note selectable"><PrivatePath path={project.path} /></p>
    {confirmed.length > 0 && <>
      <p className="sheet-text">This also deletes these teams and their databases.</p>
      <ul className="sheet-text">{confirmed.map(t => <li key={t.id}>{t.name}</li>)}</ul>
    </>}
    <p className="sheet-text sheet-note">Your project files and the conversations in your CLIs are kept.</p>
    {error && <p role="alert" className="sheet-text sheet-error">{error}</p>}
    <SheetActions><Button variant="destructive" disabled={busy || !client} onClick={() => void remove()}>
      {busy ? "Deleting…" : "Delete folder"}
    </Button></SheetActions>
  </Sheet>;
}
