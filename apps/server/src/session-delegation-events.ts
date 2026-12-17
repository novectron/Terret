import type { HarnessEvent } from "@terret/harness-api";
import type { SessionView } from "@terret/protocol";
import type { Entry, SessionCore } from "./session-core.ts";

export function recordDelegatedTurn(core: SessionCore, entry: Entry, event: Extract<HarnessEvent, { type: "turn.completed" }>,
  previous: SessionView, view: SessionView) {
  const id = entry.summary.id;
  // Stop and acknowledged replacements may already have settled the result receipt.
  if (entry.summary.delegatedBy && event.turnId !== entry.dispatch.stoppedTurn && !entry.goingOffline &&
    (event.activeRoot ?? previous.activeTurnId === event.turnId)) {
    return core.delegation.recordTurnResult(id, event.turnId,
      { ...event, items: view.items.filter(item => item.turnId === event.turnId) });
  }
}

export function delegationSideEffects(core: SessionCore, entry: Entry, event: HarnessEvent, previous: SessionView) {
  const id = entry.summary.id;
  if (entry.summary.delegatedBy && !entry.goingOffline) {
    // The user answers in Terret, while the parent can stay asleep.
    if (event.type === "request.opened") {
      const request = event.request;
      return core.repos.transaction(() => core.delegation.recordNotice(id, `request:${request.id}`,
        request.kind === "question" ? "Waiting for your answer." : "Waiting for your approval.", "needs-input", false));
    } else if ("item" in event && event.item.kind === "question" && event.item.delivery === "open") {
      const question = event.item;
      return core.repos.transaction(() => core.delegation.recordNotice(id, `question:${question.id}`,
        "Waiting for your answer.", "needs-input", false));
    } else if (event.type === "session.status" && event.status === "error") {
      const detail = event.message ?? "The CLI could not start.";
      const turn = event.failedTurnId ?? previous.activeTurnId;
      return core.repos.transaction(() => core.delegation.recordNotice(id, turn ? `turn:${turn}` : `error:${detail}`, detail, "failed"));
    }
  }
}
