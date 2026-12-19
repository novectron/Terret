import { reconcileSteer } from "./team-steer-recovery.ts";
import { usesQueue } from "./session-membership.ts";
import * as children from "./session-children.ts";
import { catchUpNoticeId } from "./history-catchup.ts";
import { DelegationService } from "./delegation.ts";
import type { Entry, SessionCore } from "./session-core.ts";
import * as sessionRateLimit from "./session-rate-limit.ts";
import * as registry from "./harness-registry.ts";
import * as delegationHost from "./session-delegation.ts";
import * as launch from "./launch-config.ts";
import * as goals from "./session-goals.ts";

export async function recoverTeamQueue(core: SessionCore, continueAfterRestart = false, recoverSchedules?: () => void): Promise<void> {
  core.continueAfterRestart = continueAfterRestart;
  const markers = new Map(core.repos.queue.interruptedTurns().map(row => [row.sessionId, row.turnId]));
  const chats = new Set([...core.unreadableRestarts, ...markers.keys()]);
  for (const row of core.repos.delegation.all()) {
    if (row.state === "reserved") {
      core.repos.delegation.state(row.id, "failed", "The app restarted before the launch was ready. Start a new task if it is still needed.");
    } else if (row.state === "ready") {
      chats.add(row.id);
    }
  }
  for (const id of chats) {
    const entry = core.entries.get(id);
    if (!entry || entry.live || entry.starting || entry.goingOffline) markers.delete(id);
    else if (await reconcileRestart(core, entry, markers.get(id), false)) core.unreadableRestarts.delete(id);
    else {
      markers.delete(id);
      core.unreadableRestarts.add(id);
    }
  }
  core.repos.delegation.holdRestartWakes(continueAfterRestart);
  recoverSchedules?.();
  const members = core.listSessions(true).filter(s => s.team && core.harnesses.has(s.harness));
  const solo = continueAfterRestart ? core.repos.queue.recoverySessionIds().map(id => core.entry(id))
    .filter(e => !usesQueue(core, e) && !e.summary.archived && !e.summary.nativeGone && core.harnesses.has(e.summary.harness))
    .map(e => e.summary) : [];
  const signedIn = new Set<string>();
  await Promise.all([...new Set([...members, ...solo].map(s => s.harness))].map(async id => {
    if (await registry.recoverySignedIn(core, id)) signedIn.add(id);
  }));
  core.turnQueue.recover(new Map(solo.map(s => [s.id, signedIn.has(s.harness)])), markers, core.unreadableRestarts);
  for (const attempt of core.repos.teamDeliveries.unconfirmed()) {
    if (core.teamsEnabled()) await reconcileSteer(core, attempt);
  }
  for (const entry of core.entries.values()) {
    if (entry.summary.delegatedBy) delegationHost.delegationQueueChanged(core, entry.summary.id);
    sessionRateLimit.scheduleLimitReset(core, entry);
  }
}

export async function reconcileRestart(core: SessionCore, entry: Entry, marker: string | undefined, wake: boolean): Promise<boolean> {
  if (usesQueue(core, entry)) return true;
  const { id, nativeId, nativeGone, harness } = entry.summary;
  const link = core.repos.delegation.get(id);
  const child = link?.state === "ready";
  if (child && marker) {
    if (core.repos.delegation.receipt(link.parentId, "result", JSON.stringify([id, `turn:${marker}`]))) {
      core.repos.queue.clearSoloTurn(id, marker);
      marker = undefined;
    } else core.repos.delegation.startResult(id, marker);
  }
  const results = new Set(child ? core.repos.delegation.pendingResultTurns(id) : []);
  const pending = child || marker ? core.repos.delegation.unconfirmedInputs(id) : [];
  if (!results.size && !pending.length && !marker) return true;
  if (!nativeId || nativeGone || !core.harnesses.has(harness)) return false;
  const generation = core.repos.sessions.stopGeneration(id);
  const pendingTurnIds = new Set(results);
  if (marker) pendingTurnIds.add(marker);
  const history = await launch.readCatchUp(core, entry, nativeId, {
    includeCompletions: true,
    pendingTurnIds,
    pendingPrompts: new Map(pending.map(receipt => [receipt.messageId, { turnId: receipt.turnId, steer: receipt.mode === "steer" }])),
  });
  if (!history || core.entries.get(id) !== entry || entry.summary.nativeId !== nativeId || entry.live || entry.starting ||
    entry.goingOffline || core.repos.sessions.stopGeneration(id) !== generation) return false;
  const completed = history.turnCompletions ?? {};
  const found = new Set(history.turnIds);
  for (const turn of history.clientMessageTurns?.values() ?? []) found.add(turn);
  for (const item of history.items) if (item.turnId) found.add(item.turnId);
  for (const turn of Object.keys(completed)) found.add(turn);
  let unknown = marker !== undefined && !found.has(marker);
  if (found.size) launch.applyCatchUp(core, entry, nativeId, history);
  const { items } = core.view(entry);
  const notices = core.repos.transaction(() => {
    const notices: ReturnType<DelegationService["recordNotice"]>[] = [];
    if (marker && Object.hasOwn(completed, marker)) core.repos.queue.clearSoloTurn(id, marker);
    for (const receipt of pending) {
      const turn = history.clientMessageTurns?.get(receipt.messageId) ?? (receipt.mode !== "steer" ? receipt.turnId : null);
      if (!turn || !found.has(turn)) {
        unknown = true;
        continue;
      }
      core.repos.queue.updateQueueItem(receipt.id, { state: "done", turnId: turn });
      if (child) results.add(turn);
    }
    for (const turn of results) {
      const completion = Object.hasOwn(completed, turn) ? completed[turn] : undefined;
      if (!found.has(turn) || !completion && core.repos.delegation.supersedeRequested(id, turn)) {
        unknown = true;
        continue;
      }
      notices.push(completion
        ? core.delegation.recordTurnResult(id, turn, { ...completion, items: items.filter(item => item.turnId === turn) }, core.continueAfterRestart)
        : core.delegation.recordNotice(id, `turn:${turn}`, "The app restarted before the child's result was confirmed.", "stopped", false));
    }
    return notices;
  });
  for (const notice of notices) core.delegation.publish(notice && { ...notice, wake: wake && notice.wake });
  return !unknown;
}

export async function prepareOpen(core: SessionCore, sessionId: string) {
  await core.history.onOpen(sessionId);
  const entry = core.entry(sessionId), live = entry.live;
  if (core.unreadableRestarts.has(sessionId) && !live && !entry.starting && !entry.goingOffline) {
    const signedIn = core.continueAfterRestart && !entry.summary.archived && !usesQueue(core, entry)
      ? await registry.recoverySignedIn(core, entry.summary.harness) : undefined;
    const marker = core.repos.queue.interruptedTurn(sessionId);
    if (await reconcileRestart(core, entry, marker, true) && core.unreadableRestarts.delete(sessionId)) {
      core.turnQueue.retryRecovery(sessionId, marker, signedIn);
    }
  }
  const { nativeId } = entry.summary;
  const noticeId = nativeId && catchUpNoticeId(nativeId);
  const canRetry = () => entry.live === live && !entry.starting && !entry.goingOffline && !entry.historyAction && !core.isBusy(entry, "turn")
    && !entry.summary.nativeGone && entry.summary.nativeId === nativeId && core.view(entry).items.some(i => i.id === noticeId);
  if (nativeId && canRetry()) {
    const history = await launch.readCatchUp(core, entry, nativeId);
    if (history?.items.length && core.entries.get(sessionId) === entry && canRetry()) launch.applyCatchUp(core, entry, nativeId, history);
  }
  if (nativeId && !live && !entry.summary.nativeGone) await children.restoreChildHistory(core, entry, nativeId);
  if (nativeId && goals.canUseGoals(core, entry)) {
    const current = () => core.entries.get(sessionId) === entry && entry.live === live && entry.summary.nativeId === nativeId;
    setImmediate(() => {
      if (!current()) return;
      const refresh = live && !live.needsRestart ? live.refreshGoal?.() : goals.refreshDormantGoal(core, entry, nativeId, current);
      void refresh?.catch(err => core.log.warn("could not refresh goal", { sessionId, err: String(err) }));
    });
  }
}
