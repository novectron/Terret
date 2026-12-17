import { useAction } from "../ui/use-action.ts";
import { useRequest } from "../state/use-request.ts";
import type { Item, SessionView } from "@terret/protocol";
import { ChevronRight } from "lucide-react";
import { loadPage, useSessionView } from "../state/session-view.ts";
import { useState } from "react";
import { Button } from "../ui/primitives.tsx";
import { TranscriptActionsContext, useTranscriptActions, type TranscriptActions } from "./actions.ts";
import { useOpen } from "../state/transcript-state.ts";
import { ItemView } from "./ItemView.tsx";

type Work = NonNullable<SessionView["children"]>[number];
type HistoryProps = { all?: Work[]; actions: TranscriptActions; harness?: string };
const statusLabel = { in_progress: "Running", interrupted: "Stopped", failed: "Failed", declined: "Declined", completed: "Completed" };

export const childStatusLabel = (child: Work) => child.detached ? "Last reported running" : statusLabel[child.status];

/** Nested histories pass the conversation's actions down; their own context only opens files. */
export function ChildItem({ item, prompt, steer, final, work, onFork, actions: given, ...props }: Partial<HistoryProps> & { item: Item; prompt?: boolean; steer?: boolean; final?: boolean; onFork?(): void; work?: Work[] }) {
  const context = useTranscriptActions();
  const actions = given ?? context;
  const histories = useSessionView(s => s.sessionId === actions.historySessionId ? s.childrenWithItems : undefined);
  const children = work?.filter(c => c.parentItemId === item.id);
  const activity = item.status !== "in_progress" && children?.some(c => c.status === "in_progress" && !c.detached) ? "Running"
    : children?.some(c => c.detached) ? "Last reported running" : undefined;
  const details = children?.filter(c => c.kind !== "terminal" || c.status !== "completed" || histories?.has(c.id) || c.items.length || c.stopId || c.progress);
  return <ItemView item={item} onFork={onFork} prompt={prompt} steer={steer} final={final} harness={props.harness} activity={activity}
    detail={details?.length ? details.map(child => <ChildHistory key={child.id} child={child} {...props} actions={actions} attached />) : undefined} />;
}

/** A native task can start without a tool call, including when Terret joins a running thread. */
export function DetachedChild({ child, actions: given, ...props }: Partial<HistoryProps> & { child: Work }) {
  const context = useTranscriptActions();
  const actions = given ?? context;
  const [open, setOpen] = useOpen("child:" + child.id);
  return <details className="child-work" open={open} onToggle={e => setOpen(e.currentTarget.open)}><summary>
    <span>{child.agentNickname ?? child.title} · {childStatusLabel(child)}</span>
    <ChevronRight size={12} className="chevron" aria-hidden="true" />
  </summary>{open && <ChildHistory child={child} {...props} actions={actions} />}</details>;
}

export function ChildHistory({ child, all, actions, harness, attached, transcriptOnly }: HistoryProps & { child: Work; attached?: boolean; transcriptOnly?: boolean }) {
  const { pending, error, act } = useAction();
  const sessionId = actions.historySessionId;
  const snapshotSeq = useSessionView(s => s.snapshotSeq);
  const hasItems = useSessionView(s => s.childrenWithItems.has(child.id));
  const loaded = useSessionView(s => s.loadedChildren.has(child.id));
  const [attempt, retry] = useState(0);
  const [loadError, setLoadError] = useState("");
  useRequest([sessionId, snapshotSeq, loaded, child.id, hasItems, attempt], () => {
    if (!sessionId || loaded || !hasItems) return;
    setLoadError("");
    return loadPage(sessionId, { kind: "child", childId: child.id });
  }, () => {}, setLoadError);
  const work = all?.filter(c => c.parentId === child.id && c.id !== child.id);
  const props = { all, work, actions, harness: child.subagent?.harness ?? harness };
  const label = attached && child.kind === "terminal" ? "Terminal" : child.agentNickname ?? child.title;
  return <section className="child-history" aria-label={label}>
    {!transcriptOnly && <div className="child-heading"><strong>{label}</strong>{child.agentRole && <span>{child.agentRole}</span>}
      <span>{childStatusLabel(child)}</span>
      {child.stopId && actions.stopChild && <Button aria-label={"Stop " + child.title} disabled={pending} onClick={() => void act(() => actions.stopChild!(child.id, child.stopId!))}>Stop</Button>}
      {child.forkId && actions.forkChild && <Button aria-label={"Fork " + child.title} variant="gray" disabled={pending} onClick={() => void act(() => actions.forkChild!(child.id))}>Fork</Button>}
    </div>}
    {sessionId && hasItems && !loaded && (loadError
      ? <div role="alert">{loadError} <Button onClick={() => retry(n => n + 1)}>Retry</Button></div> : <p>Loading history…</p>)}
    {error && <p role="alert">{error}</p>}
    {transcriptOnly && !hasItems && !child.items.length && !child.progress && <p>No transcript messages yet.</p>}
    {child.progress && <div className="selectable">{child.progress}</div>}
    <TranscriptActionsContext.Provider value={{ openFile: child.subagent ? child.cwd && actions.openFile ? (path, line) => actions.openFile!(path, line, child.id) : undefined : actions.openFile }}>
      {child.items.map(item => <div key={item.id} data-item-id={item.id}><ChildItem item={item} {...props} /></div>)}
      {work?.filter(c => !child.items.some(i => i.kind === "tool" && i.id === c.parentItemId))
        .map(c => <DetachedChild key={c.id} child={c} {...props} />)}
    </TranscriptActionsContext.Provider>
  </section>;
}
