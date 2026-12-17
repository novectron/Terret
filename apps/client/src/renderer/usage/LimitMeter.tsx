import type { RateLimitWindow } from "@terret/protocol";
import { usageDateTime } from "./usage-date.ts";

/** How much of one usage limit is gone and when it starts over. */
export function LimitMeter({ window, label = window.label }: { window: RateLimitWindow; label?: string }) {
  const used = window.usedPercent;
  return <div className="limit">
    <div className="limit-head"><span>{label}</span><span>{Math.round(used)}%</span></div>
    <div className="meter">
      <div className="meter-fill" style={{ width: `${Math.min(100, used)}%` }} data-level={used > 85 ? "high" : used > 60 ? "mid" : "low"} />
    </div>
    {window.resetsAt != null && <p className="details-note">Resets {usageDateTime.format(window.resetsAt)}</p>}
    {window.reportedAt !== undefined && <p className="details-note">Reported {usageDateTime.format(window.reportedAt)}</p>}
  </div>;
}
