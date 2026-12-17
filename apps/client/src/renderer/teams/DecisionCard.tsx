import { useAction } from "../ui/use-action.ts";
import type { TeamDecision, TeamDetail } from "@terret/protocol";
import { useLayoutEffect, useRef, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { Button } from "../ui/primitives.tsx";
import { arbitration, disputedFinding, planReview, ruledBy, voteSummary, whoCanDecide } from "./decision-view.ts";
import { awaitsRuling, decisionText, decisionTitle, memberName } from "./review.ts";
import { MergeList } from "./MergeAction.tsx";

export function DecisionCard({ team, decision, selection, focused, openThread, openTask }: {
  team: TeamDetail; decision: TeamDecision; focused?: boolean; selection?: { id: string } | null; openThread(name: string): void;
  openTask?(id: string): void;
}) {
  const client = useConnection(s => s.client)!;
  const { pending: busy, error, act: run } = useAction();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [declineReason, setDeclineReason] = useState<string | null>(null);
  const article = useRef<HTMLElement>(null);
  const selected = focused || selection?.id === decision.id;
  useLayoutEffect(() => {
    if (!selected || !article.current) return;
    const group = article.current.closest("details");
    if (group) group.open = true;
    article.current.focus({ preventScroll: true });
    article.current.scrollIntoView({ block: "center" });
  }, [selected, selection]);
  const { raiser, vote } = decision;
  const finish = decision.kind === "finish";
  const deliver = team.tasks.find(t => t.id === decision.deliverTaskId);
  const who = raiser.kind === "user" ? "You" : memberName(team, raiser.id);
  const open = decision.state === "open";
  const decider = whoCanDecide(team, decision);
  const by = ruledBy(team, decision);
  const plan = planReview(decision, team.tasks);
  const finding = disputedFinding(team, decision);
  const body = plan ? plan.text ?? "" : finding?.description ?? decisionText(team, decision);
  const arbitrator = arbitration(team, decision);
  const unmerged = decision.unmergedTasks;
  const rule = (approve: boolean) => void run(async () => {
    const ruling = { approve, ...(approve && editing && { goalText: text.trim() }),
      ...(!approve && declineReason !== null && { reason: declineReason.trim() }) };
    await client.request("team.rule", { teamId: team.id, decisionId: decision.id, ...ruling });
    setEditing(false);
    setDeclineReason(null);
  });
  const controls = awaitsRuling(decision) && <div className="decision-actions">
    {decision.kind === "goal" && <Button disabled={busy} onClick={() => { setText(body); setEditing(!editing); }}>{editing ? "Cancel edit" : "Edit Goal"}</Button>}
    {declineReason !== null ?
      <><Button disabled={busy} onClick={() => setDeclineReason(null)}>Cancel</Button>
        <Button variant={selected || plan ? "filled" : "gray"} disabled={busy || !declineReason.trim()} onClick={() => rule(false)}>Decline answer</Button></> :
      <><Button variant="gray" disabled={busy} onClick={() => finish ? setDeclineReason("") : rule(false)}>{finding ? "Dismiss finding" : finish ? "Decline" : "Reject"}</Button>
        <Button variant={selected || plan ? "filled" : "gray"} disabled={busy || (editing && !text.trim())} onClick={() => rule(true)}>{finding ? "Uphold finding" : plan ? "Approve tasks" : editing ? "Save and approve" : "Approve"}</Button></>}
  </div>;
  return <article className="team-decision" ref={article} tabIndex={selected ? -1 : undefined} data-selected={selected || undefined}>
    <div className="decision-head">{plan && open ? <span /> : <strong>{decision.kind === "goal" && !open ? "Goal" : decisionTitle(decision)}</strong>}
      <span className="team-meta">{open ? decision.escalated ? "Escalated" : "Proposed by " + who : decision.state}</span></div>
    {editing && open ? <textarea className="request-input goal-edit" aria-label="Edit Goal" rows={4} value={text} onChange={e => setText(e.target.value)} /> :
      <>{body && <p className="decision-text selectable">{body}</p>}
        {finding && <p className="decision-evidence selectable">{finding.evidence}</p>}</>}
    <div className="decision-meta">
      {open ? decider && decider !== "You" && <span>Can decide <strong className="decision-chip">{decider}</strong></span> :
        by && <span>Decided by <strong className="decision-chip">{by}</strong></span>}
      {arbitrator && <span>{arbitrator}</span>}
      {decision.thread && <Button className="team-link" onClick={() => openThread(decision.thread!)}>Open decision thread</Button>}
      {deliver && openTask && <Button className="team-link" onClick={() => openTask(deliver.id)}>View deliver task</Button>}
      {finish && open && !decision.readyForApproval && <span>{deliver?.state === "complete" ? "Waiting for other work" : "Deliver task open"}</span>}
    </div>
    {vote && <VoteBreakdown team={team} vote={vote} />}
    {plan && <ol className="plan-tasks selectable" aria-label="Proposed tasks">{plan.tasks.map((t, i) => <li key={i}>
      <strong>{t.title}</strong><ul aria-label="Acceptance criteria">{t.criteria.map(c => <li key={c}>{c}</li>)}</ul>
      {!!t.dependencies.length && <p className="team-meta">Depends on {t.dependencies.map(dep => "step" in dep ? "step " + dep.step : "“" + dep.title + "”").join(", ")}</p>}
    </li>)}</ol>}
    {decision.reason && <p className="decision-evidence selectable">{decision.reason}</p>}
    {open && decision.kind === "finish" && !!unmerged?.length && <div className="finish-unmerged">
      <strong>Accepted, awaiting merge</strong><MergeList teamId={team.id} tasks={unmerged} />
    </div>}
    {awaitsRuling(decision) && declineReason !== null && <textarea className="request-input goal-edit" aria-label="Reason for declining" placeholder="What should the team change?"
      rows={3} value={declineReason} onChange={e => setDeclineReason(e.target.value)} />}
    {controls && (decider === "You" ? controls : <details className="decision-override"><summary>You can rule directly</summary>{controls}</details>)}
    {open && vote?.state === "open" && (decision.kind === "plan" || decision.kind === "join") &&
      <Button className="team-link decision-takeover" disabled={busy} onClick={() => void run(() => client.request("team.escalate", {
        teamId: team.id, decisionId: decision.id,
      }))}>{decision.kind === "plan" ? "End vote and decide directly" : "Take over decision"}</Button>}
    {error && <p className="sheet-error" role="alert">{error}</p>}
  </article>;
}

function VoteBreakdown({ team, vote }: { team: TeamDetail; vote: NonNullable<TeamDecision["vote"]> }) {
  const { tally, unanswered } = voteSummary(team, vote);
  return <div className="vote-breakdown"><details className="vote-details"><summary>Vote {vote.state} · {tally}</summary>
    {vote.answers.length ? vote.answers.map(a => <div key={a.agent}>{memberName(team, a.agent)} · {a.answer}{a.reason && " · " + a.reason}</div>) :
      <div>No answers recorded.</div>}
  </details>{!!unanswered.length && <p className="team-meta">{vote.state === "open" ? "Waiting for " : "No answer from "}{unanswered.join(", ")}</p>}</div>;
}
