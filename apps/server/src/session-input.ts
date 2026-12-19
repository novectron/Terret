import { resolveChats } from "./chat-context.ts";
import { usesQueue, isTeamMember } from "./session-membership.ts";
import { BusyError, jobChanged } from "@terret/harness-api";
import {
  ErrorCode,
  RpcError,
  type UserInput,
} from "@terret/protocol";
import { titleFromFirstPrompt } from "./session-title.ts";
import type { Entry, SessionCore } from "./session-core.ts";
import * as sessionRateLimit from "./session-rate-limit.ts";
import * as delegationHost from "./session-delegation.ts";
import * as registry from "./harness-registry.ts";
import { stopGuard, trackNativeSend } from "./session-dispatch.ts";

type Action = "send" | "steer" | "interrupt-and-send" | "compact" | "interrupt" | "scheduled" | "delegated";

export function admit(core: SessionCore, sessionId: string, action: Action, expectedTurnId?: string) {
  const entry = core.entry(sessionId);
  if (action === "interrupt") {
    if (expectedTurnId && (!core.isBusy(entry, "turn") || core.view(entry).activeTurnId !== expectedTurnId)) throw jobChanged();
    return entry;
  }
  if (action === "delegated" && (entry.goingOffline || core.turnQueue.isStoppingSolo(sessionId) || entry.summary.archived || entry.summary.nativeGone))
    throw new Error("Open an available child chat before sending a follow-up.");
  core.requireNativeHistory(sessionId);
  if (entry.view?.cliAttached) throw new RpcError(ErrorCode.Conflict, "Close the CLI before continuing in Terret.");
  if (core.turnQueue.isStoppingSolo(sessionId)) throw new RpcError(ErrorCode.Conflict, "The session is stopping");
  if (entry.goingOffline === "workspace") throw new RpcError(ErrorCode.Conflict, "Workspace folders are changing");
  if ((action === "steer" || action === "compact") && (entry.historyAction === "rewind" || entry.historyAction === "commit")) throw new BusyError();
  if (entry.summary.delegatedBy) {
    core.delegation.requireUnarchived(sessionId);
    if (entry.goingOffline) throw new RpcError(ErrorCode.Conflict, "The session is closing");
    if (action !== "scheduled" && core.repos.delegation.get(sessionId)?.state === "failed") core.repos.delegation.state(sessionId, "ready");
  }
  return entry;
}

async function submit(core: SessionCore, sessionId: string, action: "send" | "steer" | "compact" | "interrupt-and-send",
  input: UserInput, clientMessageId?: string, compactInstructions?: string) {
  const entry = admit(core, sessionId, action);
  input = resolveChats(core, sessionId, input);
  const team = usesQueue(core, entry);
  const compact = action === "compact";
  const deferred = () => sessionRateLimit.inputDeferred(core, entry);
  if (compactInstructions && (!registry.harness(core, entry.summary.harness).capabilities.compactInstructions || isTeamMember(core, sessionId)))
    throw new RpcError(ErrorCode.InvalidParams, "The CLI supports compaction instructions only in an eligible solo session.");
  if (!team && action === "steer") {
    if (core.turnQueue.hasHeldSoloMessages(sessionId) || entry.summary.delegatedBy && !core.isBusy(entry, "turn")) action = "send";
    else if (!deferred() && !registry.harness(core, entry.summary.harness).capabilities.steer)
      throw new RpcError(ErrorCode.InvalidRequest, "This harness can't steer a running turn");
  }
  if (!compact && action !== "steer") titleFromFirstPrompt(core, entry, input);
  if (!team && action === "interrupt-and-send" && !deferred()) {
    const { current } = stopGuard(core.repos, sessionId);
    await trackNativeSend(entry, async () => {
      if (!current()) return;
      const live = await core.lifecycle.ensureLive(entry, false);
      if (current() && !deferred()) {
        core.turnQueue.interruptSolo(sessionId);
        await live.interrupt(true);
      }
    });
    if (!current()) return { turnId: null };
  }
  const limitDeferred = deferred();
  return core.turnQueue.enqueue(sessionId, {
    origin: compact && team ? "other" : "private", input, clientMessageId, limitDeferred,
    operation: compact ? "compact" : "send", compactInstructions,
    mode: limitDeferred ? "queue" : action === "steer" ? "steer" : team && action === "interrupt-and-send" ? action : "queue",
  });
}

export function send(core: SessionCore, sessionId: string, input: UserInput, mode?: "queue" | "interrupt-and-send", dispatchId?: string) {
  return submit(core, sessionId, mode === "interrupt-and-send" ? mode : "send", input, dispatchId);
}

export async function steer(core: SessionCore, sessionId: string, input: UserInput, dispatchId?: string) {
  await submit(core, sessionId, "steer", input, dispatchId);
}

export async function compact(core: SessionCore, sessionId: string, instructions?: string) {
  await submit(core, sessionId, "compact", [], undefined, instructions);
}

export function pendingStop(core: SessionCore, id: string) {
  for (let root: string | undefined = id; root; root = core.repos.delegation.get(root)?.parentId) {
    const work = core.subtreeStops.get(root);
    if (work) return work;
  }
}

export async function interrupt(core: SessionCore, sessionId: string, expectedTurnId?: string, record?: () => void): Promise<void> {
  const pending = pendingStop(core, sessionId);
  if (pending) {
    if (record) core.repos.transaction(record);
    return pending;
  }
  if (!core.entries.has(sessionId) && core.repos.delegation.get(sessionId)) {
    core.delegation.stop(sessionId, record);
    return;
  }
  const entry = admit(core, sessionId, "interrupt", expectedTurnId);
  if (isTeamMember(core, entry.summary.id) && !core.repos.delegation.children(sessionId).length) return interruptOwn(core, entry, expectedTurnId);
  const descendants = core.delegation.stop(sessionId, record);
  if (entry.summary.delegatedBy) delegationHost.delegationQueueChanged(core, sessionId);
  const chats = [entry, ...descendants.flatMap(row => core.entries.get(row.id) ?? [])];
  const settle = async () => {
    const subtree = !!entry.summary.delegatedBy || descendants.length > 0;
    const stopped = await Promise.allSettled(chats.map(chat => isTeamMember(core, chat.summary.id)
      ? interruptOwn(core, chat, expectedTurnId)
      : stopSoloChat(core, chat, subtree, chat === entry ? expectedTurnId : undefined)));
    const failure = stopped.find(s => s.status === "rejected");
    if (failure) throw failure.reason;
  };
  const work = settle().finally(() => core.subtreeStops.delete(sessionId));
  core.subtreeStops.set(sessionId, work);
  return work;
}

export function stopSoloChat(core: SessionCore, entry: Entry, subtree: boolean, expectedTurnId?: string) {
  const id = entry.summary.id;
  entry.dispatch.stoppedTurn = core.view(entry).activeTurnId ?? entry.dispatch.stoppedTurn;
  return core.turnQueue.stopSoloDispatch(id, async turnId => {
    entry.dispatch.stoppedTurn = turnId ?? core.view(entry).activeTurnId ?? entry.dispatch.stoppedTurn;
    await Promise.allSettled(entry.dispatch.sends ?? []);
    if (entry.offlineWork) await entry.offlineWork.catch(() => {});
    try {
      await interruptOwn(core, entry, expectedTurnId);
    } finally {
      // Closing retires a turn or native follow-up that survived the interrupt receipt.
      if (subtree && (entry.summary.delegatedBy || core.isBusy(entry, "turn") || entry.starting)) {
        await core.lifecycle.whileGoingOffline([entry], async () => {
          await core.lifecycle.closeLive(entry);
          const turnId = core.view(entry).activeTurnId;
          if (turnId) core.apply(entry, { type: "turn.completed", turnId, outcome: "interrupted",
            stoppedByUser: true, error: null, durationMs: null });
          core.apply(entry, { type: "session.status", status: "idle" });
        });
      }
    }
  });
}

export async function interruptOwn(core: SessionCore, entry: Entry, expectedTurnId?: string) {
  const sessionId = entry.summary.id;
  if (!isTeamMember(core, entry.summary.id) && core.repos.drafts.stopGoalSetup(sessionId)) core.goals.recoverStops(core);
  if (!entry.live) return;
  if (usesQueue(core, entry)) {
    const privateTurn = !entry.launched.team && core.isBusy(entry, "turn");
    await core.turnQueue.stopTurn(sessionId, entry.live, privateTurn, expectedTurnId);
  } else {
    core.turnQueue.interruptSolo(sessionId);
    await entry.live.interrupt(true, expectedTurnId);
  }
}

export async function stopDelegatedChildren(core: SessionCore, sessionId: string): Promise<void> {
  core.entry(sessionId);
  const stopped = await Promise.allSettled(core.repos.delegation.children(sessionId).map(child => interrupt(core, child.id)));
  const failure = stopped.find(result => result.status === "rejected");
  if (failure) throw failure.reason;
}
