import type { TeamSuggestionItem } from "@terret/protocol";
import { useAction } from "../ui/use-action.ts";
import { useConnection } from "../state/connection.ts";
import { useUi } from "../state/ui.ts";
import { useWorkspace } from "../state/workspace.ts";
import { Button } from "../ui/primitives.tsx";
import { useTranscriptActions } from "./actions.ts";

export function TeamSuggestion({ item, sessionId }: { item: TeamSuggestionItem; sessionId?: string }) {
  const { client, settings } = useConnection();
  const source = useWorkspace(s => sessionId ? s.sessions[sessionId] : undefined);
  const setTeamSheet = useUi(s => s.setTeamSheet);
  const { teamSuggestionDismissed } = useTranscriptActions();
  const { pending, error, act } = useAction();
  const actionable = (item.state === "offered" || item.state === "open") && settings?.integrations.enabled &&
    settings.integrations.agentTeams && source && !source.teamMember && !source.archived;

  return <section className="team-suggestion" aria-label="Team suggestion">
    <p><strong>{item.agent} suggests making this a team:</strong> {item.reason}</p>
    {actionable && <div className="request-actions">
      {!source.delegatedBy && <Button variant="filled" disabled={pending || !client} onClick={() => void act(async () => {
        if (item.state === "offered") await client!.request("team.acceptSuggestion", { sessionId: source.id, id: item.id });
        setTeamSheet({ projectId: source.projectId, sessionId: source.id, suggestion: { ...item, state: "open" } });
      })}>Review</Button>}
      <Button disabled={pending || !client} onClick={() => void act(async () => {
        await client!.request("team.dismissSuggestion", { sessionId: source.id, id: item.id });
        teamSuggestionDismissed?.(item.id);
      })}>Dismiss</Button>
    </div>}
    {(item.state === "dismissed" || item.state === "created") && <p className="request-reason">{item.state === "dismissed" ? "Dismissed" : "Team created"}</p>}
    {error && <p className="sheet-error" role="alert">{error}</p>}
  </section>;
}
