import { ChevronRight, FileDiff, MessageSquare, ListChecks } from "lucide-react";
import { HarnessLogo } from "../ui/HarnessLogo.tsx";
import { harnessName } from "../shell/SessionBits.tsx";
import type { ReviewRecord } from "@terret/protocol";
import { useEffect, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { useRequest } from "../state/use-request.ts";
import { useWorkspace } from "../state/workspace.ts";
import { setDrafts } from "../state/composer-drafts.ts";
import { emptyDraft } from "../shell/composer-input.ts";
import { parseDiffLines } from "../ui/diff-lines.ts";
import { useAction } from "../ui/use-action.ts";
import { Button, IconButton } from "../ui/primitives.tsx";

export function Findings({ sessionId, refresh }: { sessionId: string; refresh: number }) {
  const client = useConnection(s => s.client);
  const [records, set] = useState<ReviewRecord[]>([]);
  const [revision, invalidate] = useState(0);
  useEffect(() => client?.on("review.changed", event => {
    if (sessionId === event.source || sessionId === event.reviewer) invalidate(n => n + 1);
  }), [client, sessionId]);
  useRequest([client, sessionId, refresh, revision], () => client?.request("review.list", { sessionId }), set);
  if (!records.length) return null;
  return <div className="review-findings">{records.map(review =>
    <Report key={review.reviewer} sessionId={sessionId} review={review} refresh={refresh + revision}
      update={value => set(old => old.map(r => r.reviewer === value.reviewer ? value : r))} />)}</div>;
}

function Report({ sessionId, review, refresh, update }: {
  sessionId: string; review: ReviewRecord; refresh: number; update(value: ReviewRecord): void;
}) {
  const client = useConnection(s => s.client);
  const reviewer = useWorkspace(s => s.sessions[review.reviewer]);
  const { act, pending, error } = useAction();
  const [stale, setStale] = useState(false);
  const source = review.source;
  const { patch, digest, omissions } = review.snapshot;
  useRequest([source, digest, refresh], () => source && client ? client.request("review.preview", {
    sessionId: source, selection: review.selection,
  }) : undefined, value => setStale(value.digest !== digest), () => setStale(true));
  const accepted = review.findings.filter(f => f.decision === "accepted");
  function prepare() {
    if (!source) return;
    setDrafts(drafts => {
      const draft = drafts[source] ?? emptyDraft;
      const findings = accepted.filter(f => !draft.findings?.some(v => v.id === f.id)).map(f => ({
        reviewer: review.reviewer, id: f.id, title: f.title,
        text: [f.title, f.path && f.path + (f.line ? ":" + f.line : ""), f.explanation, f.suggestion,
          "Check and address this finding. Report the outcome for " + f.id + " with report_fixes if available."].filter(Boolean).join("\n"),
      }));
      return { [source]: { ...draft, findings: [...draft.findings ?? [], ...findings] } };
    });
    useWorkspace.getState().select(source);
  }
  const count = review.findings.length;
  const status = !review.summary ? reviewer?.busy ? "Reviewing…" : "Incomplete"
    : count === 0 ? "No findings" : count === 1 ? "1 finding" : count + " findings";
  const [showPatch, togglePatch] = useState(false);
  return <section className="review-report">
    <header>
      {reviewer ? <HarnessLogo harness={reviewer.harness} size={16} /> : <ListChecks size={16} />}
      <strong>{reviewer ? harnessName(reviewer.harness) : "Review"} · {status}</strong>
      {sessionId !== review.reviewer && <IconButton icon={MessageSquare} size={14} label="Open reviewer"
        onClick={() => useWorkspace.getState().select(review.reviewer)} />}
      {source && sessionId !== source && <IconButton icon={MessageSquare} size={14} label="Open source chat"
        onClick={() => useWorkspace.getState().select(source)} />}
      <IconButton icon={FileDiff} size={14} label="Reviewed patch" active={showPatch} onClick={() => togglePatch(!showPatch)} />
    </header>
    <div className="review-meta">Snapshot {digest.slice(0, 8)}{omissions.length ? " · Partial" : ""}{stale ? " · Older snapshot" : ""}</div>
    {showPatch && <pre className="diff-body selectable">{patch}</pre>}
    {review.summary && <p className="selectable">{review.summary}</p>}
    {omissions.map((text, i) => <p key={i}>{text}</p>)}
    {review.findings.map(f => {
      const part = f.path && patch.split("File " + JSON.stringify(f.path) + "\n")[1]?.split("\nFile ")[0];
      const lines = part && f.line ? parseDiffLines(part).lines.filter(l => {
        const n = l[f.side ?? "new"];
        return n && n >= f.line! && n <= (f.endLine ?? f.line!);
      }) : [];
      return <details className="review-finding" key={f.id} open={count === 1}>
        <summary>
          <ChevronRight size={14} />
          <span>
            <strong>{f.title}</strong>
            <span className="review-meta">
              <span data-severity={f.severity}>{f.severity}</span>
              {f.path && <> · {f.path}{f.line && ":" + f.line}</>}
            </span>
          </span>
          <span className="review-state">{f.decision}</span>
        </summary>
        {!!lines.length && <div className="review-diff selectable">
          <div className="review-body">{lines.map(l => <div key={l.id} className={"review-cell diff-" + l.kind}>
            <span className="review-gutter">{l[f.side ?? "new"]}</span><span className="review-code">{l.text}</span>
          </div>)}</div>
        </div>}
        <p className="selectable">{f.explanation}</p>
        {f.suggestion && <p className="selectable">{f.suggestion}</p>}
        {f.fix && <p className="review-meta">Agent reported {f.fix.outcome} · {f.fix.explanation}</p>}
        <div className="review-decision">
          <span>Decision</span>
          <select aria-label={"Decision for " + f.title} value={f.decision} disabled={pending || !source}
            onChange={e => {
              const decision = e.target.value as typeof f.decision;
              if (client && source) void act(async () => update(await client.request("review.decide", {
                sessionId: source, reviewer: review.reviewer, id: f.id, decision,
              })));
            }}>
            {(["pending", "accepted", "dismissed", "handled"] as const).map(value =>
              <option key={value} value={value}>{value[0]!.toUpperCase() + value.slice(1)}</option>)}
          </select>
        </div>
      </details>;
    })}
    {error && <p className="sheet-error" role="alert">{error}</p>}
    {source && !!accepted.length && <div className="review-follow-up">
      <span>{accepted.length} accepted</span>
      <Button variant="gray" onClick={prepare}>Send to agent…</Button>
    </div>}
  </section>;
}
