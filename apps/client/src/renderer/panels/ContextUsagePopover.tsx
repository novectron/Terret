import { useRequest } from "../state/use-request.ts";
import { useWorkspace } from "../state/workspace.ts";
import type { ResultOf } from "@terret/protocol";
import { ChartPie, ChevronDown } from "lucide-react";
import { Fragment, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { useHeld, useSessionView, useViewLoading } from "../state/session-view.ts";
import { Popover } from "../ui/Popover.tsx";
import { Button } from "../ui/primitives.tsx";
import "./context-usage.css";
import { usageDateTime } from "../usage/usage-date.ts";

const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });

export function ContextUsagePopover({ sessionId, harness }: { sessionId: string; harness: string }) {
  return <SessionContextUsage key={sessionId} sessionId={sessionId} harness={harness} />;
}

function SessionContextUsage({ sessionId, harness }: { sessionId: string; harness: string }) {
  const breakdown = useWorkspace(s => s.harnesses.find(h => h.id === harness)?.capabilities.contextBreakdown);
  const usage = useSessionView(s => s.sessionId === sessionId ? s.view?.usage : null);
  const [revision, refresh] = useState(0);
  const client = useConnection(s => s.client);
  const [fetched, setFetched] = useState<{ result?: ResultOf<"usage.context">; error?: string }>();
  const { result, error } = fetched ?? {};
  useRequest([client, sessionId, breakdown, revision, usage?.contextWindow],
    () => revision || breakdown && usage?.contextWindow == null ? client?.request("usage.context", { sessionId }) : undefined,
    value => setFetched({ result: value }), error => setFetched(last => ({ ...last, error })));
  const reading = result?.reading;
  const fill = reading?.percentage ?? (reading?.used != null && reading.window ? 100 * reading.used / reading.window : null);
  const headerFill = usage?.contextTokens != null && usage.contextWindow ? percent.format(usage.contextTokens / usage.contextWindow)
    : fill !== null ? percent.format(fill / 100) : null;
  const shownFill = useHeld(headerFill, useViewLoading(sessionId));
  return <Popover label="Context usage" side="bottom" align="end" width={330} trigger={({ open, toggle }) =>
    <Button className="titlebar-context" aria-expanded={open} aria-haspopup="dialog" aria-label={shownFill ? "Context usage " + shownFill : "Context usage"} title="Context usage"
      onClick={event => { if (!open) refresh(n => n + 1); toggle(event); }}>
      <span>Context{shownFill && ` ${shownFill}`}</span><ChevronDown size={12} aria-hidden="true" />
      <ChartPie className="titlebar-context-icon" size={16} aria-hidden="true" />
    </Button>
  }>{() => <section className="context-usage selectable" aria-label="Context usage">
    <h4>Context usage</h4>
    {!reading ? <p role="status">{error || (!client ? "Disconnected." : result ? "No context reading available." : "Reading context usage…")}</p>
      : <>
        {fill !== null && <div className="meter" role="meter" aria-label="Context used" aria-valuemin={0}
          aria-valuemax={100} aria-valuenow={Math.min(100, fill)} aria-valuetext={`${fill.toFixed(1)}% used`}>
          <div className="meter-fill" style={{ width: `${Math.min(100, fill)}%` }} data-level={fill > 85 ? "high" : fill > 60 ? "mid" : "low"} />
        </div>}
        <dl className="details-list">
          {reading.used !== null && <><dt>Used</dt><dd>{reading.used.toLocaleString()} tokens{fill !== null && ` (${percent.format(fill / 100)})`}</dd></>}
          {reading.window !== null && <><dt>Window</dt><dd>{reading.window.toLocaleString()} tokens</dd></>}
        </dl>
        {!!reading.categories?.length && <dl className="details-list">{reading.categories.map((row, i) =>
          <Fragment key={i}><dt>{row.name}</dt><dd>{row.tokens.toLocaleString()} tokens
            {row.deferred ? " (outside window)" : !!reading.window && ` (${percent.format(row.tokens / reading.window)})`}</dd></Fragment>
        )}</dl>}
        {result.cached && <p>Last reading{reading.recordedAt !== null && <> at <time dateTime={new Date(reading.recordedAt).toISOString()}>
          {usageDateTime.format(reading.recordedAt)}</time></>}</p>}
      </>}
    {usage?.cost && <p>Reported cost · {usage.cost.amount.toLocaleString(undefined, { maximumFractionDigits: 8 })} {usage.cost.currency}</p>}
    {error && reading && <p role="alert">{error}</p>}
    {result?.note && <p>{result.note}</p>}
  </section>}</Popover>;
}
