import type { SessionEvent } from "@terret/protocol";
import type { Entry, SessionCore } from "./session-core.ts";
import { reportedLimit } from "./fabric/presence.ts";
import { activeTeam, confirmedTeamTurn, usesQueue } from "./session-membership.ts";

/** Commit the account report, individual reset decisions and any continuation before waking a lane. */
export function setRateLimits(core: SessionCore, ids: string[], resetAt: number | null, record?: () => void): void {
  const now = Date.now();
  const changed = core.repos.transaction(() => {
    record?.();
    return ids.flatMap(id => {
      const entry = core.entries.get(id);
      if (!entry || entry.summary.rateLimitResetAt === resetAt) return [];
      const { autoResume, rateLimitResetAt } = entry.summary;
      if (resetAt !== 0 && !usesQueue(core, entry)) core.turnQueue.deferSoloQueue(id);
      const limitResumeAt = resetAt === 0 && !autoResume ? rateLimitResetAt || now : null;
      core.repos.sessions.updateSession(id, { rateLimitResetAt: resetAt, limitResumeAt });
      if (limitResumeAt !== null && activeTeam(core, entry)) core.repos.teams.holdAfterLimit(id, limitResumeAt);
      return [{ entry, patch: { rateLimitResetAt: resetAt, limitResumeAt } }];
    });
  });
  for (const { entry, patch } of changed) {
    core.updateSummary(entry, patch, false);
    scheduleLimitReset(core, entry);
    for (const wake of entry.dispatch.idleWaiters ?? []) wake();
  }
}

export function setAutoResume(core: SessionCore, sessionId: string, autoResume: boolean): void {
  const entry = core.entry(sessionId);
  core.updateSummary(entry, { autoResume }, false);
}

export function resumeAfterLimit(core: SessionCore, sessionId: string, resetAt: number): void {
  const entry = core.entry(sessionId);
  if (entry.summary.limitResumeAt !== resetAt || entry.summary.rateLimitResetAt !== 0) return;
  const team = activeTeam(core, entry);
  core.repos.transaction(() => {
    core.repos.sessions.updateSession(sessionId, { limitResumeAt: null });
    if (team) core.repos.teams.setMemberHeld(sessionId, false);
  });
  core.updateSummary(entry, { limitResumeAt: null }, false);
  core.turnQueue.reconsider(sessionId);
}

export function inputDeferred(core: Pick<SessionCore, "repos">, { summary }: Entry): boolean {
  return summary.rateLimitResetAt !== 0 || summary.limitResumeAt !== null || core.repos.queue.hasDeferredInputs(summary.id);
}

export function observeLimit(core: SessionCore, entry: Entry, event: Extract<SessionEvent, { type: "rateLimits.updated" | "turn.completed" }>): void {
  const { id, rateLimitResetAt } = entry.summary;
  const now = Date.now();
  let reset = reportedLimit(event, entry.view?.rateLimits ?? [], rateLimitResetAt, now);
  if (event.type === "turn.completed" && reset !== undefined) {
    // Replays cannot reopen a consumed reset. A retry denied with an expired deadline needs a fresh report.
    if (core.repos.queue.hasLimitContinuation(id, event.turnId)) reset = undefined;
    else if (reset && reset <= now && core.repos.queue.isContinuationTurn(id, event.turnId)) reset = null;
  }
  if (reset === undefined) return;
  const member = activeTeam(core, entry);
  const cutoff = event.type === "turn.completed" ? event.turnId : undefined;
  const record = () => {
    if (!cutoff || event.type !== "turn.completed" || entry.summary.delegatedBy || entry.dispatch.stoppedTurn === cutoff ||
      !member && core.repos.queue.isScheduledTurn(id, cutoff)) return;
    const dispatched = member && core.repos.queue.activeQueueItemForTurn(id, cutoff);
    const team = !!member && (event.kind === "fabric" || confirmedTeamTurn(core, id, event) ||
      (event.kind === "other" && !event.echoed?.length && dispatched && dispatched.origin === "fabric"));
    core.turnQueue.record(id, { origin: team ? "fabric" : "private", limitDeferred: true, resumeOf: cutoff,
      input: [{ type: "text", text: "Continue where you left off." }] });
  };
  if (core.fabric && member) core.fabric.rateLimit(id, reset, record);
  else setRateLimits(core, [id], reset, record);
  if (cutoff) core.turnQueue.reconsider(id);
}

export function scheduleLimitReset(core: SessionCore, entry: Entry): void {
  clearTimeout(entry.resetTimer);
  const resetAt = entry.summary.rateLimitResetAt;
  if (!resetAt) return;
  const delay = resetAt - Date.now();
  entry.resetTimer = setTimeout(() => {
    // Long windows may span several timers, and the system clock can move backward.
    if (Date.now() < resetAt) return scheduleLimitReset(core, entry);
    entry.resetTimer = undefined;
    setRateLimits(core, [entry.summary.id], 0);
  }, Math.max(0, Math.min(delay, 2_147_483_647))).unref();
}
