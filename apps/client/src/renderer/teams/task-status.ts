import type { TeamDetail, TeamTask } from "@terret/protocol";
import { memberName } from "./review.ts";
import { stateLabel } from "./work-view.ts";
import { folderLabels, folderState } from "./workspace-view.ts";

/** The state a person cares about: folder outcomes replace "Complete" for work that still has to land. */
export function taskStatus(t: TeamTask) {
  const state = folderState(t);
  const merged = state === "removed" && t.acceptedRevision && t.acceptedRevision === t.mergedRevision;
  const disposition = merged ? "merged" : state;
  if (!t.parent && (disposition === "accepted" || disposition === "merged" || disposition === "removing")) {
    return { label: folderLabels[disposition], tone: disposition === "accepted" || disposition === "removing" ? "in_review" : "complete" };
  }
  // A failed review sends the work back to its implementor; say so rather than "In review".
  if (t.state === "in_review" && t.reviewCriteria.some(c => !c.passed)) return { label: "Changes requested", tone: "in_review" };
  return { label: stateLabel[t.state], tone: t.state };
}

export const owners = (team: TeamDetail, t: TeamTask) => {
  const now = t.implementors.map(id => memberName(team, id));
  if (now.length) return now.join(", ");
  return t.state === "complete" || t.state === "dismissed" ? t.implementedBy.map(id => memberName(team, id)).join(", ") : "Unassigned";
};
export const finished = (t: TeamTask) => t.state === "complete" || t.state === "dismissed";
