import * as sessionOpsScheduling from "./session-schedules.ts";
import * as sessionOpsProjects from "./projects.ts";
import * as sessionOpsRegistry from "./harness-registry.ts";
import * as sessionOpsCreation from "./session-create.ts";
import { CHATS_PROJECT_ID, ErrorCode, RpcError, type Schedule, type ScheduledRun, type ScheduleSpec } from "@terret/protocol";
import type { Repos } from "@terret/store";
import type { Logger } from "./log.ts";
import type { Router } from "./router.ts";
import type { SessionCore } from "./session-core.ts";

const minute = 60_000;
const tickMs = 1000;
const shutdownMs = 1000;
const missedHistoryLimit = 100;
const shuttingDown = "Terret is shutting down.";
const detailOf = (err: unknown) => err instanceof Error ? err.message : String(err);

function nextFrom(spec: ScheduleSpec, time: number) {
  if (spec.at >= time) return spec.at;
  const interval = (spec.intervalMinutes ?? 0) * minute;
  return interval ? spec.at + Math.ceil((time - spec.at) / interval) * interval : null;
}

/** Claims the due time before opening a chat or sending. A run can only dispatch from its original claim. */
export class Schedules {
  private readonly schedules: Repos["schedules"];
  private readonly launching = new Set<Promise<void>>();
  private timer?: NodeJS.Timeout;
  private stopping = false;
  private readonly dispatchDeadline = new AbortController();
  private readonly repos: Repos;
  private readonly sessions: SessionCore;
  private readonly log: Logger;
  private readonly now: () => number;

  constructor(repos: Repos, sessions: SessionCore, log: Logger, now = Date.now) {
    this.schedules = repos.schedules;
    this.repos = repos;
    this.sessions = sessions;
    this.log = log;
    this.now = now;
  }

  register(router: Router) {
    router.handle("schedules.list", () => ({ schedules: this.schedules.list(), native: sessionOpsScheduling.nativeSchedules(this.sessions) }))
      .handle("schedules.save", ({ id, spec, create }) => this.save(spec, id, create))
      .handle("schedules.pause", ({ id, paused }) => this.pause(id, paused))
      .handle("schedules.history", ({ id, before }) => this.schedules.history(id, before).map(({ queueId: _queueId, ...run }) => run))
      .handle("schedules.delete", ({ id }) => {
        if (this.schedules.running().some(run => run.scheduleId === id))
          throw new RpcError(ErrorCode.Conflict, "Wait for the current run to finish before deleting this schedule.");
        this.schedules.delete(id);
        return { ok: true };
      });
  }

  async save(spec: ScheduleSpec, id: string, create = false) {
    const existing = create ? this.schedules.get(id) : undefined;
    if (existing) return existing;
    const { target } = spec;
    if ("sessionId" in target) sessionOpsScheduling.scheduleTarget(this.sessions, target.sessionId);
    else {
      const project = sessionOpsProjects.projectForSession(this.sessions, target.projectId);
      sessionOpsRegistry.harness(this.sessions, target.harness);
      await sessionOpsProjects.requireAddedFolder(this.sessions, project.path);
    }
    // Trust checks can yield to another Save or to the scheduler.
    const prior = create ? this.schedules.get(id) : this.get(id);
    if (create && prior) return prior;
    const sameCadence = prior && prior.at === spec.at && prior.intervalMinutes === spec.intervalMinutes;
    const next = sameCadence ? prior.nextDue : nextFrom(spec, this.now());
    if (!sameCadence && next === null) throw new Error("Choose a future time for a one-shot schedule.");
    return this.schedules.save(id, spec, next, prior?.paused ?? false, create);
  }

  pause(id: string, paused: boolean) {
    const schedule = this.get(id);
    if (paused === schedule.paused) return schedule;
    const through = this.now();
    if (!paused && schedule.nextDue !== null && schedule.nextDue <= through) {
      this.catchUp(schedule, through, "The schedule was paused.", true);
      return this.get(id);
    }
    return this.schedules.save(id, schedule, schedule.nextDue, paused);
  }

  private get(id: string) {
    const found = this.schedules.get(id);
    if (!found) throw new RpcError(ErrorCode.NotFound, "Unknown schedule.");
    return found;
  }

  /** Complete known receipts and retire uncertain dispatches before the ordinary queue recovers. */
  recover() {
    for (const run of this.schedules.running()) this.repos.transaction(() => {
      const queued = run.queueId && this.repos.queue.getQueueItem(run.queueId);
      if (queued && queued.scheduled && queued.turnId && this.repos.queue.retireScheduledContinuations(queued)) {
        this.schedules.settle(run, "interrupted", "Terret stopped before the scheduled follow-up finished.", queued.turnId);
        return;
      }
      if (this.settle(run)) return;
      if (queued && (queued.state === "queued" || queued.state === "dispatched" || queued.state === "bound"))
        this.repos.queue.updateQueueItem(queued.id, { state: "failed" });
      this.schedules.settle(run, "interrupted", "Terret stopped before this run was confirmed complete.", queued ? queued.turnId : null);
    });
    this.tick(true);
  }

  start() {
    this.timer = setInterval(() => {
      try { this.tick(); }
      catch (err) { this.log.warn("scheduled work tick failed", { err: detailOf(err) }); }
    }, tickMs).unref();
  }

  async stop() {
    this.stopping = true;
    clearInterval(this.timer);
    if (!this.launching.size) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.allSettled(this.launching),
        new Promise<void>(resolve => {
          timer = setTimeout(() => {
            this.dispatchDeadline.abort();
            for (const run of this.schedules.running()) {
              if (!run.queueId) this.schedules.settle(run, "skipped", shuttingDown);
            }
            resolve();
          }, shutdownMs);
        }),
      ]);
    } finally { clearTimeout(timer); }
  }

  /** Jump to the recent tail arithmetically so the database work stays bounded after a long gap. */
  private catchUp(schedule: Schedule, through: number, detail: string, resume = false) {
    const { id, nextDue: due, intervalMinutes, target } = schedule;
    if (due === null || due > through) return due;
    const interval = (intervalMinutes ?? 0) * minute;
    const count = interval ? Math.floor((through - due) / interval) + 1 : 1;
    const omitted = Math.max(0, count - missedHistoryLimit);
    const sessionId = "sessionId" in target ? target.sessionId : null;
    const missed = (at: number, reason: string): ScheduledRun => ({
      scheduleId: id, due: at, sessionId, turnId: null, state: "missed", detail: reason,
    });
    const runs = Array.from({ length: count - omitted }, (_, index) => missed(due + (omitted + index) * interval, detail));
    if (omitted) runs.unshift(missed(due + (omitted - 1) * interval, `${detail} ${omitted} earlier occurrences were skipped.`));
    return this.schedules.recordMissed(id, runs, interval ? due + count * interval : null, resume);
  }

  tick(recovering = false) {
    if (this.stopping) return;
    const running = this.schedules.running().filter(run => !this.settle(run));
    const now = this.now();
    for (const schedule of this.schedules.list()) {
      if (schedule.paused) continue;
      const due = this.catchUp(schedule, recovering ? now : now - tickMs - 1, "Terret did not run at the scheduled time.");
      if (due === null || due > now) continue;
      const sessionId = "sessionId" in schedule.target ? schedule.target.sessionId : null;
      const interval = (schedule.intervalMinutes ?? 0) * minute;
      const next = interval ? due + interval : null;
      const busy = running.some(run => run.scheduleId === schedule.id || sessionId && run.sessionId === sessionId);
      const run: ScheduledRun = { scheduleId: schedule.id, due, sessionId, turnId: null,
        state: busy ? "skipped" : "running", detail: busy ? "A previous run is still in progress." : null };
      if (this.schedules.record(run, next) && run.state === "running") {
        running.push({ ...run, queueId: null });
        const launch = this.dispatch(run, schedule, next).finally(() => this.launching.delete(launch));
        this.launching.add(launch);
      }
    }
  }

  private async dispatch(run: ScheduledRun, spec: ScheduleSpec, nextDue: number | null) {
    const signal = this.dispatchDeadline.signal;
    let queueId: string | null = null;
    let skipped: string | undefined;
    const check = () => {
      if (this.stopping) return shuttingDown;
      if (!this.schedules.ownsClaim(run, queueId)) return "The scheduled occurrence is no longer claimed.";
      // An edit made while this run waited can only bring its deadline closer; a later tick never extends it.
      const stored = this.schedules.get(run.scheduleId)?.nextDue ?? null;
      const deadline = stored === null ? nextDue : nextDue === null ? stored : Math.min(stored, nextDue);
      if (deadline !== null && this.now() >= deadline) return "The scheduled occurrence expired before dispatch.";
    };
    try {
      const { target } = spec;
      let sessionId = run.sessionId;
      if (sessionId && sessionOpsScheduling.scheduleBusy(this.sessions, sessionId)) {
        this.schedules.settle(run, "skipped", "The chat is busy.");
        return;
      }
      const harness = "sessionId" in target ? sessionOpsScheduling.scheduleTarget(this.sessions, target.sessionId).harness : target.harness;
      const available = await sessionOpsRegistry.cliAvailable(this.sessions, harness);
      signal.throwIfAborted();
      skipped = check();
      if (skipped) {
        this.schedules.settle(run, "skipped", skipped);
        return;
      }
      if (!available) {
        this.schedules.settle(run, "skipped", "The CLI is unavailable.");
        return;
      }
      if (!("sessionId" in target)) {
        if (target.projectId === CHATS_PROJECT_ID) throw new Error("Choose an added folder.");
        const project = sessionOpsProjects.projectForSession(this.sessions, target.projectId);
        await sessionOpsProjects.requireAddedFolder(this.sessions, project.path);
        signal.throwIfAborted();
        const created = await sessionOpsCreation.create(this.sessions, target.projectId, target.harness, {}, { workspace: "local", recordSetup: id => {
            signal.throwIfAborted();
            if ((skipped = check())) throw new Error(skipped);
            this.schedules.bind(run, id);
          } });
        sessionId = created.id;
      }
      if (!sessionId) return;
      const chat = sessionId;
      skipped = check() ?? await sessionOpsScheduling.sendScheduled(this.sessions, chat, spec.prompt, signal, check, id => {
        this.schedules.bind(run, chat, id);
        queueId = id;
      });
      if (skipped && !signal.aborted) this.schedules.settle(run, "skipped", skipped);
    } catch (err) {
      if (!queueId && this.stopping) skipped ??= shuttingDown;
      if (!signal.aborted) this.schedules.settle(run, skipped ? "skipped" : "failed", skipped ?? detailOf(err));
    }
  }

  private settle(run: ScheduledRun & { queueId: string | null }) {
    if (!run.queueId || !run.sessionId) return false;
    const queued = this.repos.queue.getQueueItem(run.queueId);
    if (!queued || queued.state === "failed") {
      this.schedules.settle(run, "failed", "The scheduled prompt was removed or failed.", queued?.turnId);
      return true;
    }
    const turnId = queued.turnId;
    const completion = turnId && this.repos.items.getTurnCompletion(run.sessionId, turnId);
    if (completion) {
      // Continue holding the schedule while native follow-ups or background work keep this chat busy.
      if (sessionOpsScheduling.scheduleBusy(this.sessions, run.sessionId)) return false;
      this.schedules.settle(run, completion.outcome, null, turnId);
      return true;
    }
    if (queued.state === "done" && !turnId) {
      this.schedules.settle(run, "completed", null);
      return true;
    }
    if (turnId && sessionOpsScheduling.scheduleOffline(this.sessions, run.sessionId)) {
      this.schedules.settle(run, "interrupted", "The chat closed before the turn completed.", turnId);
      return true;
    }
    return false;
  }
}
