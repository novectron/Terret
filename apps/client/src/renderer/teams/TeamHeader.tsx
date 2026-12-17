import type { TeamDetail } from "@terret/protocol";
import { useCallback, useState } from "react";
import { ActiveWorkButton } from "../shell/ActiveWorkButton.tsx";
import { SidebarToggle } from "../shell/SidebarToggle.tsx";
import "../shell/title-bar.css";
import { useWorkspace } from "../state/workspace.ts";
import { FloatingError, HeaderError, teamTitle } from "./TeamBits.tsx";
import { MemberButton, MemberOverflow, TeamMenu } from "./TeamMenus.tsx";

/** What the team is, then its agents and settings. Failures from those controls show below them. */
export function TeamHeader({ team, viewDMs, message }: { team?: TeamDetail; viewDMs(id: string): void; message(name: string): void }) {
  const project = useWorkspace(s => s.projects.find(p => p.id === team?.projectId)?.name);
  const [error, setError] = useState<{ message: string; at: number } | null>(null);
  const clear = useCallback(() => setError(null), []);
  const report = useCallback((message: string) => setError({ message, at: Date.now() }), []);
  const shown = team && team.members.length > 5 ? 4 : 5;
  return <header className="titlebar drag">
    <SidebarToggle />
    <div className="titlebar-center"><div className="titlebar-text">
      <h1 className="titlebar-title" title={team?.name}>{team ? teamTitle(team.name) : "Team"}</h1>
      {project && <p>{project}</p>}
    </div></div>
    {team && <HeaderError.Provider value={report}><div className="titlebar-trailing team-tools no-drag">
      <div className="member-stack" role="group" aria-label="Agents">
        {team.members.slice(0, shown).map(m => <MemberButton key={m.sessionId} team={team} member={m} viewDMs={viewDMs} message={message} />)}
        {team.members.length > shown && <MemberOverflow team={team} members={team.members.slice(shown)} viewDMs={viewDMs} message={message} />}
      </div>
      <ActiveWorkButton />
      <TeamMenu team={team} />
      {error && <FloatingError key={error.at} message={error.message} dismiss={clear} />}
    </div></HeaderError.Provider>}
  </header>;
}
