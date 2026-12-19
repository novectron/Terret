import type { ReviewRecord } from "@terret/protocol";
import { useState } from "react";
import { useConnection } from "../state/connection.ts";
import { useRequest } from "../state/use-request.ts";
import { useWorkspace } from "../state/workspace.ts";
import { setDrafts } from "../state/composer-drafts.ts";
import { emptyDraft } from "../shell/composer-input.ts";
import { parseDiffLines } from "../ui/diff-lines.ts";
import { useAction } from "../ui/use-action.ts";
import { Button } from "../ui/primitives.tsx";

export function Findings({ sessionId, refresh }: { sessionId: string; refresh: number }) {
  const client = useConnection(s => s.client);
  const [records, set] = useState<ReviewRecord[]>([]);
  useRequest([client, sessionId, refresh], () => client?.request("review.list", { sessionId }), set, undefined,
    { interval: records.some(r => !r.summary) ? 3500 : undefined });
  if (!records.length) return null;
  return <div className="review-findings">{records.map(review =>
    <Report key={review.reviewer} sessionId={sessionId} review={review} refresh={refresh}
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
  return <details open>
    <summary>{reviewer?.harness} · {digest.slice(0, 8)} · {review.summary ? review.findings.length ? review.findings.length + (review.findings.length === 1 ? " finding" : " findings") : "No findings" :
      reviewer?.busy ? "Reviewing…" : "Incomplete"}{omissions.length ? " · Partial" : ""}{stale ? " · Older snapshot" : ""}</summary>
    {source && !!accepted.length && <Button variant="gray" onClick={prepare}>Send to agent…</Button>}
    {review.summary && <p className="selectable">{review.summary}</p>}
    {omissions.map((text, i) => <p key={i}>{text}</p>)}
    {review.findings.map(f => {
      const part = f.path && patch.split("File " + JSON.stringify(f.path) + "\n")[1]?.split("\nFile ")[0];
      const lines = part && f.line ? parseDiffLines(part).lines.filter(l => {
        const n = l[f.side ?? "new"];
        return n && n >= f.line! && n <= (f.endLine ?? f.line!);
      }) : [];
      return <section key={f.id}>
        <strong>{f.severity} · {f.title}</strong>
        {f.path && <div>{f.path}{f.line && " · " + f.line}</div>}
        {!!lines.length && <pre className="diff-body selectable">{lines.map(l => l.text).join("\n")}</pre>}
        <p className="selectable">{f.explanation} {f.suggestion}</p>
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
        <p>{f.fix ? "Agent reported " + f.fix.outcome + " · " + f.fix.explanation : "Unreported"}</p>
      </section>;
    })}
    {error && <p role="alert">{error}</p>}
    {sessionId !== review.reviewer && <Button onClick={() => useWorkspace.getState().select(review.reviewer)}>Open reviewer</Button>}
    {source && sessionId !== source && <Button onClick={() => useWorkspace.getState().select(source)}>Open source</Button>}
    <details><summary>Reviewed patch</summary><pre className="diff-body selectable">{patch}</pre></details>
  </details>;
}
