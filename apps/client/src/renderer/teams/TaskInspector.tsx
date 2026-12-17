import type { TeamDetail, TeamTask } from "@terret/protocol";
import { Check, ChevronRight, GitPullRequest, X } from "lucide-react";
import { useState } from "react";
import { useConnection } from "../state/connection.ts";
import { dispatchShortcut, useShortcutOverrides } from "../state/shortcuts.ts";
import { Button } from "../ui/primitives.tsx";
import { useAction } from "../ui/use-action.ts";
import { AssignWork } from "./AssignWork.tsx";
import { MergeAction } from "./MergeAction.tsx";
import { memberName } from "./review.ts";
import { TaskFolder, useFolderEstimate } from "./TaskFolder.tsx";
import { finished, owners, taskStatus } from "./task-status.ts";
import { mergeableRevision } from "./workspace-view.ts";

/** One task: its actions, then everything that decides whether it is done. */
export function TaskInspector({ task: t, team, selectTask, openThread, openSubmission }: {
  team: TeamDetail; task: TeamTask; selectTask(id: string | null): void; openThread(name: string): void; openSubmission(id: string): void;
}) {
  const overrides = useShortcutOverrides();
  const client = useConnection(s => s.client)!;
  const act = useAction();
  const [dismissReason, setDismissReason] = useState<string | null>(null);
  const estimate = useFolderEstimate(team, t);
  const waiting = t.workspace === "worktree" && ((estimate.needed && !estimate.value?.allowed) || t.worktree?.state === "removing");
  const active = !finished(t);
  const status = taskStatus(t);
  const verdict = (criterion: string) => t.reviewCriteria.find(c => c.criterion === criterion)?.passed;
  const parent = t.parent && team.tasks.find(p => p.id === t.parent);
  const accepted = mergeableRevision(t);
  const deps = t.dependencies.map(id => team.tasks.find(o => o.id === id)).filter(Boolean) as TeamTask[];
  return <div className="inspector-body" role="group" aria-label={t.title}
    onKeyDown={e => dispatchShortcut(e.nativeEvent, overrides, { closeTask: () => selectTask(null) })}>
    <div className="inspector-actions">
      {accepted && <MergeAction key={accepted} teamId={team.id} task={{ id: t.id, title: t.title, revision: accepted }} filled />}
      {t.submission && <Button variant={!accepted && t.reviews.some(r => r.reviewer === null && r.state === "claimed" && !r.stale) ? "filled" : "gray"} onClick={() => openSubmission(t.submission!.id)}>
        <GitPullRequest size={14} />View submission</Button>}
      {active && (t.implementors.length ? t.implementors : [null]).map(owner => <AssignWork key={owner ?? "assign"} team={team} task={t} owner={owner}
        disabled={waiting}
        label={owner ? (t.implementors.length > 1 ? "Reassign " + memberName(team, owner) : "Reassign") : "Assign"} />)}
      {!active && <Button disabled={act.pending} onClick={() => void act.act(() =>
        client.request("team.workAction", { teamId: team.id, action: { type: "reopen", id: t.id } }))}>Reopen</Button>}
      {t.state !== "dismissed" && dismissReason === null && <Button disabled={act.pending} onClick={() => setDismissReason("")}>Dismiss task…</Button>}
    </div>
    {t.state !== "dismissed" && dismissReason !== null && <div>
      <textarea className="request-input" aria-label="Reason for dismissing task" placeholder="Why should this task close?" rows={3}
        value={dismissReason} onChange={e => setDismissReason(e.target.value)} />
      <div className="work-actions">
        <Button onClick={() => setDismissReason(null)} disabled={act.pending}>Cancel</Button>
        <Button variant="filled" disabled={act.pending || !dismissReason.trim()} onClick={() => void act.act(async () => {
          await client.request("team.workAction", { teamId: team.id, action: { type: "dismiss", id: t.id, reason: dismissReason.trim() } });
          setDismissReason(null);
        })}>Dismiss task</Button>
      </div>
    </div>}
    {act.error && <p className="sheet-error" role="alert">{act.error}</p>}
    <h3 className="inspector-title selectable">{t.title}</h3>
    <p className="inspector-status"><span className="status-dot" data-task={status.tone} aria-hidden />{status.label} · {owners(team, t)}</p>
      {parent && <section className="inspector-section"><h3>Fixes a finding in</h3>
        <button type="button" className="inspector-link" onClick={() => selectTask(parent.id)}>{parent.title}<ChevronRight size={13} /></button></section>}
      <section className="inspector-section"><h3>Acceptance criteria</h3>
        <ul className="criteria-list">{t.acceptanceCriteria.map(c => {
          const passed = verdict(c);
          return <li key={c} data-verdict={passed === undefined ? undefined : passed ? "pass" : "fail"}>
            <span className="criterion-mark" role="img" aria-label={passed === undefined ? "Not reviewed" : passed ? "Passed" : "Failed"} title={passed === undefined ? "Not reviewed yet" : undefined}>
              {passed === undefined ? null : passed ? <Check size={13} strokeWidth={2.5} /> : <X size={13} strokeWidth={2.5} />}</span>
            <span className="selectable">{c}</span></li>;
        })}</ul></section>
      {(t.deliver || !!t.reviews.length) && <section className="inspector-section"><h3>Reviews</h3>
        {t.requiredReviewers && <p className="team-meta">{t.requiredReviewers.length
          ? "Required reviewers · " + t.requiredReviewers.map(id => memberName(team, id)).join(", ")
          : "No peer reviews required"}</p>}
        {t.reviews.map(r => <button type="button" key={r.id} className="inspector-link" onClick={() => openSubmission(r.submissionId)}>
          <span>{r.reviewer ? memberName(team, r.reviewer) : "You"}</span>
          <span className="inspector-value">{r.stale ? "Outdated" : r.state === "claimed" ? "Reviewing" : r.state === "released" ? "Released" :
            r.effectivePassed ? "Passed" : "Changes requested"}</span><ChevronRight size={13} /></button>)}
      </section>}
      {!!t.findings.length && <section className="inspector-section"><h3>Findings</h3>
        {t.findings.map(f => <button type="button" key={f.id} className="inspector-link" title={f.evidence} onClick={() => selectTask(f.child)}>
          <span>{f.description}</span><span className="inspector-value">{f.state === "resolved" ? "Fixed" : f.state === "dismissed" ? "Dismissed" :
            (() => { const child = team.tasks.find(c => c.id === f.child); return child ? taskStatus(child).label : "Open"; })()}</span>
          <ChevronRight size={13} /></button>)}
      </section>}
      {!!t.chunks.length && <section className="inspector-section"><h3>Parts</h3>
        {t.chunks.map(c => <div className="inspector-row" key={c.id}>
          <span>{c.title}</span><span className="inspector-value">{c.dismissed ? "Dismissed" : c.owner ? memberName(team, c.owner) : "Unassigned"}</span>
          {c.submissionId ? <Button onClick={() => openSubmission(c.submissionId!)}>View</Button> : active &&
            <AssignWork team={team} task={t} kind="chunk" id={c.id} owner={c.owner} disabled={waiting} label={c.owner ? "Reassign" : "Assign"} />}
        </div>)}</section>}
      {!!deps.length && <section className="inspector-section"><h3>Depends on</h3>
        {deps.map(d => <button type="button" key={d.id} className="inspector-link" onClick={() => selectTask(d.id)}>
          <span>{d.title}</span><span className="inspector-value">{t.flaggedDependencies.includes(d.id) && d.state !== "dismissed" ? "Reopened" : taskStatus(d).label}</span>
          <ChevronRight size={13} /></button>)}</section>}
      <TaskFolder team={team} task={t} estimate={estimate} />
      {t.thread && <section className="inspector-section"><h3>Discussion</h3>
        <button type="button" className="inspector-link" onClick={() => openThread(t.thread!)}><span>#{t.thread}</span><ChevronRight size={13} /></button>
      </section>}
  </div>;
}
