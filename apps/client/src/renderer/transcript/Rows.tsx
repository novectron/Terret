import { useDisplayPath } from "../ui/path-display.ts";
import type { ChildTranscript, FileStat, Item } from "@terret/protocol";
import { Brain, ChevronRight, FileDiff } from "lucide-react";
import { memo } from "react";
import { useOpen } from "../state/transcript-state.ts";
import { showSessionChanges } from "../panels/changes-target.ts";
import { Elapsed } from "../ui/Elapsed.tsx";
import { Button } from "../ui/primitives.tsx";
import { LiveMark } from "../ui/LiveMark.tsx";
import { ChildItem, DetachedChild } from "./ChildHistory.tsx";
import { UserMessage, TOOL_ICON } from "./ItemView.tsx";
import { TranscriptQuestion } from "./QuestionForm.tsx";
import { RestoreFilesAction } from "./RestoreFiles.tsx";
import { MemoryProposal } from "./MemoryProposal.tsx";
import { TeamSuggestion } from "./TeamSuggestion.tsx";
import { useTranscriptActions } from "./actions.ts";
import { callsInStartOrder } from "./labels.ts";
import type { Row } from "./model.ts";

/** Per-row facts the transcript works out from the whole chat. Primitives keep rows memoized. */
export type RowProps = {
  row: Row;
  harness?: string;
  /** Child work attached to this row's tool items. */
  work?: ChildTranscript[];
  all?: ChildTranscript[];
  open?: boolean;
  prompt?: boolean;
  canFork?: boolean;
  /** The reply that answers the turn keeps its actions row; earlier prose shows them on hover only. */
  final?: boolean;
  question?: { sessionId?: string; activeTurnId: string | null; unavailable?: boolean };
  suggestionSessionId?: string;
  restore?: "rewind" | "team";
  changesSessionId?: string;
  restoreInput?: unknown;
  turnRunning?: boolean;
  onToggle?(key: string, open: boolean): void;
};

const same = (a: unknown, b: unknown) => a === b ||
  (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, i) => value === b[i]));

/** Rows rebuild on every event, but only a row whose facts changed renders again. */
export const RowView = memo(function RowView(props: RowProps) {
  const { row } = props;
  switch (row.kind) {
    case "work": return <WorkHeader row={row} open={!!props.open} onToggle={props.onToggle!} />;
    case "group": return <StepGroup row={row} harness={props.harness} work={props.work} all={props.all} />;
    case "changes": return <ChangesCard turnId={row.turnId} files={row.files} restore={props.restore}
      sessionId={props.changesSessionId} input={props.restoreInput} turnRunning={!!props.turnRunning} />;
    case "tasks": return <div className="transcript-tasks">{row.children.map(child =>
      <DetachedChild key={child.id} child={child} all={props.all} harness={props.harness} />)}</div>;
    case "pending": return <UserMessage pendingInput={row.input} />;
    case "live": return <LiveRow activity={row.activity} since={row.since} />;
    case "item": return row.item.kind === "user_message"
      ? <UserMessage item={row.item} prompt={props.prompt} steer={row.steer} />
      : <ItemRow {...props} item={row.item} />;
  }
}, (a, b) => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof RowProps>;
  for (const key of keys) {
    if (key === "row") {
      const x = a.row as Record<string, unknown>, y = b.row as Record<string, unknown>;
      if (Object.keys(x).length !== Object.keys(y).length || Object.keys(x).some(k => !same(x[k], y[k]))) return false;
    } else if (key !== "onToggle" && !same(a[key], b[key])) return false;
  }
  return true;
});

function ItemRow({ item, steer, harness, work, all, prompt, canFork, final, question, suggestionSessionId }: RowProps & { item: Item; steer?: boolean }) {
  const { fork } = useTranscriptActions();
  if (item.kind === "question") return question && <TranscriptQuestion item={item} sessionId={question.sessionId}
    activeTurnId={question.activeTurnId} unavailable={question.unavailable} />;
  if (item.kind === "memory_change") return <MemoryProposal item={item} sessionId={suggestionSessionId} />;
  if (item.kind === "team_suggestion") return <TeamSuggestion item={item} sessionId={suggestionSessionId} />;
  const turnId = item.turnId;
  return <ChildItem item={item} prompt={prompt} steer={steer} final={final} harness={harness} work={work} all={all}
    onFork={canFork && fork && turnId ? () => fork({ turnId, position: "after" }) : undefined} />;
}

/** "Worked for 2m 10s · Edited 2 files, ran 3 commands": the turn's steps fold under it. */
function WorkHeader({ row, open, onToggle }: { row: Row & { kind: "work" }; open: boolean; onToggle(key: string, open: boolean): void }) {
  return <button type="button" className="work-toggle" aria-expanded={open}
    onClick={() => onToggle(row.key, !open)}>
    <span className="work-label">{row.label}</span>
    {row.summary && <span className="work-summary">{row.summary}</span>}
    <ChevronRight size={13} aria-hidden="true" className={`chevron ${open ? "is-open" : ""}`} />
  </button>;
}

/** Consecutive steps under one count line; each step keeps its own disclosure. */
function StepGroup({ row, harness, work, all }: { row: Row & { kind: "group" }; harness?: string; work?: ChildTranscript[]; all?: ChildTranscript[] }) {
  const [open, setOpen] = useOpen(row.key);
  const firstTool = row.calls.find(call => call.kind === "tool");
  const Icon = firstTool ? TOOL_ICON[firstTool.tool] : Brain;
  const calls = callsInStartOrder(row.calls).map(call => <div key={call.id} data-item-id={call.id} tabIndex={-1}>
    <ChildItem item={call} harness={harness} work={work} all={all} />
  </div>);
  if (row.flat) return <div className="step-group">{calls}</div>;
  return <div className="step-group">
    <button type="button" className="row-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
      {row.live ? <span className="spinner spinner-sm" /> : <Icon size={14} strokeWidth={1.75} aria-hidden="true" />}
      <span className="step-group-label">{row.label}</span>
      <ChevronRight size={12} aria-hidden="true" className={`chevron ${open ? "is-open" : ""}`} />
    </button>
    {open && <div className="step-group-calls">{calls}</div>}
  </div>;
}

/** A finished turn's file changes, with review and restore one click away. */
function ChangesCard({ turnId, files, restore, sessionId, input, turnRunning }: {
  turnId: string; files: FileStat[]; restore?: "rewind" | "team"; sessionId?: string; input?: unknown; turnRunning: boolean;
}) {
  const displayPath = useDisplayPath(true);
  const { rewind } = useTranscriptActions();
  const added = files.reduce((n, f) => n + f.added, 0);
  const removed = files.reduce((n, f) => n + f.removed, 0);
  const names = files.slice(0, 3).map(f => f.path.split(/[\\/]/).pop()).join(", ") + (files.length > 3 ? `, +${files.length - 3} more` : "");
  return <div className="turn-changes">
    <FileDiff size={14} strokeWidth={1.75} aria-hidden="true" />
    <span className="turn-changes-count">{files.length} file{files.length === 1 ? "" : "s"} changed</span>
    <span className="tool-stats"><span className="add">+{added}</span> <span className="del">−{removed}</span></span>
    <span className="turn-changes-files" title={files.map(f => displayPath(f.path)).join("\n")}>{names}</span>
    <span className="turn-changes-actions">
      {sessionId && <Button onClick={() => showSessionChanges(sessionId, { kind: "turn", turnId })}>View changes</Button>}
      {restore === "rewind" && rewind && <Button onClick={() =>
        rewind(turnId, input as Parameters<typeof rewind>[1], { conversation: false, files: true })}>Restore files…</Button>}
      {restore === "team" && sessionId && <RestoreFilesAction key={sessionId + turnId} sessionId={sessionId} turnId={turnId} turnRunning={turnRunning} />}
    </span>
  </div>;
}

/** Show the current activity on one line at the end of a running turn. */
function LiveRow({ activity, since }: { activity: string; since?: number }) {
  return <div className="live-row">
    <LiveMark />
    <span key={activity} className="live-activity" title={activity}>{activity}</span>
    {since != null && <Elapsed since={since} />}
  </div>;
}
