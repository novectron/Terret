import { useAction } from "../ui/use-action.ts";
import type { ParamsOf, ResultOf, TeamDetail } from "@terret/protocol";
import { ArrowLeft } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { queuedRefresh } from "../state/queued-refresh.ts";
import { ItemView } from "../transcript/ItemView.tsx";
import { Button } from "../ui/primitives.tsx";
import { memberName } from "./review.ts";

export type TurnRef = Omit<ParamsOf<"team.readTurn">, "teamId">;

export function refreshTurnPage(current: ResultOf<"team.turns">, newest: ResultOf<"team.turns">): ResultOf<"team.turns"> {
  const oldest = newest.turns.at(-1)?.cursor;
  if (oldest === undefined || newest.nextBefore === null || !current.turns.some(turn => turn.cursor === oldest)) return newest;
  const tail = current.turns.filter(turn => turn.cursor < oldest);
  return tail.length ? { turns: [...newest.turns, ...tail], nextBefore: current.nextBefore } : newest;
}

export function TurnActivity({ team, open }: { team: TeamDetail; open(turn: TurnRef): void }) {
  const client = useConnection(s => s.client)!;
  const [page, setPage] = useState<ResultOf<"team.turns">>({ turns: [], nextBefore: null });
  const { pending: busy, error, setError, act: perform } = useAction();
  useEffect(() => {
    const queue = queuedRefresh(async () => {
      const newest = await client.request("team.turns", { teamId: team.id });
      if (!queue.active) return;
      setPage(current => refreshTurnPage(current, newest));
      setError("");
    }, setError);
    const off = client.on("team.updated", p => { if (p.teamId === team.id) void queue.refresh(); });
    void queue.refresh();
    return () => { queue.dispose(); off(); };
  }, [client, team.id]);
  async function showMore() {
    const before = page.nextBefore;
    if (busy || before === null) return;
    await perform(async () => {
      const older = await client.request("team.turns", { teamId: team.id, before });
      setPage(current => current.nextBefore === before ? { turns: [...current.turns, ...older.turns], nextBefore: older.nextBefore } : current);
    });
  }
  return <>
    {page.turns.map(({ sessionId, turnId, outcome }) => <button key={sessionId + "/" + turnId} type="button" className="activity-row"
      onClick={() => open({ sessionId, turnId })}>
      <span className="activity-text">{memberName(team, sessionId)}’s team turn</span>
      <span className="activity-meta">{outcome[0]!.toUpperCase() + outcome.slice(1)}</span>
    </button>)}
    {page.nextBefore !== null && <Button className="activity-more" disabled={busy} onClick={() => void showMore()}>Show more turns</Button>}
    {error && <p role="alert" className="team-inline-error">{error}</p>}
  </>;
}

export function TeamTurnView({ team, turn, back }: { team: TeamDetail; turn: TurnRef; back(): void }) {
  const client = useConnection(s => s.client)!;
  const [items, setItems] = useState<ResultOf<"team.readTurn">>();
  const [error, setError] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
    let active = true;
    void client.request("team.readTurn", { teamId: team.id, ...turn }).then(rows => { if (active) setItems(rows); },
      (err: Error) => { if (active) setError(err.message); });
    return () => { active = false; };
  }, [client, team.id, turn]);
  return <div className="submission-view"><section className="submission-body">
    <Button className="review-back" onClick={back}><ArrowLeft size={14} />Back to Activity</Button>
    <h2 tabIndex={-1} ref={heading}>{memberName(team, turn.sessionId)}’s team turn</h2>
    {error ? <p role="alert">{error}</p> : !items ? <p role="status">Loading turn…</p> :
      items.map(item => item.kind === "question"
        ? <div className="item-card" key={item.id}>{item.questions.map(q => <p key={q.id}>{q.question}</p>)}</div>
        : <ItemView item={item} key={item.id} />)}
  </section></div>;
}
