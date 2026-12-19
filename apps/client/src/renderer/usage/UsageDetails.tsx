import type { RecordedTurn, UsageAmounts, UsageGroup } from "@terret/protocol";
import { Fragment, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { useRequest } from "../state/use-request.ts";
import { useWorkspace } from "../state/workspace.ts";
import { Button } from "../ui/primitives.tsx";
import { usageDateTime } from "./usage-date.ts";

const fields = {
  inputTokens: "Input", cachedInputTokens: "Cached input", cacheWriteTokens: "Cache writes",
  outputTokens: "Output", reasoningTokens: "Reasoning", totalTokens: "Total tokens", costUsd: "Reported cost",
} as const;
/** A single turn can cost a fraction of a cent, so small amounts keep their digits. */
export const formatCost = (usd: number) => usd.toLocaleString(undefined, { style: "currency", currency: "USD", maximumFractionDigits: usd < 1 ? 6 : 2 });
export const turnCount = (turns: number) => `${turns.toLocaleString()} ${turns === 1 ? "turn" : "turns"}`;

export function usageAmountRows(amounts: UsageAmounts) {
  return (Object.keys(fields) as (keyof UsageAmounts)[]).flatMap(key => {
    const value = amounts[key];
    if (value == null) return [];
    return [{ key, label: fields[key], text: key === "costUsd" ? formatCost(value) : value.toLocaleString() }];
  });
}

function Amounts({ amounts }: { amounts: UsageAmounts }) {
  const rows = usageAmountRows(amounts);
  if (!rows.length) return <p className="details-note">Usage not reported</p>;
  return <dl className="details-list">{rows.map(({ key, label, text }) =>
    <Fragment key={key}><dt>{label}</dt><dd>{text}</dd></Fragment>)}</dl>;
}

export type UsageSubject = { title: string; usage: UsageGroup; sessionId?: string; revision: number };

/** Every counter for one row of the Usage screen, and each turn when the row is a chat. */
export function UsageDetails({ title, usage, sessionId, revision }: UsageSubject) {
  const listed = useWorkspace(s => !!sessionId && !!s.sessions[sessionId]);
  return <div className="details selectable">
    <section>
      <h3 className="usage-title">{title}</h3>
      <p className="details-note">{turnCount(usage.turns)}</p>
      <Amounts amounts={usage} />
      {usage.pricedTurns > 0 && usage.pricedTurns < usage.turns &&
        <p className="details-note">Cost reported for {usage.pricedTurns} of {usage.turns} turns.</p>}
      {listed && <div className="details-actions"><Button variant="gray" onClick={() => useWorkspace.getState().select(sessionId!)}>Open chat</Button></div>}
    </section>
    {sessionId && <Turns key={sessionId} sessionId={sessionId} revision={revision} />}
  </div>;
}

function Turns({ sessionId, revision }: { sessionId: string; revision: number }) {
  const client = useConnection(s => s.client);
  const [turns, setTurns] = useState<RecordedTurn[]>();
  const [error, setError] = useState("");
  useRequest([client, sessionId, revision], () => client?.request("usage.turns", { sessionId }), data => { setTurns(data); setError(""); }, setError);
  return <section><h4>All turns in this chat</h4>
    {error && <p role="alert" className="sheet-error">{error}</p>}
    {turns?.map(turn => <div className="usage-turn" key={turn.turnId}>
      <time title={turn.turnId}>{usageDateTime.format(turn.recordedAt)}</time>
      <Amounts amounts={turn} />
    </div>)}
  </section>;
}
