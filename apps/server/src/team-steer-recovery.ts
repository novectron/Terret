import { readCatchUp } from "./launch-config.ts";
import type { SessionCore } from "./session-core.ts";

export async function reconcileSteer(core: SessionCore, attempt: { sessionId: string; dispatchId: string; turnId: string }) {
  const { sessionId, dispatchId, turnId } = attempt;
  const entry = core.entry(sessionId);
  const { nativeId, harness } = entry.summary;
  const adapter = core.harnesses.get(harness);
  if (!nativeId || !adapter || !core.fabric) return "unknown";
  if (adapter.teamContract?.checkSteer) {
    const state = await adapter.teamContract.checkSteer(nativeId, dispatchId, turnId).catch(() => "unknown");
    if (state !== "delivered") return state;
  } else {
    const history = await readCatchUp(core, entry, nativeId, {
      // The expected turn is a comparison target, never evidence of actual delivery.
      includeCompletions: true, pendingTurnIds: new Set([turnId]),
      pendingPrompts: new Map([[dispatchId, { turnId: null, steer: true }]]),
    });
    const found = history?.clientMessageTurns?.get(dispatchId);
    if (!found) return "unknown";
    if (found !== turnId) return "other";
  }
  if (entry.summary.nativeId !== nativeId || !core.repos.teamDeliveries.unconfirmed().some(d =>
    d.dispatchId === dispatchId && d.sessionId === sessionId && d.turnId === turnId)) return "unknown";
  core.repos.queue.updateQueueItem(dispatchId, { state: "done", turnId });
  core.fabric.deliverySteered(sessionId, turnId, dispatchId);
  core.fabric.memberChanged(sessionId);
  return "delivered";
}
