import type { Presence, RateLimitWindow, SessionEvent, SessionSummary } from "@terret/protocol";

type MemberState = Pick<SessionSummary, "archived" | "status" | "pendingRequests"> & {
  harnessAvailable: boolean;
  held: boolean;
  compacting: boolean;
  rateLimitResetAt: number | null;
};

/** Even private input must wait for a block, including while a member is also held. */
export function derivePresence(state: MemberState, now: number): Presence {
  if (state.archived || !state.harnessAvailable) return "offline";
  if (state.status === "awaiting-input" || state.pendingRequests > 0 || state.compacting ||
      state.rateLimitResetAt === null || state.rateLimitResetAt > now) return "blocked";
  if (state.held) return "held";
  if (state.status === "error") return "error";
  return state.status === "working" ? "working" : "idle";
}

export function isLimitFailure(event: Extract<SessionEvent, { type: "turn.completed" }>): boolean {
  return event.outcome === "failed" && event.rateLimitResetAt !== undefined;
}

/** All exhausted windows must reset. Without a reset time, wait for a fresh limit report. */
export function rateLimitResetAt(windows: RateLimitWindow[], now: number, failureResetAt?: number | null): number | null {
  const full = windows.filter(w => w.usedPercent >= 100 && (w.resetsAt === null || w.resetsAt > now));
  if (full.some(w => w.resetsAt === null)) return null;
  const lastReset = Math.max(0, ...full.map(w => w.resetsAt!));
  if (failureResetAt != null) return Math.max(lastReset, failureResetAt > now ? failureResetAt : 0);
  if (lastReset || failureResetAt === undefined) return lastReset;
  // A failure can precede the usage update. Use the next known reset in that case.
  const future = windows.flatMap(w => w.resetsAt !== null && w.resetsAt > now ? [w.resetsAt] : []);
  return future.length ? Math.min(...future) : null;
}

/** Partial telemetry mustn't release a known deadline. A fresh report can clear a limit whose reset was unknown. */
export function reportedLimit(event: Extract<SessionEvent, { type: "rateLimits.updated" | "turn.completed" }>,
  windows: RateLimitWindow[], known: number | null, now: number): number | null | undefined {
  if (event.type === "turn.completed" && !isLimitFailure(event)) return undefined;
  const failure = event.type === "turn.completed" ? event.rateLimitResetAt ?? null : undefined;
  const reset = rateLimitResetAt(event.type === "rateLimits.updated" ? event.windows : windows, now, failure);
  if (known && known > now && reset === 0) return known;
  if (known && known > now && failure === null && !windows.some(w => w.usedPercent >= 100 && w.resetsAt === null)) return Math.max(known, reset ?? 0);
  // A delayed failure can arrive just after its reset. Let the normal timer resolve that episode.
  return reset === 0 && failure ? failure : reset;
}
