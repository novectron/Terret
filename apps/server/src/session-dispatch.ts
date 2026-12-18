import { resolveChats } from "./chat-context.ts";
import { BusyError, type DispatchOptions, type HarnessSession } from "@terret/harness-api";
import { ErrorCode, RpcError } from "@terret/protocol";
import type { TurnQueueRow } from "@terret/store";
import * as delegationHost from "./session-delegation.ts";
import type { Entry, SessionCore } from "./session-core.ts";

export async function trackNativeSend<T>(entry: Entry, send: () => Promise<T>): Promise<T> {
  const pending = entry.dispatch.sends ??= new Set();
  const work = Promise.resolve().then(send);
  pending.add(work);
  try { return await work; } finally { pending.delete(work); }
}

/** Keep the submission generation across adapter restarts and native acknowledgments. */
export async function startNativeTurn<T>(core: SessionCore, entry: Entry, generation: number,
  start: (beforeDispatch: NonNullable<DispatchOptions["beforeDispatch"]>, check: () => void) => Promise<T>,
  dispatch?: { row: TurnQueueRow; live: HarnessSession } | "goal-setup"): Promise<T> {
  const id = entry.summary.id;
  const queued = dispatch && dispatch !== "goal-setup" ? dispatch : undefined;
  const delegated = queued?.row.delegated;
  const link = delegated ? core.repos.delegation.inputLinkId(id, queued.row.id) : undefined;
  const check = () => {
    if (entry.goingOffline === "workspace") throw new BusyError();
    if (core.repos.sessions.stopGeneration(id) !== generation || core.turnQueue.isStoppingSolo(id)) throw new BusyError();
    if (delegated && (!link || !core.repos.delegation.get(link))) throw new Error("This chat's delegation ended.");
    if (entry.summary.archived || entry.summary.delegatedBy) core.delegation.requireUnarchived(id);
  };
  check();
  const beforeDispatch = async () => {
    check();
    const verify = queued && entry.summary.delegatedBy ? await delegationHost.checkDelegatedDispatch(core, queued.row, queued.live) : undefined;
    return () => {
      check();
      verify?.();
      if (queued) resolveChats(core, id, queued.row.input, true);
      if (entry.summary.delegatedBy && core.repos.delegation.get(id)?.state === "stopped")
        core.repos.delegation.state(id, "ready");
    };
  };
  // Queue lanes already reserve and settle their own sends.
  if (queued) return start(beforeDispatch, check);
  if (entry.historyAction === "commit") throw new BusyError();
  const reserve = () => {
    if (!delegationHost.reserveChildTurn(core, id)) throw new RpcError(ErrorCode.Conflict, "The parent has reached its running-child limit.");
    entry.dispatch.starting = (entry.dispatch.starting ?? 0) + 1;
  };
  if (entry.summary.delegatedBy) core.repos.transaction(reserve);
  else reserve();
  try {
    // The goal receipt already handles an interrupt or compensating pause across a late reply.
    if (dispatch === "goal-setup") return await start(beforeDispatch, check);
    return await trackNativeSend(entry, () => {
      check();
      return start(beforeDispatch, check);
    });
  }
  finally {
    entry.dispatch.starting = (entry.dispatch.starting ?? 1) - 1;
    core.onActivity();
    if (entry.summary.delegatedBy) delegationHost.delegationQueueChanged(core, id);
  }
}

export function stopGuard(repos: SessionCore["repos"], id: string) {
  const generation = repos.sessions.stopGeneration(id);
  return { generation, current: () => repos.sessions.stopGeneration(id) === generation };
}

