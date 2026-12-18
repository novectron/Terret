import { teamMember, integrationsFor, activeTeam, usesQueue, taskFolder, isTeamMember, presence } from "./session-membership.ts";
import { createTurnQueue, refreshPresence, queuePresence } from "./session-queue.ts";
import { applyHarnessEvent } from "./session-events.ts";
import { countRunningSubagents, type Entry, type StoredSummary, type SummaryPatch, sessionStatus, requestCount, storedLaunchSettings } from "./session-entry.ts";
export type { Entry } from "./session-entry.ts";
import * as transcript from "./session-transcript.ts";
import { SessionLifecycle } from "./session-lifecycle.ts";
import { isDeepStrictEqual } from "node:util";
import { dirname, resolve } from "node:path";
import type { Harness, HarnessEvent } from "@terret/harness-api";
import {
  ErrorCode,
  RpcError,
  type HarnessDefaults,
  defaultSettings,
  type NotificationName,
  type NotificationOf,
  type Settings,
  type SessionSummary,
  type SessionView,
} from "@terret/protocol";
import type { Repos, SessionRow } from "@terret/store";
import { Checkpointer } from "./checkpoints.ts";
import { HandoffRecovery } from "./handoff-recovery.ts";
import { CheckpointRetention } from "./checkpoint-retention.ts";
import { HistoryReconciler } from "./history-reconcile.ts";
import { HistoryBrowser } from "./history-browser.ts";
import { HistoryLocation } from "./history-location.ts";
import { GoalJobs } from "./session-goals.ts";
import { Revisions } from "./fabric/revisions.ts";
import type { TerretToolServers } from "./session-mcp.ts";
import type { TurnQueue } from "./turn-queue.ts";
import { DelegationService } from "./delegation.ts";
import type { TeamService } from "./fabric/teams.ts";
import type { Logger } from "./log.ts";
import * as sessionRateLimit from "./session-rate-limit.ts";
import * as delegationHost from "./session-delegation.ts";
import * as input from "./session-input.ts";
import * as projects from "./projects.ts";
import { HarnessProbeState, HarnessRegistry } from "./harness-registry.ts";
import * as launch from "./launch-config.ts";

type Notify = <N extends NotificationName>(method: N, params: NotificationOf<N>) => void;
type NotifyClient = <N extends NotificationName>(clientId: string, method: N, params: NotificationOf<N>) => void;

/** Composes session services and owns registered entries and their published summaries. */
export class SessionCore {
  fabric?: TeamService;
  readonly turnQueue: TurnQueue;
  readonly revisions: Revisions;
  readonly lifecycle: SessionLifecycle;
  readonly browser: HistoryBrowser;
  readonly locations: HistoryLocation;
  readonly handoffRecovery: HandoffRecovery;
  readonly delegation: DelegationService;
  readonly nativeHistory: HistoryReconciler;
  get history() { return this.nativeHistory.sync; }
  readonly registry: HarnessRegistry;
  readonly harnesses: Map<string, Harness>;
  readonly probes = new HarnessProbeState();
  readonly pendingCreates = new Set<string>();
  readonly entries = new Map<string, Entry>();
  readonly goals = new GoalJobs();
  readonly unreadableRestarts = new Set<string>();
  continueAfterRestart = false;
  readonly removingProjects = new Set<string>();
  readonly deliveryJobs = new Set<Promise<unknown>>();
  readonly subtreeStops = new Map<string, Promise<void>>();
  readonly retention = new CheckpointRetention(this);
  readonly repos: Repos;
  readonly log: Logger;
  readonly notifyAll: Notify;
  readonly notifyClient: NotifyClient;
  readonly onActivity: () => void;
  private readonly requireTerminalReplay?: () => void;
  private readonly onDeleted?: (sessionId: string) => void;
  readonly checkpoints: Checkpointer;
  readonly worktreesDir: string;
  readonly teamsDir: string;
  readonly chatsDir: string;
  readonly releaseFolder: (path: string) => Promise<void>;
  readonly extraCliArgs: (harness: string) => string[];
  readonly harnessDefaults: () => HarnessDefaults | undefined;
  readonly integrationSettings: () => Settings["integrations"];

  integrationsEnabled() { return this.integrationSettings().enabled; }
  teamsEnabled() {
    const { enabled, agentTeams } = this.integrationSettings();
    return enabled && agentTeams;
  }
  readonly checkpointRetentionDays: () => number;
  readonly autoTitle: () => boolean;
  readonly toolServers: TerretToolServers;

  constructor(opts: {
    repos: Repos;
    harnesses: Harness[] | HarnessRegistry;
    log: Logger;
    notifyAll: Notify;
    notifyClient: NotifyClient;
    onActivity: () => void;
    onDeleted?: (sessionId: string) => void;
    requireTerminalReplay?: () => void;
    /** Where session worktrees are created. */
    worktreesDir: string;
    teamsDir: string;
    chatsDir: string;
    /** Frees a folder before it is deleted (closes terminals working in it). */
    releaseFolder?: (path: string) => Promise<void>;
    extraCliArgs?: (harness: string) => string[];
    harnessDefaults?: () => HarnessDefaults | undefined;
    integrationSettings?: () => Settings["integrations"];
    checkpointRetentionDays: () => number;
    autoTitle?: () => boolean;
    toolServers: TerretToolServers;
  }) {
    this.requireTerminalReplay = opts.requireTerminalReplay;
    this.releaseFolder = opts.releaseFolder ?? (async () => {});
    this.chatsDir = resolve(opts.chatsDir);
    this.checkpoints = new Checkpointer(opts.repos, opts.log, this.chatsDir);
    this.revisions = new Revisions(opts.repos, this.checkpoints);
    this.worktreesDir = opts.worktreesDir;
    this.teamsDir = opts.teamsDir;
    this.repos = opts.repos;
    const dataDir = dirname(opts.chatsDir);
    this.handoffRecovery = new HandoffRecovery(opts.repos, opts.log);
    this.registry = opts.harnesses instanceof HarnessRegistry ? opts.harnesses : new HarnessRegistry(opts.harnesses);
    this.harnesses = this.registry.byId;
    this.browser = new HistoryBrowser(this, opts.repos, this.registry.history, dataDir, this.chatsDir);
    this.locations = new HistoryLocation(this, opts.repos, dataDir, this.chatsDir, opts.log);
    this.log = opts.log;
    this.notifyAll = opts.notifyAll;
    this.notifyClient = opts.notifyClient;
    this.onActivity = opts.onActivity;
    this.onDeleted = opts.onDeleted;
    this.extraCliArgs = opts.extraCliArgs ?? (() => []);
    this.harnessDefaults = opts.harnessDefaults ?? (() => undefined);
    this.integrationSettings = opts.integrationSettings ?? (() => defaultSettings().integrations);
    this.checkpointRetentionDays = opts.checkpointRetentionDays;
    this.autoTitle = opts.autoTitle ?? (() => true);
    this.toolServers = opts.toolServers;
    this.turnQueue = createTurnQueue(this);
    this.lifecycle = new SessionLifecycle({
      entries: this.entries, repos: this.repos, harnesses: this.harnesses, toolServers: this.toolServers,
      log: this.log, checkpoints: this.checkpoints, deliveryJobs: this.deliveryJobs, turnQueue: this.turnQueue,
      onActivity: this.onActivity, view: entry => this.view(entry), apply: (entry, event) => this.apply(entry, event),
      requireNativeHistory: id => this.requireNativeHistory(id), refreshPresence: entry => this.refreshPresence(entry),
      updateSummary: (entry, patch, touch) => this.updateSummary(entry, patch, touch),
      usesQueue: entry => usesQueue(this, entry), taskFolder: entry => taskFolder(this, entry),
      pendingStop: id => input.pendingStop(this, id), launchConfig: entry => launch.configFor(this, entry),
      resumeConfig: (entry, id, folders) => launch.configForResume(this, entry, id, folders),
    });
    this.delegation = createDelegation(this);
    for (const row of this.repos.sessions.listSessions(true)) this.register(row, null, false);
    this.nativeHistory = new HistoryReconciler({
      repos: this.repos, harnesses: this.registry.history, dataDir, chatsDir: this.chatsDir, log: this.log,
      recoverLocations: () => this.locations.recover(),
      changed: () => projects.projectsChanged(this, true),
      statusChanged: () => this.notifyAll("nativeSessions.syncStatusChanged", {}),
    }, this);
  }

  sessionForNative(harness: string, nativeId: string) {
    const id = this.repos.native.sessionId(harness, nativeId);
    const entry = id ? this.entries.get(id) : undefined;
    return entry && this.publicSummary(entry);
  }

  listSessions(includeArchived = false): SessionSummary[] {
    return [...this.entries.values()]
      .filter(entry => !this.removingProjects.has(entry.summary.projectId))
      .map(entry => this.publicSummary(entry))
      .filter((s) => includeArchived || !s.archived)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  isSolo(entry: Entry, available = false) {
    const { id, archived, nativeGone } = entry.summary;
    return !isTeamMember(this, id) &&
      (!available || !archived && !nativeGone && !entry.goingOffline && !entry.view?.cliAttached);
  }

  soloConversation(sessionId: string) {
    const entry = this.entry(sessionId);
    if (!this.isSolo(entry))
      throw new RpcError(ErrorCode.InvalidParams, "Choose a solo conversation.");
    return entry;
  }

  activeSessions() {
    return [...this.entries.values()].flatMap(entry => {
      if (entry.summary.archived || !entry.live || entry.live.needsRestart) return [];
      const view = this.view(entry);
      const children = view.children.filter(child => child.status === "in_progress" && !child.detached);
      const running = this.isBusy(entry, "turn");
      return [{ summary: this.publicSummary(entry), children, tasks: entry.live.tasks?.list?.() ?? [], turnId: view.activeTurnId,
        running }];
    });
  }

  requireNativeHistory(sessionId: string): void {
    const { summary, goingOffline } = this.entry(sessionId);
    if (goingOffline === "deleting" || this.removingProjects.has(summary.projectId)) throw new RpcError(ErrorCode.Conflict, "The conversation is being deleted");
    if (summary.nativeGone) throw new RpcError(ErrorCode.Conflict, `No longer in ${this.harnesses.get(summary.harness)?.displayName ?? summary.harness}`);
    if (summary.nativeId) this.requireTerminalReplay?.();
  }

  deliverySession(id: string) {
    const entry = this.entry(id);
    if (!this.isSolo(entry, true)) {
      throw new Error("This action needs an available solo conversation.");
    }
    return entry;
  }

  unregister(entry: Entry) {
    const sessionId = entry.summary.id;
    clearTimeout(entry.resetTimer);
    this.turnQueue.retire(sessionId);
    this.entries.delete(sessionId);
    this.onDeleted?.(sessionId);
    this.notifyAll("session.deleted", { sessionId });
  }

  entry(id: string): Entry {
    const e = this.entries.get(id);
    if (!e) throw new RpcError(ErrorCode.NotFound, "Unknown session");
    return e;
  }

  isBusy(entry: Entry, scope?: Parameters<SessionLifecycle["isBusy"]>[1]) { return this.lifecycle.isBusy(entry, scope); }

  view(entry: Entry) { return transcript.view(this, entry); }

  apply(entry: Entry, event: HarnessEvent, alreadyPersisted = false): void {
    applyHarnessEvent(this, entry, event, alreadyPersisted);
  }

  publicSummary(entry: Entry): SessionSummary {
    const member = teamMember(this, entry.summary.id);
    return { ...entry.summary, status: sessionStatus(entry), pendingRequests: requestCount(entry), settings: entry.view?.settings ?? entry.summary.settings,
      runningSubagents: countRunningSubagents(entry.view),
      ...(entry.live && { terretTools: !!entry.launched.tools }),
      ...(member && { teamMember: true }),
      busy: this.isBusy(entry) || undefined,
      ...(member && integrationsFor(this, entry) && { team: { held: member.held }, presence: presence(this, entry) }) };
  }

  publishSummary(entry: Entry): SessionSummary {
    const summary = this.publicSummary(entry);
    if (!this.removingProjects.has(summary.projectId)) this.notifyAll("session.updated", summary);
    return summary;
  }

  refreshPresence(entry: Entry): boolean {
    return refreshPresence(this, entry, queuePresence(this, entry), activeTeam(this, entry) ? presence(this, entry) : undefined);
  }

  updateSummary(entry: Entry, patch: SummaryPatch, touch: boolean, persist = true): void {
    const previousReset = entry.summary.limitResumeAt;
    const { status, settings, ...metadata } = patch;
    const savedSettings = settings && storedLaunchSettings(this.harnesses.get(entry.summary.harness), settings);
    const settingsChanged = savedSettings && !isDeepStrictEqual(savedSettings, entry.summary.settings);
    const updatedAt = touch ? Date.now() : patch.updatedAt ?? entry.summary.updatedAt;
    const persisted: Parameters<Repos["sessions"]["updateSession"]>[1] = {};
    if (settingsChanged) persisted.settings = savedSettings;
    if (patch.cwd !== undefined) persisted.cwd = patch.cwd;
    if (patch.title !== undefined) persisted.title = patch.title;
    if (patch.titleChosen !== undefined) persisted.titleChosen = patch.titleChosen;
    if (patch.archived !== undefined) persisted.archived = patch.archived;
    if (patch.autoResume !== undefined) persisted.autoResume = patch.autoResume;
    if ("nativeGone" in patch) persisted.nativeGone = !!patch.nativeGone;
    if (touch || patch.updatedAt !== undefined) persisted.updatedAt = updatedAt;
    if (persist && Object.keys(persisted).length) this.repos.sessions.updateSession(entry.summary.id, persisted);
    entry.summary = { ...entry.summary, ...metadata, updatedAt,
      ...(!entry.view && status && { status }), ...(savedSettings && { settings: savedSettings }),
    };
    if (entry.view && (status && status !== entry.view.status || settings && settings !== entry.view.settings)) {
      entry.view = { ...entry.view, status: status ?? entry.view.status, settings: settings ?? entry.view.settings };
    }
    const presenceChanged = this.refreshPresence(entry);
    if (previousReset !== entry.summary.limitResumeAt && activeTeam(this, entry)) this.fabric?.limitNoticeChanged(entry.summary.id, previousReset, entry.summary.limitResumeAt);
    if (!presenceChanged && (settingsChanged || patch.autoResume !== undefined || patch.limitResumeAt !== undefined) && activeTeam(this, entry)) {
      this.fabric?.memberChanged(entry.summary.id);
    }
    if (touch || Object.keys(patch).length || presenceChanged) this.publishSummary(entry);
  }

  register(row: SessionRow, view: SessionView | null, schedule = true): Entry {
    const delegation = this.repos.delegation.get(row.id);
    const summary: StoredSummary = {
      id: row.id,
      projectId: row.projectId,
      harness: row.harness,
      title: row.title,
      titleChosen: row.titleChosen,
      continuedFrom: this.repos.sessions.continuedFrom(row.id),
      ...(row.nativeGone && { nativeGone: true }),
      cwd: row.cwd,
      status: "idle",
      settings: storedLaunchSettings(this.harnesses.get(row.harness), row.settings),
      nativeId: row.nativeId,
      ...(delegation && { delegatedBy: delegation.parentId, delegationPending: this.repos.delegation.hasPending(row.id) || undefined }),
      autoResume: row.autoResume, rateLimitResetAt: row.rateLimitResetAt, limitResumeAt: row.limitResumeAt,
      ...(this.repos.teams.hasTeamHistory(row.id) && { deleteBlockedByTeam: true }),
      worktree: row.worktree,
      sharedWorktree: row.sharedWorktree,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      archived: row.archived,
    };
    const entry: Entry = { summary, view, launched: {}, reported: {}, transcript: {}, dispatch: {},
      seq: 0, live: null, starting: null, subscribers: new Map(), coreTextSource: row.coreTextSource };
    this.entries.set(row.id, entry);
    if (activeTeam(this, entry)) {
      entry.reported.team = presence(this, entry);
      entry.reported.background = countRunningSubagents(view) > 0;
    }
    if (schedule) sessionRateLimit.scheduleLimitReset(this, entry);
    return entry;
  }
}

function createDelegation(core: SessionCore) {
  return new DelegationService(core.repos, core.turnQueue, {
    summary: id => {
      const entry = core.entries.get(id);
      return entry && core.publicSummary(entry);
    },
    caller: id => delegationHost.delegationCaller(core, id),
    running: id => {
      const child = core.entries.get(id);
      return !!child && !child.summary.archived && core.isBusy(child, "delegation");
    },
    prepare: (task, check) => delegationHost.prepareDelegate(core, task, check),
    ready: id => {
      const entry = core.register(core.repos.sessions.getSession(id)!, null);
      core.updateSummary(entry, { delegationPending: true }, false);
    },
    queueChanged: id => delegationHost.delegationQueueChanged(core, id),
    stop: (id, record) => input.interrupt(core, id, undefined, record),
    pendingStop: id => input.pendingStop(core, id),
    checkSend: id => input.admit(core, id, "delegated"),
    show: (id, item) => core.apply(core.entry(id), { type: "item.completed", item }, true),
    error: err => core.log.warn("delegation cleanup failed", { err: String(err) }),
  }, core.integrationSettings);
}
