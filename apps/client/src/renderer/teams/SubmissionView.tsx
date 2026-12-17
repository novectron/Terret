import { useAction } from "../ui/use-action.ts";
import type { NeedsYouItem, TeamDetail, TeamSubmission, TeamTask } from "@terret/protocol";
import { ArrowLeft, Check, X } from "lucide-react";
import { useEffect, useReducer, useState } from "react";
import { ChangesPanel } from "../panels/ChangesPanel.tsx";
import { useConnection } from "../state/connection.ts";
import { Button, SegmentedControl } from "../ui/primitives.tsx";
import { memberName } from "./review.ts";
import { editJudgment, reviewCriteria } from "./work-view.ts";
import { FolderPath } from "./TaskFolder.tsx";
import { MergeAction } from "./MergeAction.tsx";
import { mergeableRevision } from "./workspace-view.ts";

type Review = TeamTask["reviews"][number];

export function SubmissionView({ team, id, needs, back }: { team: TeamDetail; id: string; needs: NeedsYouItem[]; back(): void }) {
  const client = useConnection(s => s.client)!;
  const [saved, setSaved] = useState<TeamSubmission>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const act = useAction();
  useEffect(() => {
    let active = true;
    void client.request("team.submission", { teamId: team.id, id }).then(s => { if (active) setSaved(s); },
      (err: Error) => { if (active) setError(err.message); });
    return () => { active = false; };
  }, [client, team.id, id, retry]);
  const s = team.tasks.find(t => t.submission?.id === id)?.submission ?? saved;
  const task = team.tasks.find(t => t.id === s?.task);
  const reviews = task?.reviews.filter(r => r.submissionId === id || (!r.stale && task.submission?.id === id)) ?? [];
  const claim = reviews.find(r => r.reviewer === null && r.state === "claimed" && !r.stale);
  const shortage = needs.some(c => c.work?.kind === "review_needed" && c.work.submissionId === id);
  return <div className="submission-view"><section className="submission-body">
    <Button className="review-back" onClick={back}><ArrowLeft size={14} />Back to tasks</Button>
    {s && task ? <>
      <div className="submission-heading"><h2>{s.chunk ? task.chunks.find(c => c.id === s.chunk)?.title : task.title}</h2>
        <span className="team-meta" title={s.revisionId ? "Revision " + s.revisionId : undefined}>{s.chunk ? "Part submitted" : "Submitted"} by {s.author === "user" ? "you" : memberName(team, s.author)}{s.revisionId ? "" : " · Description only"}</span></div>
      {s.text && <p className="submission-text selectable">{s.text}</p>}
      <NextStep team={team} task={task} submission={s} />
      {claim && <ReviewForm key={claim.id} teamId={team.id} task={task} review={claim} hasRevision={!!s.revisionId} />}
      {s.revisionId && reviews.filter(r => r.reviewer && r.state === "claimed" && !r.stale).map(r =>
        <section className="review-section" key={r.id}><h3>{memberName(team, r.reviewer!)}’s review</h3>
          <ReviewCheckout teamId={team.id} review={r} /></section>)}
      {!claim && shortage && <Button variant="filled" disabled={act.pending} onClick={() => void act.act(() =>
        client.request("team.workAction", { teamId: team.id, action: { type: "claimReview", id: task.id, submissionId: s.id } }))}>Review it yourself</Button>}
      {act.error && <p className="sheet-error" role="alert">{act.error}</p>}
      <section className="review-section"><h3>Files</h3>
        <FileList label="Changed" files={s.declared} empty="No files listed" />
        <FileList label="Also edited" files={s.undeclared} />
        <FileList label="Possibly yours" files={s.suggestions} hint="Declare to include" />
        <FileList label="Edited before the claim" files={s.beforeClaim} />
      </section>
      {(s.overlaps.length > 0 || s.unknownOverlaps.length > 0) && <section className="review-section"><h3>Overlaps</h3>
        {(["certain", "possible"] as const).map(certainty => <FileList key={certainty} label={certainty === "certain" ? "Certain" : "Possible"}
          files={s.overlaps.filter(o => o.certainty === certainty).map(o => o.path + " · " + memberName(team, o.agent))} />)}
        {s.unknownOverlaps.map(o => <p className="team-meta" key={o.sessionId + o.turnId}>Incomplete turn diff for {memberName(team, o.sessionId)}</p>)}
      </section>}
      {reviews.some(r => r.state === "submitted") && <section className="review-section"><h3>Reviews</h3>{reviews.filter(r => r.state === "submitted").map(r =>
        <div key={r.id} className="review-evidence">
          <p className="review-verdict"><strong>{r.reviewer ? memberName(team, r.reviewer) : "You"}</strong>
            <span>{r.stale ? "Outdated" : r.effectivePassed ? "Passed" : "Changes requested"}</span></p>
          <ul className="criteria-list">{r.criteria?.map(c => <li key={c.criterion} data-verdict={c.passed ? "pass" : "fail"}>
            <span className="criterion-mark" role="img" aria-label={c.passed ? "Passed" : "Failed"}>{c.passed ? <Check size={13} strokeWidth={2.5} /> : <X size={13} strokeWidth={2.5} />}</span>
            <span className="selectable">{c.criterion}<small>{c.evidence}</small></span></li>)}</ul>
          {r.checksState && <p className="team-meta">Checks ran with {r.checksState.otherChangedFiles.length === 0 ? "no other changed files" :
            r.checksState.otherChangedFiles.length + " other changed " + (r.checksState.otherChangedFiles.length === 1 ? "file: " : "files: ") + r.checksState.otherChangedFiles.join(", ")}.</p>}
        </div>)}</section>}
    </> : error ? <p className="team-inline-error" role="alert">{error} <Button onClick={() => { setError(""); setRetry(n => n + 1); }}>Retry</Button></p> : <p className="team-meta">Loading submission…</p>}
  </section>{s?.revisionId && <aside className="panel revision-panel" aria-label="Changes"><div className="panel-tabs"><strong>Changes</strong></div>
    <div className="panel-body"><ChangesPanel revision={{ teamId: team.id, submission: s }} /></div></aside>}</div>;
}

function FileList({ label, files, empty, hint }: { label: string; files: string[]; empty?: string; hint?: string }) {
  if (!files.length && !empty) return null;
  return <div className="scope-line"><span>{label}</span><div>{files.length ? files.map(f => <code key={f}>{f}</code>) : <small>{empty}</small>}
    {hint && <small>{hint}</small>}</div></div>;
}

function ReviewCheckout({ teamId, review }: { teamId: string; review: Review }) {
  const client = useConnection(s => s.client)!;
  const act = useAction();
  return <div className="review-checkout">
    <p className="team-meta">Run checks in a detached checkout of the reviewed revision.</p>
    {review.checkoutFolder ? <FolderPath path={review.checkoutFolder} /> :
      <Button variant="gray" disabled={act.pending} onClick={() => void act.act(async () => {
        const { folder } = await client.request("team.checkoutReview", { teamId, reviewId: review.id });
        await window.terret.openWorkFolder(folder);
      })}>{act.pending ? "Opening…" : "Open a checkout"}</Button>}
    {act.error && <p className="sheet-error" role="alert">{act.error}</p>}
  </div>;
}

function ReviewForm({ teamId, task, review, hasRevision }: { teamId: string; task: TeamTask; review: Review; hasRevision: boolean }) {
  const client = useConnection(s => s.client)!;
  const act = useAction();
  const [draft, edit] = useReducer(editJudgment, {});
  const criteria = reviewCriteria(task.acceptanceCriteria, draft);
  return <form className="user-review" onSubmit={e => {
    e.preventDefault();
    if (criteria) void act.act(() => client.request("team.workAction", { teamId, action: { type: "submitReview", id: review.id, criteria } }));
  }}>
    <h3>Your review</h3>
    {hasRevision && <ReviewCheckout teamId={teamId} review={review} />}
    {task.acceptanceCriteria.map(criterion => {
      const row = Object.hasOwn(draft, criterion) ? draft[criterion] : undefined;
      return <fieldset key={criterion}><legend>{criterion}</legend>
        <SegmentedControl label={criterion} value={row?.passed === undefined ? "" : row.passed ? "pass" : "fail"}
          options={[{ value: "pass", label: "Pass" }, { value: "fail", label: "Fail" }]}
          onChange={v => edit({ criterion, patch: { passed: v === "pass" } })} />
        <label>Evidence<textarea className="request-input" required rows={2} value={row?.evidence ?? ""}
          onChange={e => edit({ criterion, patch: { evidence: e.target.value } })} /></label>
        {row?.passed === false && <label>Finding (optional)<input className="request-input" value={row.finding}
          onChange={e => edit({ criterion, patch: { finding: e.target.value } })} /></label>}
      </fieldset>;
    })}
    <div className="work-actions"><Button type="submit" variant="filled" disabled={act.pending || !criteria}>Submit review</Button>
      <Button disabled={act.pending} onClick={() => void act.act(() => client.request("team.workAction", { teamId, action: { type: "releaseReview", id: review.id } }))}>Release review</Button></div>
    {act.error && <p className="sheet-error" role="alert">{act.error}</p>}
  </form>;
}

/** One plain sentence on where this submission stands, with the action that moves it on when there is one. */
function NextStep({ team, task, submission }: { team: TeamDetail; task: TeamTask; submission: TeamSubmission }) {
  const current = submission.chunk ? task.chunks.find(c => c.id === submission.chunk)?.submissionId : task.submission?.id;
  if (current !== submission.id) return <p className="next-step">A newer submission replaced this one.</p>;
  if (submission.chunk) return null;
  const owner = task.implementors.map(id => memberName(team, id)).join(" and ") || "The implementor";
  const failed = task.reviewCriteria.some(c => !c.passed);
  if (task.awaitingAcceptance) return <p className="next-step">Awaiting acceptance.</p>;
  const revision = mergeableRevision(task);
  if (revision) return <div className="next-step"><p>Accepted. Merge it into your project when you're ready.</p>
    <MergeAction key={revision} teamId={team.id} task={{ id: task.id, title: task.title, revision }} filled /></div>;
  if (task.state === "complete") return <p className="next-step">Accepted.</p>;
  if (failed) return <p className="next-step">Changes requested. {owner} fixes the findings, then the work is reviewed again.</p>;
  if (task.state === "in_review") return <p className="next-step">{task.reviews.some(r => r.state === "claimed" && !r.stale) ? "Being reviewed." : "Waiting for a reviewer."}</p>;
  return null;
}
