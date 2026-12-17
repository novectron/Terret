import { admit } from "./session-input.ts";
import { stopGuard } from "./session-dispatch.ts";
import { ErrorCode, RpcError, type UserInput } from "@terret/protocol";
import { titleFromFirstPrompt } from "./session-title.ts";
import { sessionStatus } from "./session-entry.ts";
import type { SessionCore } from "./session-core.ts";
import * as sessionRateLimit from "./session-rate-limit.ts";
import * as projects from "./projects.ts";

function scheduleEntry(core: SessionCore, sessionId: string) {
  const entry = core.entry(sessionId);
  if (!core.isSolo(entry) || entry.summary.archived || entry.summary.nativeGone)
    throw new RpcError(ErrorCode.Conflict, "Choose an available solo chat.");
  return entry;
}

export function scheduleTarget(core: SessionCore, sessionId: string) {
  return core.publicSummary(scheduleEntry(core, sessionId));
}

export function scheduleBusy(core: SessionCore, sessionId: string) {
  const entry = core.entries.get(sessionId);
  return !!entry && core.isBusy(entry, "schedule");
}

export function scheduleOffline(core: SessionCore, sessionId: string) {
  const entry = core.entries.get(sessionId);
  return !entry?.live || !!entry.live.needsRestart || sessionStatus(entry) === "closed" || sessionStatus(entry) === "error";
}

export async function sendScheduled(core: SessionCore, sessionId: string, prompt: string, signal: AbortSignal, checkDispatch: () => string | undefined, recorded: (id: string) => void) {
  const entry = core.entry(sessionId);
  const { current } = stopGuard(core.repos, sessionId);
  const check = () => {
    signal.throwIfAborted();
    const invalid = checkDispatch();
    if (invalid) return invalid;
    if (!current()) return "The chat was stopped.";
    scheduleEntry(core, sessionId);
    if (core.probes.missing.has(entry.summary.harness)) return "The CLI is unavailable.";
    if (entry.goingOffline || entry.view?.cliAttached || entry.starting || entry.historyAction || entry.nativeMutation ||
        core.repos.queue.candidates(sessionId).length || scheduleBusy(core, sessionId) || core.turnQueue.isStoppingSolo(sessionId)) return "The chat is busy.";
    admit(core, sessionId, "scheduled");
    if (sessionRateLimit.inputDeferred(core, entry)) return "The chat is waiting for a usage limit to reset.";
  };
  const skipped = check();
  if (skipped) return skipped;
  if (!entry.live || entry.live.needsRestart || !core.lifecycle.matchesConfig(entry, entry.live, false))
    await projects.requireAddedFolder(core, entry.summary.cwd);
  const input: UserInput = [{ type: "text", text: prompt }];
  titleFromFirstPrompt(core, entry, input);
  return (await core.turnQueue.enqueue(sessionId, { origin: "private", input, scheduled: true, recorded }, check)).skipped;
}

export function nativeSchedules(core: SessionCore) {
  return [...core.entries.values()].flatMap(entry =>
    (entry.live?.needsRestart ? [] : entry.live?.nativeSchedules?.() ?? []).map(schedule => ({ ...schedule, sessionId: entry.summary.id })));
}
