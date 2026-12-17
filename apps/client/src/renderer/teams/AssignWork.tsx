import type { TeamDetail, TeamTask } from "@terret/protocol";
import { ChevronDown } from "lucide-react";
import { useConnection } from "../state/connection.ts";
import { Menu, Popover } from "../ui/Popover.tsx";
import { Button } from "../ui/primitives.tsx";
import { useAction } from "../ui/use-action.ts";

export function AssignWork({ team, task, kind = "task", id = task.id, owner, label, disabled }: {
  team: TeamDetail; task: TeamTask; kind?: "task" | "chunk" | "review"; id?: string; owner: string | null; label: string; disabled?: boolean;
}) {
  const client = useConnection(s => s.client)!;
  const act = useAction();
  const candidates = team.members.filter(m => m.sessionId !== owner && m.permissions.includes(kind === "review" ? "review" : "implement") &&
    (kind !== "review" || (!task.implementedBy.includes(m.sessionId) && !task.submission?.overlaps.some(o => o.agent === m.sessionId && o.certainty === "certain"))));
  return <><Popover side="bottom" align="end" width={205} trigger={({ toggle }) =>
    <Button variant="gray" disabled={disabled || act.pending} onClick={toggle}>{label}<ChevronDown size={12} /></Button>}>
    {close => candidates.length ? <Menu items={candidates.map(m => ({ id: m.sessionId, label: m.displayName }))} onSelect={agent => {
      close();
      void act.act(() => client.request("team.workAction", { teamId: team.id, action: { type: "assign", kind, id, expectedOwner: owner, agent } }));
    }} /> : <p className="team-blank">No eligible agents.</p>}
  </Popover>{act.error && <p className="sheet-error" role="alert">{act.error}</p>}</>;
}
