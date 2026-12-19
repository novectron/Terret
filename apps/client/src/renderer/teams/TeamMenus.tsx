import { useAction } from "../ui/use-action.ts";
import { TeamRole, type TeamDetail } from "@terret/protocol";
import { ChevronLeft, MoreHorizontal } from "lucide-react";
import { useEffect, useState } from "react";
import { harnessName } from "../shell/SessionBits.tsx";
import { useConnection } from "../state/connection.ts";
import { useWorkspace } from "../state/workspace.ts";
import { canArchiveTeam } from "../state/teams.ts";
import { useUi } from "../state/ui.ts";
import { Menu, Popover } from "../ui/Popover.tsx";
import { Button, IconButton, Sheet, SheetActions } from "../ui/primitives.tsx";
import type { Member } from "./review.ts";
import { MemberInitial, useReportedAction } from "./TeamBits.tsx";
import { workspaceHelp, workspaceLabels } from "./workspace-view.ts";

/** Settings that change rarely live behind one menu, so the header shows only the work. */
export function TeamMenu({ team }: { team: TeamDetail }) {
  const client = useConnection(s => s.client)!;
  const git = useWorkspace(s => s.git[team.projectId]);
  const loadGit = useWorkspace(s => s.loadGit);
  useEffect(() => { void loadGit(team.projectId); }, [team.projectId, loadGit]);
  const [stopping, setStopping] = useState(false);
  const archived = useUi(s => s.archivedTeams.includes(team.id));
  const canArchive = canArchiveTeam(team);
  const act = useReportedAction();
  const stop = useAction();
  const planning = team.teamMode === "planning";
  const workspace = team.defaultWorkspace;
  const noFolders = !!git && (!git.isRepo || !git.hasCommits);
  return <>
    <Popover side="bottom" align="end" width={300} trigger={({ open, toggle }) =>
      <IconButton icon={MoreHorizontal} label="Team options" aria-expanded={open} aria-haspopup="menu" aria-busy={act.pending} onClick={toggle} />}>
      {close => <Menu role="menu" items={[
        { id: "planning" as const, label: "Planning", description: "Agents agree on a plan before changing the project.", selected: planning, disabled: act.pending },
        ...(["shared", "worktree"] as const).map(id => ({
          id, label: workspaceLabels[id], selected: id === workspace, radio: true, disabled: act.pending || (id === "worktree" && noFolders), section: "Where agents work",
          description: id === "worktree" && noFolders ? "Needs a Git project with a commit." : workspaceHelp[id],
        })),
        { id: "archive" as const, label: archived ? "Restore team" : "Archive team", disabled: !archived && !canArchive,
          description: archived ? "Show this team in the sidebar." : canArchive ? "Move to Archive on this device. Keep all chats and tasks." : "Stop the team or finish its work first." },
        { id: "stop" as const, label: "Stop team…", description: "Interrupt every agent and hold their deliveries.", danger: true,
          disabled: !team.members.length},
      ]} onSelect={id => {
        close();
        if (id === "archive") {
          useUi.getState().setTeamArchived(team.id, !archived);
          if (!archived) useWorkspace.getState().openScreen("archive");
        } else if (id === "stop") setStopping(true);
        else if (id === "planning") void act.act(() => client.request("team.setPlanning", { teamId: team.id, scope: "team", on: !planning }));
        else if (id !== workspace) void act.act(() => client.request("team.setWorkspace", { teamId: team.id, workspace: id }));
      }} />}
    </Popover>
    {stopping && <Sheet title="Stop the team?" confirm busy={stop.pending} onClose={() => { stop.reset(); setStopping(false); }}>
      <p className="sheet-text">Every agent stops its current turn and is held. Resume each one from its avatar.</p>
      {stop.error && <p className="sheet-error" role="alert">{stop.error}</p>}
      <SheetActions><Button variant="destructive" disabled={stop.pending} onClick={() => void stop.act(async () => {
        await client.request("team.stop", { teamId: team.id }); setStopping(false);
      })}>Stop team</Button></SheetActions>
    </Sheet>}
  </>;
}

const roleHelp: Record<TeamRole, string> = {
  Contributor: "Implements and reviews work.", Implementor: "Implements tasks and chunks.",
  Reviewer: "Reviews work and records findings.", Administrator: "Implements, reviews and supervises.",
  Supervisor: "Supervises work and decides proposals.",
};

/** Agents beyond the first few. Picking one shows the same card and actions as its avatar would. */
export function MemberOverflow({ team, members, viewDMs, message }: { team: TeamDetail; members: Member[]; viewDMs(id: string): void; message(name: string): void }) {
  const [picked, setPicked] = useState<string | null>(null);
  const [removing, setRemoving] = useState<Member | null>(null);
  const { act: run } = useReportedAction();
  const member = members.find(m => m.sessionId === picked);
  // The chip carries the most urgent state of the agents it hides.
  const urgent = (["error", "blocked", "held"] as const).find(p => members.some(m => m.presence === p));
  const attention = members.filter(m => m.presence === "error" || m.presence === "blocked" || m.presence === "held").length;
  return <>
    <Popover side="bottom" align="end" width={288} trigger={({ open, toggle }) =>
      <button type="button" className="member-avatar member-more" aria-expanded={open} aria-haspopup="dialog"
        aria-label={members.length + " more agents" + (attention ? ", " + attention + " need" + (attention === 1 ? "s" : "") + " attention" : "")} title={members.map(m => m.displayName).join(", ")}
        onClick={() => { setPicked(null); toggle(); }}>
        <span className="member-more-chip">+{members.length}</span>
        {urgent && <span className="status-dot" data-presence={urgent} />}
      </button>}>
      {close => member ? <MemberPanel key={member.sessionId} team={team} member={member} viewDMs={viewDMs} message={message} close={close} back={() => setPicked(null)}
        remove={() => setRemoving(member)} run={run} /> :
        <Menu role="menu" items={members.map(m => ({ id: m.sessionId, label: m.displayName,
          description: m.activity ?? m.presence[0]!.toUpperCase() + m.presence.slice(1) }))} onSelect={setPicked} />}
    </Popover>
    {removing && <RemoveSheet team={team} member={removing} close={() => setRemoving(null)} />}
  </>;
}

/** An avatar with its presence; the popover holds everything about that agent. */
export function MemberButton({ team, member: m, viewDMs, message }: { team: TeamDetail; member: Member; viewDMs(id: string): void; message(name: string): void }) {
  const [removing, setRemoving] = useState(false);
  const { act: run } = useReportedAction();
  const status = m.activity ?? m.presence[0]!.toUpperCase() + m.presence.slice(1);
  return <>
    <Popover side="bottom" align="end" width={288} trigger={({ open, toggle }) =>
      <button type="button" className="member-avatar" aria-expanded={open} aria-haspopup="dialog" title={m.displayName + " · " + status}
        aria-label={m.displayName + ", " + status} onClick={toggle}>
        <MemberInitial name={m.displayName} />
        <span className="status-dot" data-presence={m.presence} />
      </button>}>
      {close => <MemberPanel team={team} member={m} viewDMs={viewDMs} message={message} close={close} remove={() => setRemoving(true)} run={run} />}
    </Popover>
    {removing && <RemoveSheet team={team} member={m} close={() => setRemoving(false)} />}
  </>;
}

/** The agent card and its actions, shared by avatars and the overflow list. */
function MemberPanel({ team, member: m, viewDMs, message, close, remove, run, back }: {
  team: TeamDetail; member: Member; viewDMs(id: string): void; message(name: string): void; close(): void; remove(): void;
  /** Set when the card was opened from the overflow list. */
  back?(): void;
  /** Owned by the avatar, which outlives this panel, so a failure after closing still reaches the header. */
  run(action: () => Promise<unknown>): Promise<void>;
}) {
  const client = useConnection(s => s.client)!;
  const select = useWorkspace(s => s.select);
  const [roles, setRoles] = useState(false);
  const status = m.activity ?? m.presence[0]!.toUpperCase() + m.presence.slice(1);
  if (roles) return <Menu key="roles" header={"Role for " + m.displayName} items={TeamRole.options.map(id => ({
    id, label: id, description: roleHelp[id], selected: id === m.role,
  }))} onSelect={role => {
    close();
    if (role !== m.role) void run(() => client.request("team.setRole", { teamId: team.id, sessionId: m.sessionId, role }));
  }} />;
  return <>
    {back && <button type="button" className="member-back" onClick={back}><ChevronLeft size={14} />All agents</button>}
    <div className="member-card">
      <MemberInitial name={m.displayName} />
      <div><strong>{m.displayName}</strong>
        <span>{[m.role, harnessName(m.harness)].filter(Boolean).join(" · ")}</span>
        {m.model && <span>{m.model}</span>}
        <span className="member-status"><span className="status-dot" data-presence={m.presence} />{status}</span>
      </div>
    </div>
    <Menu key="actions" role="menu" items={[
      { id: "message", label: "Message " + m.displayName, description: "Mention " + m.displayName + " in General." },
      ...team.threads.some(t => t.dm && t.members.includes(m.sessionId))
        ? [{ id: "dm", label: "View " + m.displayName + "'s DMs", description: "Private threads between " + m.displayName + " and other agents." }] : [],
      { id: "native", label: "Open " + m.displayName + "'s session", description: "Its own chat, outside the team." },
      { id: "role", label: "Change role…", disabled: !m.role },
      { id: "hold", label: m.held ? "Resume" : "Hold", description: m.held ? "Send team messages to this agent again." : "Stop sending team messages until you resume." },
      { id: "resume", label: "Resume after usage limit", description: "Continue automatically when the limit resets.", selected: m.autoResume, separatorBefore: true },
      { id: "remove", label: "Remove from team…", danger: true, separatorBefore: true },
    ]} onSelect={id => {
      if (id === "role") { setRoles(true); return; }
      close();
      if (id === "native") select(m.sessionId);
      if (id === "dm") viewDMs(m.sessionId);
      if (id === "message") message(m.displayName);
      if (id === "hold") void run(() => client.request(m.held ? "team.resume" : "team.hold", { sessionId: m.sessionId }));
      if (id === "remove") remove();
      if (id === "resume") void run(() => client.request("session.setAutoResume", { sessionId: m.sessionId, autoResume: !m.autoResume }));
    }} />
  </>;
}

function RemoveSheet({ team, member: m, close }: { team: TeamDetail; member: Member; close(): void }) {
  const client = useConnection(s => s.client)!;
  const { pending: busy, error, act: run } = useAction();
  return <Sheet title={"Remove " + m.displayName + "?"} confirm busy={busy} onClose={close}>
    <p className="sheet-text">The agent leaves the team. Its conversation stays available as a project session.</p>
    {error && <p className="sheet-error" role="alert">{error}</p>}
    <SheetActions><Button variant="destructive" disabled={busy} onClick={() => void run(async () => {
      await client.request("team.removeMember", { teamId: team.id, sessionId: m.sessionId }); close();
    })}>{busy ? "Removing…" : "Remove agent"}</Button></SheetActions>
  </Sheet>;
}
