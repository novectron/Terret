import { queuedRefresh } from "./queued-refresh.ts";
import type { TerretClient } from "@terret/client-sdk";
import { ErrorCode, RpcError, TeamDetail, type NeedsYouItem, type NotificationOf, type TeamDecision } from "@terret/protocol";
import { create } from "zustand";
import { useWorkspace } from "./workspace.ts";
import { useUi } from "./ui.ts";

type TeamState = { detail: TeamDetail; decisions: TeamDecision[]; needs: NeedsYouItem[] };
type TeamStore = { teams: Record<string, TeamState>; error: string | null; retry(): void };
export const useTeams = create<TeamStore>(() => ({ teams: {}, error: null, retry() {} }));

export function canArchiveTeam(team: TeamDetail) {
  return team.members.every(m => (team.state === "done" || m.held) && m.presence !== "working" && !m.requests.length);
}

/** Members are listed even when their archived session is absent from the workspace. */
export function bindTeams(client: TerretClient): () => void {
  let directory = true;
  const pending = new Set<string>();
  const activities = new Map<string, NotificationOf<"team.memberActivity">>();
  const queue = queuedRefresh(async () => {
    const ids = new Set(pending);
    pending.clear();
    const updates = [...activities.values()];
    activities.clear();
    let listed: string[] | undefined;
    if (directory) {
      directory = false;
      listed = (await client.request("team.list")).map(t => t.id);
      for (const id of listed) ids.add(id);
    }
    const fresh = await Promise.all([...ids].filter(id => !listed || listed.includes(id)).map(async teamId => {
      try {
        const [detail, decisions, needs] = await Promise.all([
          client.request("team.get", { teamId }), client.request("team.decisions", { teamId }), client.request("needsYou.list", { teamId }),
        ]);
        return { teamId, data: { detail: TeamDetail.parse(detail), decisions, needs } };
      } catch (err) {
        if (err instanceof RpcError && err.code === ErrorCode.NotFound) return { teamId, data: null };
        throw err;
      }
    }));
    if (!queue.active) return;
    useTeams.setState(state => {
      const teams = { ...state.teams };
      if (listed) for (const id of Object.keys(teams)) if (!listed.includes(id)) delete teams[id];
      for (const { teamId, data } of fresh) {
        if (data) teams[teamId] = data;
        else delete teams[teamId];
      }
      for (const { teamId, sessionId, activity } of updates) {
        const team = teams[teamId];
        if (!team || ids.has(teamId)) continue;
        const members = team.detail.members.map(member => member.sessionId === sessionId
          ? { ...member, activity: activity ?? undefined } : member);
        teams[teamId] = { ...team, detail: { ...team.detail, members } };
      }
      return { teams, ...(listed || ids.size ? { error: null } : {}) };
    });
    // A resumed team must be visible again, including after a reconnect.
    const ui = useUi.getState();
    const current = useTeams.getState().teams;
    for (const id of ui.archivedTeams) {
      if (!listed && !ids.has(id)) continue;
      if (!current[id] || !canArchiveTeam(current[id].detail)) ui.setTeamArchived(id, false);
    }
    const selected = useWorkspace.getState().selectedTeamId;
    if (selected && (listed || ids.has(selected)) && !useTeams.getState().teams[selected] && !pending.has(selected)) {
      useWorkspace.getState().select(null);
    }
  }, error => useTeams.setState({ error }));
  const reload = () => { directory = true; void queue.refresh(); };
  const update = ({ teamId }: { teamId: string }) => { pending.add(teamId); void queue.refresh(); };
  useTeams.setState({ retry: reload });
  const offs = [client.on("project.updated", reload), client.on("team.updated", update), client.on("needsYou.updated", update),
    client.on("team.memberActivity", event => { activities.set(event.sessionId, event); void queue.refresh(); })];
  if (client.state === "open") reload();
  return () => {
    queue.dispose();
    offs.forEach(off => off());
    useTeams.setState({ teams: {}, error: null, retry() {} });
  };
}
