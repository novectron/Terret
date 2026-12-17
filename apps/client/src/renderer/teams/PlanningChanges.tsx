import { useAction } from "../ui/use-action.ts";
import type { DiffResult, PlanningFlag, TeamDetail } from "@terret/protocol";
import { useEffect, useState } from "react";
import { relativePath } from "../transcript/labels.ts";
import { useConnection } from "../state/connection.ts";
import { useWorkspace } from "../state/workspace.ts";
import { TranscriptDiff } from "../transcript/TranscriptDiff.tsx";
import { Button } from "../ui/primitives.tsx";
import { memberName } from "./review.ts";

export function PlanningCard({ team, flag, open }: { team: TeamDetail; flag: PlanningFlag; open(): void }) {
  const client = useConnection(s => s.client)!;
  const { pending: busy, error, act: run } = useAction();
  const { files } = flag.planning;
  const paths = (paths: string[]) => <ul className="flag-files selectable" aria-label="Changed files">{paths.map(path => <li key={path}>{path}</li>)}</ul>;
  return <article className="work-card planning-flag">
    <strong>Project files changed during Planning</strong>
    <p className="team-meta">{memberName(team, flag.sessionId)}{flag.planning.concurrent && " · may include changes by others"}</p>
    {paths(files.slice(0, 3))}
    {files.length > 3 && <details className="team-meta"><summary>{files.length - 3} more {files.length === 4 ? "file" : "files"}</summary>
      {paths(files.slice(3))}</details>}
    <div className="work-actions"><Button variant="gray" onClick={open}>Open changes</Button>
      <Button disabled={busy} onClick={() => void run(() => client.request("needsYou.resolve", { id: flag.id, action: "dismiss" }))}>Dismiss</Button></div>
    {error && <p className="sheet-error" role="alert">{error}</p>}
  </article>;
}

/** A flag can span several turns, including rewound turns that no longer appear in the native chat. */
export function PlanningChanges({ team, flag }: { team: TeamDetail; flag: PlanningFlag }) {
  const turns = flag.planning.turns;
  const [selected, setSelected] = useState<string>();
  const turn = turns.find(t => t.turnId === selected) ?? turns.at(-1);
  const cwd = useWorkspace(s => s.sessions[flag.sessionId]?.cwd ?? "");
  return <div className="planning-diff"><p className="team-meta">{memberName(team, flag.sessionId)} · Changes during Planning</p>
    {turns.length > 1 && <select className="changes-select" aria-label="Flagged turn" value={turn?.turnId ?? ""}
      onChange={e => setSelected(e.target.value)}>
      {turns.map((t, i) => <option key={t.turnId} value={t.turnId}>
        {"Turn " + (i + 1) + " · " + t.files.length + (t.files.length === 1 ? " file" : " files")}
      </option>)}
    </select>}
    {turn && <PlanningTurn key={turn.turnId} sessionId={flag.sessionId} turnId={turn.turnId} cwd={cwd} concurrent={turn.concurrent} />}
  </div>;
}

function PlanningTurn({ sessionId, turnId, cwd, concurrent }: { sessionId: string; turnId: string; cwd: string; concurrent: boolean }) {
  const client = useConnection(s => s.client)!;
  const [diff, setDiff] = useState<DiffResult>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setError("");
    void client.request("diff.turn", { sessionId, turnId, planningOnly: true }).then(result => { if (active) setDiff(result); },
      (e: Error) => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [client, sessionId, turnId, attempt]);
  return <>{(concurrent || diff?.concurrent) && <p className="team-meta">This turn may include changes by others.</p>}
    {error ? <p className="sheet-error" role="alert">{error} <Button onClick={() => setAttempt(n => n + 1)}>Retry</Button></p> :
      !diff ? <p className="team-meta">Loading changes…</p> : !diff.files.length ? <p className="team-meta">No changes available for this turn.</p> :
      diff.files.map(f => <TranscriptDiff key={f.path} change={{ ...f, path: relativePath(f.path, cwd), movePath: f.movePath && relativePath(f.movePath, cwd) }} />)}
    {diff?.truncated && <p className="team-meta">Only the first 300 files are shown.</p>}
  </>;
}
