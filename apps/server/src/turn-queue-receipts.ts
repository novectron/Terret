import type { Item } from "@terret/protocol";
import type { Repos, TurnQueueRow } from "@terret/store";
import type { Host, Lane, TurnEvent } from "./turn-queue-state.ts";

export function currentGeneration(repos: Repos, row: TurnQueueRow): boolean {
  return row.stopGeneration === repos.sessions.stopGeneration(row.sessionId);
}

export function stampInput(repos: Repos, sessionId: string, item: Extract<Item, { kind: "user_message" }>, receipt?: TurnQueueRow): Item {
  const row = receipt ?? repos.queue.inputReceipt(sessionId, item.id);
  if (!row) return item;
  if (row.delegated && row.sender !== null) return { ...item, origin: "agent", sender: row.sender,
    ...(repos.delegation.isResultWake(sessionId, row.id) && { delegationResult: true as const }) };
  if (row.origin === "private") return { ...item, origin: "you", input: row.input };
  if (row.sender !== null) return { ...item, origin: "agent", sender: row.sender };
  return { ...item, origin: "fabric" };
}

export function recordTurnReceipt(repos: Repos, teamEnabled: Host["teamEnabled"], lane: Lane, sessionId: string, event: TurnEvent) {
  repos.transaction(() => {
    bindTurnReceipt(repos, sessionId, event);
    if (event.type === "turn.completed") repos.queue.clearSoloTurn(sessionId, event.turnId);
    if (event.type === "turn.started" && !teamEnabled(sessionId) && repos.delegation.get(sessionId)?.state !== "stopped") {
      const active = lane.active;
      const id = !active?.turnId || active.turnId === event.turnId ? active?.soloItemId : undefined;
      const row = id ? repos.queue.getQueueItem(id) : repos.queue.queueItemForMessage(sessionId, event.turnId);
      if (!lane.soloStop && (!row || currentGeneration(repos, row))) {
        repos.queue.markSoloTurn(sessionId, event.turnId, id);
        // The start event can beat the send receipt. A crash here must not replay the original input.
        if (id && row?.state !== "failed") repos.queue.updateQueueItem(id, { state: "done", mode: "queue", turnId: event.turnId });
      }
    }
  });
}

export function bindTurnReceipt(repos: Repos, sessionId: string, event: TurnEvent): void {
  const find = (id: string) => {
    const row = repos.queue.queueItemForMessage(sessionId, id);
    if (row && (!row.delegated || currentGeneration(repos, row))) return row;
  };
  const dispatch = event.dispatchId ? find(event.dispatchId) : undefined;
  if (dispatch?.origin === "fabric" && (event.type !== "turn.started" || !event.dispatchPending)) {
    repos.teamDeliveries.recordStart(dispatch.id);
  }
  if (event.type === "turn.kind") {
    if (dispatch) repos.queue.updateQueueItem(dispatch.id, { state: "bound", turnId: event.turnId });
    return;
  }
  if (event.type === "turn.completed") {
    const provisional = repos.queue.activeQueueItemForTurn(sessionId, event.turnId);
    if (provisional && provisional.id !== dispatch?.id) {
      const state = event.outcome === "failed" ? "failed"
        : event.outcome === "completed" && event.dispatchPending ? "dispatched" : "done";
      const turnId = state === "dispatched" ? null : event.turnId;
      if (state !== provisional.state || turnId !== provisional.turnId) repos.queue.updateQueueItem(provisional.id, { state, turnId });
    }
    if (!dispatch && event.outcome !== "completed") repos.queue.failUnboundCompaction(sessionId);
  }
  if (dispatch && event.type === "turn.started" && event.dispatchPending) {
    repos.queue.updateQueueItem(dispatch.id, { turnId: event.turnId });
  } else if (dispatch) {
    const state = event.type === "turn.started" ? "bound" : event.outcome === "failed" ? "failed" : "done";
    repos.queue.updateQueueItem(dispatch.id, { state, turnId: event.turnId });
  }
  for (const id of event.folded ?? []) {
    const row = find(id);
    if (row) repos.queue.updateQueueItem(row.id, { state: "folded", turnId: event.turnId });
  }
}
