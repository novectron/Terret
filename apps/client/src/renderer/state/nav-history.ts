import { create } from "zustand";
import { useTeams } from "./teams.ts";
import { useWorkspace, type WorkspaceStore } from "./workspace.ts";

type Place = Pick<WorkspaceStore, "selectedSessionId" | "selectedTeamId" | "screen">;
type NavHistory = { past: Place[]; future: Place[] };

const LIMIT = 50;
export const useNavHistory = create<NavHistory>(() => ({ past: [], future: [] }));
let moving = false;

const placeOf = ({ selectedSessionId, selectedTeamId, screen }: Place): Place => ({ selectedSessionId, selectedTeamId, screen });
const same = (a: Place, b: Place) =>
  a.selectedSessionId === b.selectedSessionId && a.selectedTeamId === b.selectedTeamId && a.screen === b.screen;

/** Records every change of place until the returned function is called. */
export function bindNavHistory(): () => void {
  return useWorkspace.subscribe((state, previous) => {
    if (moving || same(state, previous)) return;
    useNavHistory.setState(({ past }) => ({ past: [...past, placeOf(previous)].slice(-LIMIT), future: [] }));
  });
}

/** The latest place in a list that still exists and isn't already open. */
function reachable(places: Place[], state: WorkspaceStore, teams: Record<string, unknown>) {
  return places.findLastIndex(place => !same(place, state) &&
    (!place.selectedSessionId || !!state.sessions[place.selectedSessionId]) &&
    (!place.selectedTeamId || !!teams[place.selectedTeamId]));
}

export function useCanNavigate(direction: keyof NavHistory) {
  const places = useNavHistory(s => s[direction]);
  const teams = useTeams(s => s.teams);
  return useWorkspace(s => reachable(places, s, teams) >= 0);
}

export function navigateHistory(direction: keyof NavHistory) {
  const history = useNavHistory.getState(), workspace = useWorkspace.getState();
  const places = history[direction], other = direction === "past" ? "future" : "past";
  const index = reachable(places, workspace, useTeams.getState().teams);
  const place = places[index];
  if (!place) return;
  moving = true;
  try {
    if (place.screen) workspace.openScreen(place.screen);
    else if (place.selectedTeamId) workspace.selectTeam(place.selectedTeamId);
    else workspace.select(place.selectedSessionId);
  } finally { moving = false; }
  useNavHistory.setState({ [direction]: places.slice(0, index), [other]: [...history[other], placeOf(workspace)] });
}
