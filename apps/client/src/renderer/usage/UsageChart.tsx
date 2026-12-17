import type { DailyUsage } from "@terret/protocol";
import { harnessName } from "../shell/SessionBits.tsx";
import { HarnessLogo } from "../ui/HarnessLogo.tsx";
import { usageDay } from "./usage-date.ts";

const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" });
const dayOfMonth = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

/** Tokens per day, one row of bars for each agent. All rows share a scale, so they can be compared. */
export function UsageChart({ daily, days }: { daily: DailyUsage[]; days: string[] }) {
  const rows = [...new Set(daily.map(d => d.harness))].map(harness => {
    const tokens = new Map(daily.filter(d => d.harness === harness).map(d => [d.day, d.totalTokens ?? 0]));
    return { harness, values: days.map(day => tokens.get(day) ?? 0) };
  });
  const highest = Math.max(1, ...rows.flatMap(row => row.values));
  const every = Math.ceil(days.length / 7);
  const columns = { gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` };
  return <div className="usage-chart">
    {rows.map(({ harness, values }) => {
      const total = values.reduce((sum, n) => sum + n, 0).toLocaleString();
      return <div className="usage-chart-row" key={harness}>
        <div className="usage-chart-name"><HarnessLogo harness={harness} /><span>{harnessName(harness)}<small>{total}</small></span></div>
        <div className="usage-bars" style={columns} role="img" aria-label={`${harnessName(harness)}: ${total} tokens. Choose By day for each day.`}>
          {values.map((n, i) => <div key={days[i]} title={`${usageDay(days[i]!)}: ${n.toLocaleString()} tokens`}>
            {n > 0 && <i style={{ height: `${n / highest * 100}%` }} />}
          </div>)}
        </div>
      </div>;
    })}
    <div className="usage-chart-row" aria-hidden="true"><span />
      <div className="usage-axis" style={columns}>{days.map((day, i) => (days.length - 1 - i) % every === 0 &&
        <span key={day} style={{ gridColumn: i + 1 }}>{(days.length > 7 ? dayOfMonth : weekday).format(new Date(day + "T12:00:00"))}</span>)}</div>
    </div>
  </div>;
}
