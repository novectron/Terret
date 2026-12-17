import { useHarnessInfo } from "../state/workspace.ts";
import { limitsRewindAtCompaction, type CompactionItem } from "@terret/protocol";

const compactNumber = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const count = (n: number) => compactNumber.format(n).replace("K", "k");
const tokens = (n: number) => `${count(n)} ${n === 1 ? "token" : "tokens"}`;

export function formatCompaction({ status, tokensBefore, tokensAfter, error }: Pick<CompactionItem, "status" | "tokensBefore" | "tokensAfter" | "error">): string {
  if (status === "in_progress") return "Compacting conversation…";
  if (status === "failed") return error ? `Compaction failed: ${error}` : "Compaction failed";
  if (status === "interrupted") return "Compaction interrupted";
  if (status === "declined") return "Compaction declined";
  if (tokensBefore !== undefined && tokensAfter !== undefined) return `Compacted: ${count(tokensBefore)} → ${tokens(tokensAfter)}`;
  if (tokensBefore !== undefined) return `Compacted: ${tokens(tokensBefore)} before`;
  if (tokensAfter !== undefined) return `Compacted to ${tokens(tokensAfter)}`;
  return "Compacted";
}

export function Compaction({ item, harness }: { item: CompactionItem; harness?: string }) {
  const running = item.status === "in_progress";
  const info = useHarnessInfo(harness);
  const rewindLimited = info?.capabilities.rewindStopsAtCompaction && limitsRewindAtCompaction(item.status);
  return (
    <div className="item-divider" role={running ? "status" : undefined}>
      {running && <span className="spinner spinner-sm" aria-hidden="true" />}
      <span className="compaction-label">{formatCompaction(item)}{rewindLimited && " · Earlier turns can't be rewound or forked"}</span>
    </div>
  );
}
