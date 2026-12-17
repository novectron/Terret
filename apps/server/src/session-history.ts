import type { Entry, SessionCore } from "./session-core.ts";
import { promptActionsAllowed } from "@terret/acf-agent";
import type { HarnessSession, NativeFileRewind } from "@terret/harness-api";
import { COMPACTION_REWIND_LIMIT, compactedTurns, advanceReplyBoundary, forkReply, type ReplyBoundary, ErrorCode, RpcError, type ChildTranscript, type FileRewindOutcome, type ForkPoint, type Item, type SessionView } from "@terret/protocol";
import type { Checkpointer } from "./checkpoints.ts";
import type { Repos } from "@terret/store";
import { rewindFromCheckpoints } from "./restore-checkpoint.ts";

export function checkConversationPoint(core: SessionCore, entry: Entry, turnId: string): void {
  if (compactedTurns(!!core.harnesses.get(entry.summary.harness)?.capabilities.rewindStopsAtCompaction, core.view(entry).items).has(turnId)) {
    throw new RpcError(ErrorCode.InvalidParams, COMPACTION_REWIND_LIMIT);
  }
}

export function turnOrder(items: Item[]): string[] {
  return [...new Set(items.flatMap(i => i.turnId ? [i.turnId] : []))];
}

/** Include session notices only up to the cut, and keep a steer with its original turn. */
export function forkHistory(view: SessionView, point?: ForkPoint) {
  if (!point) return { items: view.items.filter(i => i.status !== "in_progress"), fresh: false };
  const order = turnOrder(view.items);
  const { turnId, position } = point;
  const index = order.indexOf(turnId);
  const steps = view.items.filter(i => i.turnId === turnId);
  const reply: ReplyBoundary = {};
  for (const item of steps) advanceReplyBoundary(reply, item);
  if (index < 0 || !(position === "before" ? promptActionsAllowed(steps.find(i => i.kind === "user_message")) : forkReply(reply))) {
    throw new RpcError(ErrorCode.InvalidParams, "That message is no longer a fork point");
  }
  if (position === "after" && view.activeTurnId === turnId) throw new RpcError(ErrorCode.Conflict, "Wait for the reply to finish");
  const count = position === "before" ? index : index + 1;
  const kept = new Set(order.slice(0, count));
  const cut = position === "before" ? view.items.findIndex(i => i.turnId === turnId) : view.items.findLastIndex(i => i.turnId === turnId) + 1;
  const items = count ? view.items.filter((i, n) => i.status !== "in_progress" && (i.turnId ? kept.has(i.turnId) : n < cut)) : [];
  return { items, fresh: count === 0 };
}

/** Copy only the work below retained rows. Native actions still belong to the source session. */
export function forkChildren(children: ChildTranscript[], source: string | undefined, kept: Item[], turns: Map<string, string>, itemIds?: ReadonlyMap<string, string>) {
  const copies: ChildTranscript[] = [];
  const ids = new Set(children.map(c => c.id));
  function copy(parent: string | undefined, rows: Item[], inheritedTurn?: string | null) {
    for (const { items, ...child } of children.filter(c => parent ? c.parentId === parent : !ids.has(c.parentId))) {
      const row = rows.find(i => i.id === child.parentItemId);
      const origin = child.parentTurnId;
      if (!row && !(origin && rows.some(i => i.turnId === origin))) continue;
      const rootTurnId = inheritedTurn === undefined ? turns.get(origin ?? "") ?? null : inheritedTurn;
      const parentItemId = inheritedTurn === undefined && row ? itemIds?.get(row.id) ?? row.id : child.parentItemId;
      copies.push({ ...child, parentItemId, rootTurnId, parentTurnId: inheritedTurn === undefined ? rootTurnId : origin,
        status: child.status === "in_progress" ? "interrupted" : child.status, stopId: undefined, detached: undefined,
        completedAt: child.status === "in_progress" ? Date.now() : child.completedAt,
        items: items.map(i => i.status === "in_progress" ? { ...i, status: "interrupted" } : i) });
      copy(child.id, items, rootTurnId);
    }
  }
  copy(source, kept);
  return copies;
}

export function nativeRewindAllowsFallback(result: NativeFileRewind | undefined) {
  return !result || result.missingCheckpoint === true;
}

export async function rewindTurnFiles(repos: Repos, checkpoints: Checkpointer, cwd: string, sessionId: string, turnId: string, timeline: string[], live: Pick<HarnessSession, "rewindFiles"> | undefined,
  allowFallback: boolean, requireIdle: () => void): Promise<FileRewindOutcome> {
  try {
    return await checkpoints.restoreFiles(cwd, async git => {
      requireIdle();
      if (live?.rewindFiles) {
        let native: NativeFileRewind;
        try {
          native = await live.rewindFiles(turnId);
        } catch (err) {
          native = { source: "native", canRewind: false, filesChanged: [], error: err instanceof Error ? err.message : String(err) };
        }
        if (!git || !allowFallback || !nativeRewindAllowsFallback(native) || !repos.checkpoints.getCheckpoint(sessionId, turnId)?.after) return native;
      }
      if (!git) throw new Error("This turn's Git checkout is unavailable.");
      const filesChanged = await rewindFromCheckpoints(repos, cwd, sessionId, turnId, timeline);
      return { source: "checkpoint", canRewind: true, filesChanged };
    });
  } catch (err) {
    return { source: "checkpoint", canRewind: false, filesChanged: [], error: err instanceof Error ? err.message : String(err) };
  }
}
