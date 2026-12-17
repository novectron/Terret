import type { Repos } from "@terret/store";
import type { Delivery } from "./turn-queue.ts";
import type { Host } from "./turn-queue-state.ts";

type RecordDelivery = (sessionId: string, delivery: Delivery) => string;

export function recoverQueue(repos: Repos, teamEnabled: Host["teamEnabled"], record: RecordDelivery,
  soloSignIn: ReadonlyMap<string, boolean>, markers: ReadonlyMap<string, string>, unreadable: ReadonlySet<string>) {
  return repos.transaction(() => {
    for (const [sessionId, turnId] of markers) {
      continueInterrupted(repos, teamEnabled, record, sessionId, turnId, !!soloSignIn.get(sessionId));
    }
    const ids = repos.queue.recoverQueue(unreadable);
    for (const id of ids) {
      if (!soloSignIn.get(id)) repos.queue.discardRestartContinuation(id);
      if (!teamEnabled(id)) repos.queue.resetSoloPromotions(id, soloSignIn.has(id));
    }
    return ids;
  });
}

export function recoverSession(repos: Repos, teamEnabled: Host["teamEnabled"], record: RecordDelivery,
  sessionId: string, turnId: string | undefined, signedIn: boolean | undefined) {
  repos.transaction(() => {
    if (turnId) continueInterrupted(repos, teamEnabled, record, sessionId, turnId, !!signedIn);
    repos.queue.recoverDispatched([], sessionId);
    repos.queue.resetSoloPromotions(sessionId, signedIn !== undefined);
  });
}

function continueInterrupted(repos: Repos, teamEnabled: Host["teamEnabled"], record: RecordDelivery, sessionId: string, turnId: string, signedIn: boolean) {
  if (repos.queue.interruptedTurn(sessionId) !== turnId) return;
  repos.queue.clearSoloTurn(sessionId, turnId);
  if (signedIn && repos.sessions.getSession(sessionId)?.nativeId && !teamEnabled(sessionId) &&
    !repos.delegation.hasWake(sessionId)) {
    record(sessionId, { origin: "other", resumeOf: turnId,
      input: [{ type: "text", text: "Continue where you left off. The app restarted." }] });
  }
}
