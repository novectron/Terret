import { IconButton } from "../ui/primitives.tsx";
import type { TeamDetail } from "@terret/protocol";
import { ChevronRight, Users } from "lucide-react";
import { useState } from "react";
import { useWorkspace } from "../state/workspace.ts";
import { teamTitle } from "./TeamBits.tsx";
import { SessionRow } from "../shell/SessionRow.tsx";

export function SidebarTeam({ team }: { team: TeamDetail }) {
  const { selectTeam, selectedTeamId, selectedSessionId, sessions } = useWorkspace();
  const [open, setOpen] = useState(true);
  return <div className="sidebar-team">
    <div className="sidebar-team-head" data-current={selectedTeamId === team.id}>
      <IconButton label={(open ? "Collapse " : "Expand ") + team.name}
        aria-expanded={open} onClick={() => setOpen(!open)}><ChevronRight size={12} className={open ? "chevron is-open" : "chevron"} /></IconButton>
      <button type="button" className="list-row" aria-current={selectedTeamId === team.id} title={team.name}
        onClick={() => selectTeam(team.id)}><Users size={15} className="icon" /><span className="label">{teamTitle(team.name)}</span></button>
    </div>
    {open && <div className="sidebar-members">{team.members.map(m =>
      <SessionRow key={m.sessionId} session={sessions[m.sessionId]} memberSessionId={m.sessionId} title={m.displayName} harness={m.harness}
        selected={selectedSessionId === m.sessionId} presence={m.presence} />)}</div>}
  </div>;
}
