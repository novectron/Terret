import { AlertTriangle } from "lucide-react";
import type { TeamDetail } from "@terret/protocol";
import { useConnection } from "../state/connection.ts";
import { useWorkspace } from "../state/workspace.ts";
import { Button } from "../ui/primitives.tsx";
import { useAction } from "../ui/use-action.ts";
import { threadName } from "./TeamBits.tsx";

export function DeliveryWarnings({ team }: { team: TeamDetail }) {
  const client = useConnection(s => s.client);
  const { pending, error, act } = useAction();
  return <div className="delivery-warnings" aria-live="polite">
    {team.unconfirmed?.map(({ dispatchId, sessionId, thread, number }) => {
      const member = team.members.find(m => m.sessionId === sessionId);
      if (!member) return null;
      const source = team.threads.find(t => t.name === thread);
      return <div className="delivery-warning" key={dispatchId}>
        <AlertTriangle size={14} aria-hidden />
        <div>Delivery to {member.displayName} unconfirmed{source && ` · ${threadName(source, team)}`}{number && ` #${number}`}
          <div className="team-meta">Resending may deliver the message twice.</div>
        </div>
        <Button className="team-link" onClick={() => useWorkspace.getState().select(sessionId)}>View conversation</Button>
        <Button variant="gray" disabled={pending || !client || member.held || team.state === "done"}
          onClick={() => void act(() => client!.request("team.resend", { teamId: team.id, sessionId, dispatchId }))}>Resend</Button>
      </div>;
    })}
    {error && <p className="team-inline-error" role="alert">{error}</p>}
  </div>;
}
