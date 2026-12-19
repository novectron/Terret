import { activeTeam, isTeamMember, confirmedTeamTurn, turnCwd } from "./session-membership.ts";
import { countRunningSubagents, recordStop } from "./session-entry.ts";
import { mergeQuestion } from "./session-questions.ts";
import { shortTitle, suggestFirstReplyTitle } from "./session-title.ts";
import { attributePrompt } from "./session-queue.ts";
import * as transcriptEvents from "./session-transcript.ts";
import type { HarnessEvent } from "@terret/harness-api";
import { applySessionEvent, withoutSecretAnswers, type SessionView } from "@terret/protocol";
import { persistItem } from "./fabric/attribution.ts";
import type { DelegationService } from "./delegation.ts";
import { delegationQueueChanged } from "./session-delegation.ts";
import { delegationSideEffects, recordDelegatedTurn } from "./session-delegation-events.ts";
import { noticeItem } from "./notice-item.ts";
import type { Entry, SessionCore } from "./session-core.ts";
import * as sessionTeam from "./session-team.ts";
import * as sessionRateLimit from "./session-rate-limit.ts";
import { persistChildEvent } from "./session-children.ts";

type StreamHost = Pick<SessionCore, "repos" | "checkpoints" | "log" | "view" | "updateSummary">;

export function discardClearedCheckpoints(core: StreamHost, entry: Entry, event: HarnessEvent) {
  if (event.type !== "history.reset" || event.reason === "rewind") return;
  return core.checkpoints.discard(entry.summary.id, entry.summary.cwd).catch(err =>
    core.log.warn("could not remove cleared checkpoints", { sessionId: entry.summary.id, err: String(err) }));
}

export function normalizeStreamEvent(core: StreamHost, entry: Entry, event: HarnessEvent): HarnessEvent | undefined {
  if (event.type === "goal.updated" && entry.view?.cliAttached) return;
  if (event.type === "title.updated") {
    entry.transcript.nativeTitleFor = entry.summary.nativeId;
    const title = shortTitle(event.title);
    if (!entry.summary.titleChosen && title !== entry.summary.title) core.updateSummary(entry, { title }, false);
    return;
  }
  if ("item" in event && event.item.kind === "question") {
    if (isTeamMember(core, entry.summary.id)) return;
    const saved = core.view(entry).items.find(item => item.id === event.item.id);
    return { ...event, item: mergeQuestion(saved?.kind === "question" ? saved : undefined, event.item) };
  }
  return event;
}

export function applyHarnessEvent(core: SessionCore, entry: Entry, event: HarnessEvent, alreadyPersisted = false): void {
  const id = entry.summary.id;
  if (event.type === "rateLimits.updated" && (event.reading || event.preserveWindows)) {
    if (!alreadyPersisted && event.reading) core.repos.usage.saveLimits(entry.summary.harness, event.reading);
    if (event.preserveWindows) return;
    event = { type: "rateLimits.updated", windows: event.windows };
  }
  if (event.type === "session.teamUnavailable") {
    if (isTeamMember(core, id)) {
      sessionTeam.hold(core, id);
      core.apply(entry, { type: "item.completed", item: noticeItem(event.reason, "warning", { turnId: core.view(entry).activeTurnId }) });
    }
    return;
  }
  if (entry.launched.team && event.type === "turn.completed" && event.echoed?.length) {
    for (const messageId of event.echoed) {
      const prompt = core.view(entry).items.find(i => i.id === messageId);
      if (prompt?.kind === "user_message" && prompt.origin && prompt.turnId !== event.turnId && core.repos.queue.inputReceipt(id, messageId)) {
        core.apply(entry, { type: "item.updated", item: { ...prompt, turnId: event.turnId } });
      }
    }
  }
  const previous = core.view(entry);
  if ("item" in event && event.item.kind === "notice" && event.item.guardianRetry?.state === "available") {
    const { actionId } = event.item.guardianRetry;
    if (previous.items.some(item => item.kind === "notice" && item.guardianRetry?.actionId === actionId && item.guardianRetry.state === "used")) return;
  }
  if ("item" in event && event.item.kind === "question") event = { ...event, item: withoutSecretAnswers(event.item) };
  const wasBusy = event.type === "child.updated" && core.isBusy(entry);
  if (event.type === "child.item" || event.type === "child.updated") {
    const saved = persistChildEvent(core, entry, previous, event);
    if (!saved) return;
    event = saved;
  }
  if ("item" in event && event.item.kind === "user_message") event = attributePrompt(core, entry, previous, event, event.item);
  if (event.type === "turn.completed" && event.outcome === "completed" && entry.launched.team && confirmedTeamTurn(core, id, event)) {
    // Echoes can arrive after assistant text, and a displayed steer can still be in the CLI's queue.
    const { turnId } = event;
    const teamReplyIds = previous.items.filter(i => i.turnId === turnId && i.kind === "assistant_message").map(i => i.id);
    if (teamReplyIds.length) event = { ...event, teamReplyIds };
  }
  const view = applySessionEvent(previous, event);
  const itemOrder = event.type === "turn.completed" && event.itemOrder && view.items !== previous.items &&
    previous.items.some((item, index) => item.id !== view.items[index]?.id) ? event.itemOrder : undefined;
  entry.view = view;
  entry.seq++;
  transcriptEvents.observeDocumentItem(entry, previous.items, view.items, event);

  const turnNotice = alreadyPersisted ? undefined : persistEvent(core, entry, event, previous, view, itemOrder);
  if (turnNotice === false) return;
  if (event.type === "turn.completed" || event.type === "rateLimits.updated") sessionRateLimit.observeLimit(core, entry, event);
  core.delegation.publish(turnNotice ?? delegationSideEffects(core, entry, event, previous));
  if (event.type === "session.status" && (event.status === "error" || event.status === "closed")) entry.transcript.compactions?.clear();
  if (event.type === "turn.started" || event.type === "turn.completed" || event.type === "turn.kind" || event.type === "session.status") {
    core.turnQueue.onEvent(id, event);
    if (entry.summary.delegatedBy) delegationQueueChanged(core, id);
  }
  if (activeTeam(core, entry)) core.fabric?.observe(id, event);
  if (entry.subscribers.size) transcriptEvents.sendEvent(core, entry, previous, view, event);
  // A reorder can cross a page boundary, so refresh the transcript and its index together.
  if (itemOrder) {
    entry.transcript.turns = undefined;
    transcriptEvents.sendSnapshot(core, entry);
  }

  const childActivityChanged = event.type === "child.updated" && wasBusy !== core.isBusy(entry);
  const finished = event.type === "turn.completed" &&
    (event.activeRoot ?? previous.activeTurnId === event.turnId) && !entry.transcript.finishedTurns?.has(event.turnId);
  if (event.type === "turn.completed" && finished && !event.stoppedByUser && (event.outcome === "failed" || event.failure === "exit")) {
    recordStop(entry, event.turnId, stopCause(event));
  } else if (event.type === "session.status" && entry.live && previous.activeTurnId &&
    (event.status === "error" || event.status === "closed")) {
    recordStop(entry, previous.activeTurnId, event.status === "closed" ? "CLI exited" : "Turn failed");
  }
  summaryEffects(core, entry, event, previous, view, childActivityChanged);
  notifyFinishedWork(core, entry, event, previous, childActivityChanged, wasBusy, finished);
}

function stopCause(event: Extract<HarnessEvent, { type: "turn.completed" }>) {
  if (event.failure === "auth" || /\b(?:not (?:signed|logged) in|authentication (?:required|failed)|sign-in required)\b/i.test(event.error ?? ""))
    return "Sign-in required";
  if (event.failure === "exit") return "CLI exited";
  if (event.rateLimitResetAt !== undefined || /\b(?:usage|rate) limit (?:reached|exceeded)\b/i.test(event.error ?? ""))
    return "Usage limit reached";
  return "Turn failed";
}

function persistEvent(core: SessionCore, entry: Entry, event: HarnessEvent, previous: SessionView, view: SessionView, itemOrder: string[] | undefined) {
  const id = entry.summary.id;
  let delegationNotice: ReturnType<DelegationService["recordNotice"]>;
  // Persist settled state; deltas stay in memory.
  switch (event.type) {
    case "item.started":
    case "item.updated":
    case "item.completed":
      persistItem(core.repos, activeTeam(core, entry) && event.item.kind === "tool" && event.item.tool === "edit" ? turnCwd(core, entry, event.item.turnId) : entry.summary.cwd,
        id, event.item, !!activeTeam(core, entry) && event.type === "item.completed", entry.summary.cwd);
      if (event.item.kind === "compaction") {
        resetContextReading(entry);
      }
      if (core.harnesses.get(entry.summary.harness)?.autoCompactionFollowsTurn && event.item.kind === "compaction") {
        if (event.type === "item.started") (entry.transcript.compactions ??= new Set()).add(event.item.id);
        if (event.type === "item.completed") entry.transcript.compactions?.delete(event.item.id);
      }
      break;
    case "turn.started": {
      entry.transcript.rewoundTurns?.delete(event.turnId);
      core.nativeHistory.invalidate(entry);
      const folder = entry.launched.folder, team = folder && core.fabric?.memberTeam(id);
      if (folder && team) core.fabric?.folderTurns.start(team, id, event.turnId, folder, event.dispatchId ?? undefined);
      core.checkpoints.assign(id, folder ?? entry.summary.cwd, event);
      break;
    }
    case "turn.kind":
      core.checkpoints.bind(id, turnCwd(core, entry, event.turnId), event);
      break;
    case "turn.completed": {
      if (event.outcome === "completed") suggestFirstReplyTitle(core, entry, previous, view, event.turnId);
      core.nativeHistory.invalidate(entry);
      const err = view.items.find((i) => i.id === `turn-error-${event.turnId}`);
      core.repos.transaction(() => {
        if (itemOrder) core.repos.items.reorderTurnItems(id, event.turnId, itemOrder);
        if (err) core.repos.items.upsertItem(id, err.id, err.turnId, err);
        if (event.teamReplyIds) for (const item of view.items) {
          if (item.turnId === event.turnId && item.kind === "assistant_message" && item.teamReply) core.repos.items.upsertItem(id, item.id, item.turnId, item);
        }
        core.repos.items.saveTurnCompletion(id, event.turnId, view.turnCompletions![event.turnId]!);
        if (event.outcome === "completed") core.repos.usage.recordCompletion(id, event.turnId);
        delegationNotice = recordDelegatedTurn(core, entry, event, previous, view);
      });
      const cwd = turnCwd(core, entry, event.turnId);
      core.checkpoints.bind(id, cwd, event);
      const planning = activeTeam(core, entry) && core.teamsEnabled() ? core.fabric?.planning.checkpoint(id) : undefined;
      core.fabric?.folderTurns.finish(id, event.turnId);
      void core.checkpoints.finish(id, cwd, event.turnId, planning).then(checkpoint => {
        if (!checkpoint || core.entries.get(id) !== entry) return;
        core.apply(entry, { type: "turn.changes", turnId: event.turnId, files: checkpoint.files });
        if (checkpoint.planningPeriod) core.fabric?.planning.updated(id, checkpoint.planningPeriod, event.turnId);
      });
      break;
    }
    case "session.ready":
      const cwd = entry.summary.delegatedBy ? entry.summary.cwd : event.cwd;
      if (event.nativeId !== entry.summary.nativeId || !isTeamMember(core, entry.summary.id) && cwd !== entry.summary.cwd) {
        core.nativeHistory.invalidate(entry);
        core.repos.sessions.rebindNativeSession(id, event.nativeId, cwd);
        core.updateSummary(entry, { nativeId: event.nativeId, cwd }, false, false);
      }
      break;
    case "usage.updated":
      core.repos.transaction(() => {
        core.repos.sessions.updateSession(id, { usage: event.usage });
        if (event.turn) core.repos.usage.record(id, event.turn);
      });
      break;
    case "history.reset":
      resetContextReading(entry);
      if (view.usage) core.repos.sessions.updateSession(id, { usage: view.usage });
      if (event.reason !== "rewind") {
        core.fabric?.discard(id, "all");
        // e.g. /clear: the conversation starts over.
        core.repos.items.clearItems(id);
        core.repos.queue.discardContinuations(id);
        transcriptEvents.invalidateDocumentUsage(entry);
        entry.view = { ...view, children: [], items: [], turnChanges: {}, turnCompletions: undefined };
        transcriptEvents.sendSnapshot(core, entry, previous);
        return false;
      }
      break;
  }

  return delegationNotice;
}

function resetContextReading(entry: Entry) {
  delete entry.transcript.context;
  entry.transcript.contextGeneration = (entry.transcript.contextGeneration ?? 0) + 1;
}

function summaryEffects(core: SessionCore, entry: Entry, event: HarnessEvent, previous: SessionView, view: SessionView, childActivityChanged: boolean) {
  const settingsChanged = (event.type === "settings.updated" || event.type === "session.ready") &&
    previous.settings !== view.settings;
  const touched = event.type === "turn.started" || event.type === "turn.completed";
  const countChanged = event.type === "child.updated" && countRunningSubagents(previous) !== countRunningSubagents(view);
  const requestsChanged = entry.summary.delegatedBy && previous.requests !== view.requests;
  if (settingsChanged || requestsChanged || touched) {
    core.updateSummary(entry, { ...(settingsChanged && { settings: view.settings }),
      ...(requestsChanged && { delegationRequests: view.requests.length ? view.requests : undefined }) }, touched);
  } else if (previous.status !== view.status || previous.requests.length !== view.requests.length) {
    core.refreshPresence(entry);
    core.publishSummary(entry);
  } else if (childActivityChanged || countChanged) {
    // A child's progress changes no presence or queue state. Running subagents only keep the team from counting as idle.
    if (countChanged) core.refreshPresence(entry);
    core.publishSummary(entry);
  } else if (event.type === "rateLimits.updated" || ("item" in event && event.item.kind === "compaction")) {
    core.updateSummary(entry, {}, false);
  }
}

function notifyFinishedWork(core: SessionCore, entry: Entry, event: HarnessEvent, previous: SessionView, childActivityChanged: boolean, wasBusy: boolean, finished: boolean) {
  const id = entry.summary.id;
  if (event.type === "child.updated" && event.child.subagent &&
    (event.child.status === "completed" || event.child.status === "failed") &&
    !event.snapshot) {
    const prior = previous.children.find(c => c.id === event.child.id);
    const key = JSON.stringify([event.child.id, event.child.runId ?? event.child.startedAt]);
    const { title, status } = event.child;
    const restarted = prior?.runId && event.child.runId && prior.runId !== event.child.runId;
    if (!entry.transcript.finishedChildren?.has(key) && (!prior || prior.status === "in_progress" || restarted)) {
      core.notifyAll("session.subagentFinished", { sessionId: id, title, status });
    }
    (entry.transcript.finishedChildren ??= new Set()).add(key);
  }
  if (event.type === "turn.completed" && finished) {
    (entry.transcript.finishedTurns ??= new Set()).add(event.turnId);
    if (!event.stoppedByUser) {
      const stoppedReason = event.outcome === "completed" ? undefined : event.error?.trim() ||
        (event.rateLimitResetAt !== undefined ? "Usage limit reached" : event.outcome === "interrupted" ? "Interrupted" : "Turn failed");
      core.notifyAll("session.turnFinished", { sessionId: id, ...(stoppedReason && { stoppedReason }) });
    }
  }
  if (event.type === "session.status" || childActivityChanged) core.onActivity();
  const childrenEnded = childActivityChanged && wasBusy;
  if (childrenEnded) core.turnQueue.reconsider(id);
  if (childrenEnded || event.type === "turn.completed" || (event.type === "session.status" && !core.isBusy(entry, "turn"))) {
    for (const wake of entry.dispatch.idleWaiters ?? []) wake();
  }
}
