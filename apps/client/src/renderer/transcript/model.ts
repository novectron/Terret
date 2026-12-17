import type { PendingPrompt } from "../state/pending-prompts.ts";
import type { ChildTranscript, FileStat, Item, SessionView, UserInput } from "@terret/protocol";
import type { turnBoundaries } from "./actions.ts";
import { activityLabel, countsLabel, finishedLabel, turnDuration, type Work } from "./labels.ts";

/**
 * The transcript is a flat list of rows derived only from item facts, so a row keeps its key for
 * its whole life. Steps of a turn fold under that turn's `work:` row; everything the user must
 * read (prompts, the reply, questions, plans, errors, notices) always stays visible.
 */
export type Row =
  | { kind: "item"; key: string; item: Item; under?: string; steer?: boolean }
  | { kind: "group"; key: string; turnId: string; calls: Work[]; under: string; label: string; live: boolean; flat?: boolean }
  | { kind: "work"; key: string; turnId: string; label: string; summary: string; defaultOpen: boolean }
  | { kind: "changes"; key: string; turnId: string; files: FileStat[] }
  | { kind: "tasks"; key: string; children: ChildTranscript[]; under?: string }
  | { kind: "pending"; key: string; input: UserInput }
  | { kind: "live"; key: string; activity: string; since?: number };

type ModelInput = {
  view: SessionView;
  boundaries: ReturnType<typeof turnBoundaries>;
  /** Top-level child work, and which of it is settled background work that belongs with its turn. */
  roots?: readonly ChildTranscript[];
  settledTasks?: readonly ChildTranscript[];
  pending?: PendingPrompt;
  startingWork?: boolean;
  cwd?: string;
};

export const workKey = (turnId: string) => "work:" + turnId;

const isStep = (item: Item): item is Work => item.kind === "tool" || item.kind === "reasoning";
/** A reasoning item with nothing to show yet: the live row already says "Thinking". */
const isEmpty = (item: Item) => item.kind === "reasoning" ? !item.text && !item.rawContent?.length
  : item.kind === "assistant_message" && !item.text;

export function buildRows({ view, boundaries, roots = [], settledTasks = [], pending, startingWork, cwd }: ModelInput): Row[] {
  const { turns, prompts, ends, retainedReplies } = boundaries;
  const active = view.activeTurnId;
  const running = new Set(view.children.filter(child => child.status === "in_progress" && !child.detached)
    .flatMap(child => child.parentItemId ? [child.parentItemId] : []));

  // Pass 1: decide per turn which items fold and where its header goes.
  const foldable = new Set<string>();
  const headers = new Map<string, Row & { kind: "work" }>();
  const stepCounts = new Map<string, number>();
  for (const [turnId, items] of turns) {
    const live = turnId === active;
    const completion = view.turnCompletions?.[turnId];
    const lastProse = live ? undefined : items.findLast(item => item.kind === "assistant_message" && !!item.text)?.id;
    const kept = (id: string) => retainedReplies.has(id) || (!items.some(item => retainedReplies.has(item.id)) && id === lastProse);
    let first: string | undefined;
    for (const item of items) {
      if (isEmpty(item)) continue;
      const folds =
        item.kind === "tool" ? !running.has(item.id) :
        item.kind === "reasoning" || item.kind === "todo" ? true :
        item.kind === "notice" ? !!item.turnDetail :
        item.kind === "assistant_message" ? !live && !kept(item.id) : false;
      if (!folds) continue;
      foldable.add(item.id);
      first ??= item.id;
    }
    if (!first || live) continue;
    const steps = items.filter(item => isStep(item) && !isEmpty(item));
    stepCounts.set(turnId, steps.length);
    headers.set(first, {
      kind: "work", key: workKey(turnId), turnId,
      label: finishedLabel(completion?.outcome, turnDuration(items, completion), steps.length),
      summary: steps.some(item => item.kind === "tool") ? countsLabel(steps, false, cwd) : "",
      // Failed and stopped turns stay itemized.
      defaultOpen: completion?.outcome === "failed" || completion?.outcome === "interrupted",
    });
  }

  // Settled background work with a folded turn sits with that turn; the rest follows the transcript.
  const toolIds = new Set(view.items.flatMap(item => item.kind === "tool" ? [item.id] : []));
  const unattached = roots.filter(child => !child.parentItemId || !toolIds.has(child.parentItemId));
  const headerTurns = new Set([...headers.values()].map(header => header.turnId));
  const tasksByTurn = new Map<string, ChildTranscript[]>();
  for (const child of unattached) {
    if (!settledTasks.includes(child) || !child.rootTurnId || !headerTurns.has(child.rootTurnId)) continue;
    tasksByTurn.set(child.rootTurnId, [...tasksByTurn.get(child.rootTurnId) ?? [], child]);
  }

  // Pass 2: emit rows in transcript order.
  const rows: Row[] = [];
  const visibleDispatches = new Set<string>();
  let group: (Row & { kind: "group" }) | undefined;
  let single: (Row & { kind: "item" }) | undefined;
  const closeGroup = () => { group = undefined; single = undefined; };
  // A finished turn ends with its settled tasks and its changes, whatever kind of item ended it.
  const finish = (item: Item) => {
    const { turnId } = item;
    if (!turnId || turnId === active || ends.get(turnId) !== item.id) return;
    closeGroup();
    const tasks = tasksByTurn.get(turnId);
    if (tasks) rows.push({ kind: "tasks", key: "tasks:" + turnId, children: tasks, under: workKey(turnId) });
    const files = view.turnChanges[turnId];
    if (files?.length) rows.push({ kind: "changes", key: "changes:" + turnId, turnId, files });
  };
  for (const item of view.items) {
    place(item);
    finish(item);
  }
  function place(item: Item) {
    const { turnId } = item;
    if (item.kind === "user_message" && item.delegationResult) return;
    if (isEmpty(item)) return;
    const header = headers.get(item.id);
    // A running turn shows its steps and the live row; its header arrives when it finishes.
    if (header) { closeGroup(); rows.push(header); }
    const under = turnId && foldable.has(item.id) ? workKey(turnId) : undefined;
    if (under && isStep(item) && !(item.kind === "tool" && item.tool === "subagent")) {
      if (group && group.turnId === turnId) group.calls.push(item);
      else if (single?.item.turnId === turnId && single.under === under) {
        // A second consecutive step turns the single row into a group keyed by its first step.
        const first = single.item as Work;
        group = { kind: "group", key: "group:" + first.id, turnId: turnId!, calls: [first, item], under, label: "", live: false };
        rows[rows.indexOf(single)] = group;
        single = undefined;
      } else {
        closeGroup();
        const row: Row & { kind: "item" } = { kind: "item", key: "item:" + item.id, item, under };
        rows.push(row);
        single = row;
      }
      return;
    }
    closeGroup();
    const steer = item.kind === "user_message" && !!turnId && prompts.get(turnId)?.id !== item.id && item.origin !== "agent" && item.origin !== "fabric";
    const dispatchId = item.kind === "user_message" ? item.dispatchId : undefined;
    const key = dispatchId && !visibleDispatches.has(dispatchId) ? "dispatch:" + dispatchId : "item:" + item.id;
    if (dispatchId) visibleDispatches.add(dispatchId);
    rows.push({ kind: "item", key, item, under, ...(steer && { steer }) });
  }
  for (const row of rows) if (row.kind === "group") {
    row.live = row.turnId === active && row.calls.some(call => call.status === "in_progress");
    row.label = countsLabel(row.calls, false, cwd);
    // A finished turn whose steps are all one group lists them under its header, without repeating the count.
    row.flat = row.turnId !== active && stepCounts.get(row.turnId) === row.calls.length;
  }
  const trailing = unattached.filter(child => !child.rootTurnId || !tasksByTurn.get(child.rootTurnId)?.includes(child));
  if (trailing.length) rows.push({ kind: "tasks", key: "tasks:end", children: trailing });
  if (pending) rows.push({ kind: "pending", key: "dispatch:" + pending.dispatchId, input: pending.input });
  if (active) {
    const items = turns.get(active) ?? [];
    rows.push({ kind: "live", key: "live", activity: activityLabel(items, view.requests),
      since: items.find(item => item.startedAt != null)?.startedAt ?? undefined });
  } else if (startingWork) rows.push({ kind: "live", key: "live", activity: "Working" });
  return rows;
}

/** Rows hidden by a closed turn. `choice` returns the user's explicit open state for a key, if any. */
export function visibleRows(rows: readonly Row[], choice: (key: string) => boolean | undefined): Row[] {
  const open = new Map<string, boolean>();
  for (const row of rows) if (row.kind === "work") open.set(row.key, choice(row.key) ?? row.defaultOpen);
  return rows.filter(row => !("under" in row) || !row.under || open.get(row.under) !== false);
}
