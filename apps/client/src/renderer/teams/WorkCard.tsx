import { AcceptanceReview } from "./AcceptanceReview.tsx";
import { useAction } from "../ui/use-action.ts";
import type { TeamDetail, WorkApproval } from "@terret/protocol";
import { useConnection } from "../state/connection.ts";
import { Button } from "../ui/primitives.tsx";
import { memberName } from "./review.ts";
import { AssignWork } from "./AssignWork.tsx";

export function WorkCard({ team, work, openTask, openSubmission }: {
  team: TeamDetail; work: WorkApproval; openTask(id: string): void; openSubmission(id: string): void;
}) {
  const client = useConnection(s => s.client)!;
  const act = useAction();
  if (work.kind === "idle_team") return <article className="work-card">
    <strong>The team has stopped</strong><p>Waiting for {work.waitingOn}.</p>
  </article>;
  const task = team.tasks.find(t => t.id === work.taskId);
  if (!task) return null;
  const title = { all_declined: "Everyone declined", review_needed: "Independent review needed",
    changed_since_review: "Changed since review", stuck_claim: "Stuck claim" }[work.kind];
  const sub = work.kind === "stuck_claim" && (task.chunks.find(c => c.id === work.id)?.title ?? work.target);
  return <article className="work-card"><strong>{title}</strong>
    <button className="work-task-link" onClick={() => openTask(task.id)}>{task.title}</button>
    {work.kind === "stuck_claim" && <p>{memberName(team, work.agent)} holds the {sub} claim.</p>}
    {work.kind === "review_needed" && <p>{work.missing === 1 ? "One review" : work.missing + " reviews"} still needed.</p>}
    <div className="work-actions">
      {work.kind === "all_declined" && (task.workspace === "worktree" && task.worktree?.state !== "ready"
        ? <Button variant="gray" onClick={() => openTask(task.id)}>View estimate and assign</Button>
        : <AssignWork team={team} task={task} owner={null} label="Assign" />)}
      {work.kind === "stuck_claim" && <><Button disabled={act.pending} onClick={() => void act.act(() => client.request("team.workAction", {
        teamId: team.id, action: { type: "assign", kind: work.target, id: work.id, expectedOwner: work.agent, agent: null },
      }))}>Release</Button><AssignWork team={team} task={task} kind={work.target} id={work.id} owner={work.agent} label="Reassign" /></>}
      {work.kind === "changed_since_review" && <><Button disabled={act.pending} onClick={() => void act.act(() => client.request("team.workAction", {
        teamId: team.id, action: { type: "reopen", id: task.id },
      }))}>Reopen task</Button><AcceptanceReview key={work.submissionId + "/" + work.tree} teamId={team.id} work={work} /></>}
      {work.kind === "review_needed" && <><Button variant="gray" disabled={act.pending} onClick={() => void act.act(async () => {
        await client.request("team.workAction", { teamId: team.id, action: { type: "claimReview", id: task.id, submissionId: work.submissionId } });
        openSubmission(work.submissionId);
      })}>Review it yourself</Button>
      <Button disabled={act.pending || !work.canWait} title={!work.canWait ? "No eligible independent agent" : undefined}
        onClick={() => void act.act(() => client.request("team.workAction", {
          teamId: team.id, action: { type: "waitForAgent", id: task.id, submissionId: work.submissionId },
        }))}>Wait for an agent</Button></>}
    </div>{act.error && <p className="sheet-error" role="alert">{act.error}</p>}
  </article>;
}
