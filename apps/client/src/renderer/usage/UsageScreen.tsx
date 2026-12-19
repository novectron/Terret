import { CHATS_PROJECT_ID, type UsageGroup, type UsageHistory } from "@terret/protocol";
import { Gauge, RefreshCw } from "lucide-react";
import { useState } from "react";
import { PanelPane, type Panel } from "../shell/PanelPane.tsx";
import { Screen, ScreenRow, ScreenSection } from "../shell/Screen.tsx";
import { harnessName, NO_FOLDER } from "../shell/SessionBits.tsx";
import { useConnection } from "../state/connection.ts";
import { useRequest } from "../state/use-request.ts";
import { useWorkspace } from "../state/workspace.ts";
import { IconButton, SegmentedControl } from "../ui/primitives.tsx";
import { LimitMeter } from "./LimitMeter.tsx";
import { UsageChart } from "./UsageChart.tsx";
import { formatCost, turnCount, UsageDetails, type UsageSubject } from "./UsageDetails.tsx";
import { dayStart, recentDays, usageDateTime, usageDay } from "./usage-date.ts";
import { useUsageLimits } from "./use-usage-limits.ts";
import "./usage.css";

type Group = Exclude<keyof UsageHistory, "daily">;
type Period = "7" | "30" | "all";

const PANELS: readonly Panel<UsageSubject>[] = [
  { id: "usage", title: "Usage details", icon: Gauge, Body: ({ subject }) => <UsageDetails {...subject} /> },
];

/** Tokens, reported cost and limits for every agent. A chat can open it with that chat selected. */
export function UsageScreen() {
  const target = useWorkspace(s => s.screenTarget);
  const { sessions, harnesses, probes } = useWorkspace();
  const client = useConnection(s => s.state === "open" ? s.client : undefined);
  const [harness, setHarness] = useState("");
  const [period, setPeriod] = useState<Period>(target ? "all" : "7");
  const [group, setGroup] = useState<Group>(target ? "sessions" : "projects");
  const [selected, setSelected] = useState(target);
  const [revision, setRevision] = useState(0);
  const [history, setHistory] = useState<UsageHistory & { shownDays?: string[] }>();
  const [error, setError] = useState("");

  useRequest([client, harness, period, revision], () => {
    const shown = period === "all" ? undefined : recentDays(Number(period));
    return client?.request("usage.history", { ...(harness && { harness }), ...(shown && { since: dayStart(shown[0]!) }) })
      .then(data => ({ ...data, shownDays: shown }));
  }, data => { setHistory(data); setError(""); }, setError);

  const asked = harnesses.filter(h => harness ? h.id === harness : probes[h.id]?.installed).map(h => h.id);
  const limits = useUsageLimits(asked, revision);
  const windows = asked.flatMap(id => limits[id]?.reading?.windows.map(window => ({ id, window })) ?? []);
  // A window past its reset has started over, so its last reading says nothing about now.
  const tightest = windows.filter(({ window }) => window.resetsAt === null || window.resetsAt > Date.now())
    .sort((a, b) => b.window.usedPercent - a.window.usedPercent)[0];

  const label = (row: UsageGroup) => group === "days" ? usageDay(row.key) : group === "harnesses" ? harnessName(row.key)
    : row.key === CHATS_PROJECT_ID ? NO_FOLDER : row.label;
  const rows = history?.[group];
  const row = rows?.find(row => row.key === selected);
  const total = (key: "totalTokens" | "costUsd" | "turns" | "pricedTurns") => {
    const values = history?.harnesses.flatMap(h => h[key] ?? []) ?? [];
    return values.length ? values.reduce((sum, n) => sum + n, 0) : undefined;
  };
  const tokens = total("totalTokens"), cost = total("costUsd"), turns = total("turns") ?? 0, priced = total("pricedTurns") ?? 0;

  return <>
    <Screen title="Usage" actions={<IconButton icon={RefreshCw} label="Refresh" disabled={!client} onClick={() => setRevision(r => r + 1)} />}>
      <div className="usage-controls">
        <select aria-label="Agent" value={harness} onChange={e => setHarness(e.target.value)}>
          <option value="">All agents</option>
          {harnesses.map(h => <option key={h.id} value={h.id}>{h.displayName}</option>)}
        </select>
        <SegmentedControl label="Period" value={period} onChange={setPeriod}
          options={[{ value: "7", label: "7 days" }, { value: "30", label: "30 days" }, { value: "all", label: "All time" }]} />
      </div>
      {error && <p role="alert" className="sheet-error">{error}</p>}
      {!history ? !error && <p className="details-note">Loading usage…</p> : <>
        <dl className="usage-figures">
          <div><dt>Turns</dt><dd>{turns.toLocaleString()}</dd></div>
          <div><dt>Reported tokens</dt><dd>{tokens?.toLocaleString() ?? "Not reported"}</dd></div>
          <div><dt>Reported cost</dt><dd>{cost === undefined ? "Not reported" : formatCost(cost)}</dd>
            {priced > 0 && priced < turns && <dd>for {priced.toLocaleString()} of {turnCount(turns)}</dd>}</div>
          {tightest && <div><dt>Tightest limit</dt><dd>{Math.round(tightest.window.usedPercent)}%</dd>
            <dd>{harnessName(tightest.id)}, {tightest.window.label}</dd></div>}
        </dl>
        {history.shownDays && !!tokens && <ScreenSection title="Tokens per day"><UsageChart daily={history.daily} days={history.shownDays} /></ScreenSection>}
      </>}
      {!!asked.length && <ScreenSection title="Limits">
        {windows.map(({ id, window }) => <LimitMeter key={id + window.label} window={window} label={`${harnessName(id)}, ${window.label}`} />)}
        {asked.map(id => {
          const { reading, error } = limits[id] ?? {};
          if (reading?.windows.length && !reading.status) return null;
          const text = error ?? (!limits[id] ? "Reading limits…" : !reading ? "No limit reported yet."
            : [[reading.label, reading.status?.replaceAll("_", " ")].filter(Boolean).join(" · ") || "No limit windows reported.",
              reading.resetsAt != null && `Resets ${usageDateTime.format(reading.resetsAt)}`].filter(Boolean).join(" · "));
          return <p key={id} className="details-note" role={error ? "alert" : undefined}>{harnessName(id)}: {text}</p>;
        })}
      </ScreenSection>}
      {rows && <ScreenSection title="Breakdown">
        <SegmentedControl label="Group usage" value={group} onChange={value => { setGroup(value); setSelected(undefined); }}
          options={[{ value: "projects", label: "By project" }, { value: "sessions", label: "By chat" }, { value: "days", label: "By day" }, { value: "harnesses", label: "By agent" }]} />
        {!rows.length && <p className="details-note">No recorded turns in this period.</p>}
        <ul className="screen-list">{rows.map(row => <ScreenRow key={row.key} title={label(row)} detail={turnCount(row.turns)}
          harness={group === "harnesses" ? row.key : group === "sessions" ? sessions[row.key]?.harness : undefined}
          accessory={[row.totalTokens != null && `${row.totalTokens.toLocaleString()} tokens`, row.costUsd != null && formatCost(row.costUsd)].filter(Boolean).join(" · ")}
          selected={row.key === selected} onSelect={() => setSelected(row.key)} />)}</ul>
      </ScreenSection>}
    </Screen>
    {row && <PanelPane panels={PANELS} selected="usage" onSelect={() => {}} onClose={() => setSelected(undefined)}
      subject={{ title: label(row), usage: row, sessionId: group === "sessions" ? row.key : undefined, revision }} />}
  </>;
}
