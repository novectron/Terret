import { resolveChats } from "./chat-context.ts";
import { usesQueue, taskFolder, presence } from "./session-membership.ts";
import { dirname } from "node:path";
import { storeInputAttachments } from "@terret/store";
import { randomUUID } from "node:crypto";
import { BusyError, type HarnessEvent } from "@terret/harness-api";
import { ErrorCode, RpcError, type Item, type Presence, type SessionView } from "@terret/protocol";
import { TurnQueue } from "./turn-queue.ts";
import { countRunningSubagents, sessionStatus } from "./session-entry.ts";
import { settledQuestion } from "./session-questions.ts";
import { startNativeTurn } from "./session-dispatch.ts";
import type { Entry, SessionCore } from "./session-core.ts";
import * as sessionTeam from "./session-team.ts";
import * as delegationHost from "./session-delegation.ts";

export function createTurnQueue(core: SessionCore) {
  return new TurnQueue(core.repos, {
    prepareInput: (id, input) => resolveChats(core, id, input, true),
    input: row => core.fabric ? core.fabric.deliveryInput(row) : row.input,
    steered: (id, turnId, dispatchId) => core.fabric?.deliverySteered(id, turnId, dispatchId),
    teamEnabled: (id, fabricWake) => {
      const entry = core.entries.get(id);
      return !!entry && usesQueue(core, entry, fabricWake);
    },
    canSteer: id => {
      const entry = core.entry(id);
      const adapter = core.harnesses.get(entry.summary.harness);
      if (!entry.live?.steer || !adapter?.capabilities.steer) return false;
      const receipts = adapter.teamContract?.steerReceipts;
      return !usesQueue(core, entry) || receipts === true || (receipts === "session" && !!entry.live.steerReceipts);
    },
    queueChanged: (sessionId, failure) => {
      const entry = core.entries.get(sessionId);
      if (entry?.view) for (const item of entry.view.items) {
        if (item.kind !== "question" || item.delivery !== "queued" || !item.queueId) continue;
        const settled = settledQuestion(item, core.repos.queue.getQueueItem(item.queueId), failure?.id === item.queueId ? failure.detail : undefined);
        if (settled !== item) core.apply(entry, { type: "item.updated", item: settled });
      }
      if (entry?.summary.delegatedBy) delegationHost.delegationQueueChanged(core, sessionId);
      else core.notifyAll("session.queue.changed", { sessionId });
      core.onActivity();
    },
    presence: id => queuePresence(core, core.entry(id)),
    soloSend: async (id, send) => {
      const entry = core.entry(id);
      if (entry.summary.delegatedBy) await delegationHost.delegateFolder(core, entry.summary);
      const live = await core.lifecycle.ensureLive(entry, false);
      return core.checkpoints.send(id, entry.summary.cwd, !core.isBusy(entry, "turn"), () => {
        core.requireNativeHistory(id);
        return send(live);
      });
    },
    reserveChildTurn: id => delegationHost.reserveChildTurn(core, id),
    supersedeChildTurn: (id, turnId) => core.delegation.publish(
      core.repos.transaction(() => core.delegation.supersedeTurn(id, turnId))),
    startNativeTurn: (row, live, start) =>
      startNativeTurn(core, core.entry(row.sessionId), row.stopGeneration, start, { row, live }),
    live: async id => {
      const entry = core.entry(id);
      if (core.isBusy(entry, "turn") && entry.launched.folder !== taskFolder(core, entry)) throw new BusyError();
      const live = await core.lifecycle.ensureLive(entry, true);
      if (usesQueue(core, entry) && !core.lifecycle.matchesConfig(entry, live, true)) {
        throw new RpcError(ErrorCode.Conflict, "Terret team configuration is unavailable for this session");
      }
      return live;
    },
    heldChanged: id => sessionTeam.membershipChanged(core, core.entry(id)),
    configured: (id, live) => {
      const entry = core.entry(id);
      return entry.live === live && !live.needsRestart && core.lifecycle.matchesConfig(entry, live, true);
    },
    beforeStart: async (id, dispatchId) => {
      const entry = core.entry(id), folder = taskFolder(core, entry);
      if (core.harnesses.get(entry.summary.harness)?.workspaceGrant !== "launch") entry.launched.folder = folder;
      const team = folder && core.fabric?.memberTeam(id);
      await Promise.all([core.checkpoints.beforeDispatch(id, folder ?? entry.summary.cwd, dispatchId),
        team && core.fabric?.folderTurns.before(team, id, folder!, dispatchId)]);
    },
    error: (sessionId, err, background, deliveryId) => {
      core.log.error("queued delivery failed", { sessionId, err: String(err) });
      const entry = core.entries.get(sessionId);
      if (entry && usesQueue(core, entry)) {
        core.fabric?.memberChanged(sessionId);
        return;
      }
      if (!background || !entry) return;
      if (entry.summary.delegatedBy && deliveryId) core.delegation.failInput(sessionId, deliveryId,
        err instanceof Error ? err.message : String(err), sessionStatus(entry) !== "error");
      // The original send was acknowledged while it waited. Report a later failure in the chat.
      const now = Date.now();
      core.apply(entry, { type: "item.completed", item: { kind: "error", id: randomUUID(), turnId: null,
        status: "failed", startedAt: now, completedAt: now, message: `Could not send queued message. ${err instanceof Error ? err.message : String(err)}` } });
    },
  }, dirname(core.chatsDir));
}

export function queuePresence(core: SessionCore, entry: Entry): Presence {
  if (entry.summary.nativeGone) return "offline";
  return entry.historyAction === "rewind" || entry.historyAction === "commit" || entry.summary.limitResumeAt !== null ? "blocked" : presence(core, entry);
}

export function attributePrompt(core: SessionCore, entry: Entry, previous: SessionView,
  event: Extract<HarnessEvent, { item: Item }>, prompt: Extract<Item, { kind: "user_message" }>): HarnessEvent {
  const id = entry.summary.id;
  const { clientMessageId, ...messageEvent } = event;
  const echo = { ...prompt, input: storeInputAttachments(dirname(core.chatsDir), prompt.input) };
  const exactReceipt = core.repos.queue.inputReceipt(id, clientMessageId ?? echo.id);
  // A fork keeps its labeled history even if its adapter replays an item after resume.
  const saved = previous.items.find(i => i.kind === "user_message" && i.id === echo.id);
  const item = { ...echo, dispatchId: (saved?.kind === "user_message" ? saved.dispatchId : undefined) ?? exactReceipt?.id ?? clientMessageId };
  if (!saved && !entry.launched.team) {
    // A prompt echo can have no client ID. Use the first prompt in the turn to find its receipt.
    const queued = exactReceipt ?? (item.turnId && !previous.items.some(i => i.kind === "user_message" && i.turnId === item.turnId)
      ? core.repos.queue.queueItemForMessage(id, item.turnId) : undefined);
    entry.suggestionPrompt = { id: item.id, at: queued ? queued.createdAt : Date.now() };
  }
  const receipt = exactReceipt ?? (!entry.launched.team && item.turnId ? core.repos.queue.queueItemForMessage(id, item.turnId) : undefined);
  if (!saved && receipt && (exactReceipt || !previous.items.some(i => i.kind === "user_message" && i.turnId === item.turnId)) &&
    receipt.input.some(p => p.type === "text" && (p.chat || p.finding))) {
    return { ...messageEvent, item: { ...item, dispatchId: receipt.id, input: receipt.input } };
  }
  return { ...messageEvent, item: saved?.kind === "user_message" && saved.origin
    ? { ...item, ...(saved.origin === "you" && { input: saved.input }), origin: saved.origin, ...(saved.sender !== undefined && { sender: saved.sender }),
      ...(saved.delegationResult && { delegationResult: true as const }) }
    : entry.launched.team || receipt && receipt.delegated ? core.turnQueue.stamp(id, item, receipt || undefined) : item };
}

type PresenceHost = Pick<SessionCore, "fabric" | "turnQueue">;

export function refreshPresence(core: PresenceHost, entry: Entry, queue: Presence, presence: Presence | undefined): boolean {
  if (queue !== entry.reported.queue) {
    entry.reported.queue = queue;
    core.turnQueue.onPresence(entry.summary.id, queue);
  }
  const background = !!presence && countRunningSubagents(entry.view) > 0;
  if (presence === entry.reported.team && background === entry.reported.background) return false;
  entry.reported.team = presence;
  entry.reported.background = background;
  if (presence) core.fabric?.presence(entry.summary.id, presence, background);
  return true;
}
