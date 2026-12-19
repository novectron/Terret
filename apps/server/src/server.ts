import { memoryTools } from "./memory-tools.ts";
import { registerReviews, reviewTools } from "./reviews.ts";
import { chatTools } from "./chat-context.ts";
import { activeTeam } from "./session-membership.ts";
import * as sessionReview from "./session-review.ts";
import * as requests from "./session-requests.ts";
import * as children from "./session-children.ts";
import { registerCheckpointRoutes } from "./session-checkpoints.ts";
import { registerScriptRoutes } from "./project-scripts.ts";
import { registerGitRoutes } from "./git-routes.ts";
import { registerHistoryRoutes } from "./history-browser.ts";
import { teamProposalFor } from "./session-team-suggestions.ts";
import * as sessionOpsSessionTeam from "./session-team.ts";
import * as sessionRateLimit from "./session-rate-limit.ts";
import * as sessionOpsDelegationHost from "./session-delegation.ts";
import * as sessionOpsCli from "./cli-terminal.ts";
import * as sessionOpsRegistry from "./harness-registry.ts";
import * as sessionOpsTranscript from "./session-transcript.ts";
import * as sessionOpsHandoff from "./worktree-handoff.ts";
import * as sessionOpsProjects from "./projects.ts";
import * as sessionOpsRestart from "./restart-recovery.ts";
import * as sessionOpsGoals from "./session-goals.ts";
import { interrupt, stopDelegatedChildren } from "./session-input.ts";
import * as sessionOpsWorkspace from "./session-workspace.ts";
import * as sessionPlan from "./session-plan.ts";
import { registerHarnessRoutes, registerSessionInput, registerSessionRemoval } from "./session-routes.ts";
import { registerHistoryActions } from "./session-history-actions.ts";
import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import {
  APP_VERSION,
  ErrorCode,
  RpcError,
  PROTOCOL_VERSION,
  splitCliArgs,
  type Settings,
  type NotificationName,
  type NotificationOf,
  type ServerInfo,
} from "@terret/protocol";
import type { Harness } from "@terret/harness-api";
import { reclaimUnusedAttachments, Repos, Store } from "@terret/store";
import { WebSocketServer } from "ws";
import { Connection } from "./connection.ts";
import { lockDataFolder, restoreGeneration } from "@terret/store/backups";
import { openDataFolder } from "./upgrade.ts";
import { removeDiscovery, writeDiscovery } from "./discovery.ts";
import { Lifecycle } from "./lifecycle.ts";
import { silentLogger, type Logger } from "./log.ts";
import { Router, type CallContext } from "./router.ts";
import { registerNativeSettings } from "./native-settings.ts";
import { registerExtensions } from "./extensions.ts";
import { registerSessionConfig } from "./session-config.ts";
import { registerConfiguration } from "./configuration.ts";
import { disposeSessions } from "./session-lifecycle.ts";
import { SessionCore } from "./session-core.ts";
import { DAY } from "./checkpoint-retention.ts";
import { TerretMcpServer, type TerretToolServers } from "./session-mcp.ts";
import { BrowserRelay } from "./browser-relay.ts";
import { browserTools } from "./browser-tools.ts";
import { teamToolContribution } from "./fabric/tool-servers.ts";
import { TeamService } from "./fabric/teams.ts";
import { registerTeamMethods } from "./fabric/team-routes.ts";
import { SettingsService } from "./settings.ts";
import { UpdateCenter } from "./updates/center.ts";
import { ConfigWatcher } from "./config-watch.ts";
import { registerFileRoutes } from "./file-routes.ts";
import { ComposerEditor } from "./composer-editor.ts";
import { FileIndex } from "./files.ts";
import { ComposerShell } from "./composer-shell.ts";
import { TerminalManager, registerTerminalRoutes } from "./terminals.ts";
import { LocalTerminalProcesses } from "./terminal-processes.ts";
import { repairWorktrees } from "./worktree-repair.ts";
import { Schedules } from "./schedules.ts";
import { ActiveWork } from "./active-work.ts";

export const SERVER_VERSION = APP_VERSION;

export type TerretServerOptions = {
  dataDir: string;
  /** 0 picks a free port. */
  port?: number;
  /** Loopback only until remote access gets its own auth design. */
  host?: string;
  token?: string;
  logger?: Logger;
  /** Grace period before the last-client policy acts. */
  lastClientGraceMs?: number;
  /** In-memory store, no discovery file; for tests. */
  ephemeral?: boolean;
  onStopped?: (reason: string) => void;
  /** The agent harnesses this server drives (Claude Code, Codex, ...). */
  harnesses?: (Harness | (() => Harness))[];
  createAcp?: sessionOpsRegistry.AcpFactory;
  toolServers?: TerretToolServers;
  /** Watch the CLIs' config folders for changes (off in tests). */
  watchConfig?: boolean;
  /** The desktop daemon schedules release lookups. Embedded test servers stay offline. */
  scheduleUpdates?: boolean;
  /** Defaults to the worker entry point beside the server bundle. */
  terminalWorkerScript?: string;
};

export { AlreadyRunningError } from "@terret/store/backups";

class ServerRouter extends Router {
  closing = false;

  override async dispatch(method: string, params: unknown, ctx: CallContext) {
    if (this.closing) throw new RpcError(ErrorCode.Conflict, "The server is stopping.");
    return super.dispatch(method, params, ctx);
  }
}

/** The daemon: owns the store and serves clients over WebSocket JSON-RPC. */
export class TerretServer {
  readonly router = new ServerRouter();
  readonly token: string;
  settings!: SettingsService;
  sessions!: SessionCore;
  teams!: TeamService;
  terminals!: TerminalManager;
  private composerShell!: ComposerShell;
  private composerEditor!: ComposerEditor;
  private schedules!: Schedules;
  private updates!: UpdateCenter;
  private activeWork!: ActiveWork;
  private readonly files = new FileIndex();
  private readonly terretTools: TerretMcpServer;
  private store!: Store;
  private repos!: Repos;
  private readonly log: Logger;
  private readonly accepted = new Set<Connection>();
  private readonly connections = new Map<string, Connection>();
  private readonly browserHosts = new Set<string>();
  private readonly browser = new BrowserRelay(this.router,
    id => this.browserHosts.has(id) ? this.connections.get(id) : undefined,
    id => {
      const entry = this.sessions.entries.get(id);
      return !!entry && !entry.summary.archived && !entry.goingOffline &&
        !this.repos.schedules.running().some(run => run.sessionId === id);
    });
  private lifecycle!: Lifecycle;
  private readonly startedAt = new Date().toISOString();
  private http: HttpServer | undefined;
  private wss: WebSocketServer | undefined;
  private stopping: Promise<void> | undefined;
  private readonly inFlight = new Set<Promise<void>>();
  private retentionTimer?: NodeJS.Timeout;
  private historyTimer?: NodeJS.Timeout;
  private readonly configWatchers = new Map<string, ConfigWatcher>();
  private _port = 0;

  private restoreGeneration?: string;
  private lock?: ReturnType<typeof lockDataFolder>;
  private readonly opts: TerretServerOptions;

  constructor(opts: TerretServerOptions) {
    this.terretTools = new TerretMcpServer(id => this.sessions.harnesses.get(id));
    this.opts = { ...opts };
    this.log = opts.logger ?? silentLogger;
    this.token = opts.token ?? randomBytes(32).toString("base64url");
    if (opts.ephemeral) this.initialize(Store.open(":memory:"));
  }

  private initialize(store: Store): void {
    const opts = this.opts;
    this.store = store;
    this.repos = new Repos(store);
    this.composerEditor = new ComposerEditor(opts.dataDir);
    const registry = new sessionOpsRegistry.HarnessRegistry(opts.harnesses ?? [], opts.createAcp,
      harness => this.broadcast("harness.changed", { harness, cliChanged: true }));
    this.settings = new SettingsService(this.store, registry.all, this.log);
    registry.prepare(this.settings.get().acpAgents)();
    this.lifecycle = new Lifecycle({
      policy: () => this.settings.get().server.onLastClientDisconnect,
      isIdle: () => !this.inFlight.size && this.sessions.lifecycle.isIdle() && !this.composerShell.busy,
      isSavingDraft: () => this.composerEditor.busy,
      shutdown: (reason) => void this.stop(reason),
      graceMs: opts.lastClientGraceMs ?? 5000,
    });
    this.sessions = new SessionCore({
      repos: this.repos,
      harnesses: registry,
      log: this.log,
      notifyAll: (method, params) => this.broadcast(method, params),
      notifyClient: (clientId, method, params) => this.connections.get(clientId)?.notify(method, params),
      onActivity: () => this.lifecycle.evaluate(),
      requireTerminalReplay: () => this.terminals.requireStartupReplay(),
      onDeleted: sessionId => {
        this.browser.revoke(sessionId);
        this.composerShell.forget(sessionId);
        try { this.composerEditor.retire(sessionId); }
        catch (err) { this.log.warn("could not remove the deleted session\x27s editor receipt", { sessionId, err: String(err) }); }
      },
      extraCliArgs: harness => splitCliArgs(this.settings.get().agents[harness]?.extraArgs ?? ""),
      harnessDefaults: () => this.settings.get().defaults,
      integrationSettings: () => this.settings.get().integrations,
      autoTitle: () => this.settings.get().conversations.autoTitle,
      checkpointRetentionDays: () => this.settings.get().checkpoints.retentionDays,
      toolServers: opts.toolServers ?? this.terretTools,
      worktreesDir: join(opts.dataDir, "worktrees"),
      teamsDir: join(opts.dataDir, "teams"),
      chatsDir: join(opts.dataDir, "chats"),
      releaseFolder: async path => { await Promise.all([this.terminals.closeUnder(path), this.composerShell.stopAll(path)]); },
    });
    this.teams = new TeamService({ ...opts, sessions: this.sessions, settings: this.settings,
      notify: (method, params) => this.broadcast(method, params), log: this.log });
    this.terretTools.teamTools = id => {
      const member = this.teams.toolsFor(id);
      return member && teamToolContribution(member);
    };
    this.terretTools.sessionProposal = id => teamProposalFor(this.sessions, id);
    this.terretTools.sharedTools = (id, current) => [
      ...memoryTools(this.sessions, id, current),
      ...(this.browserHosts.size ? browserTools(this.browser, this.sessions, id, current) : []),
    ];
    this.terretTools.soloTools = (id, current) => [...chatTools(this.sessions, id, current), ...reviewTools(this.sessions, id, current)];
    this.terretTools.sessionDelegation = id => this.sessions.delegation.enabled() ? sessionOpsDelegationHost.delegationTools(this.sessions, id) : undefined;
    registerTeamMethods(this.router, this.teams);
    this.updates = new UpdateCenter(this.sessions, snapshot => this.broadcast("updates.changed", snapshot));
    this.updates.register(this.router);
    this.terminals = new TerminalManager({
      dataDir: opts.dataDir, workerScript: opts.terminalWorkerScript,
      prepareResume: (ref, cwd) => sessionOpsCli.prepareCliResume(this.sessions, ref.owner.sessionId, ref.nativeId, cwd, ref.policyVersion),
      restoreResume: ref => sessionOpsCli.restoreCliResume(this.sessions, ref.owner.sessionId, ref.nativeId),
      onExit: async launch => {
        if (launch?.purpose === "update" && !this.stopping) {
          const id = launch.owner.harness;
          sessionOpsRegistry.invalidateHarness(this.sessions, id, true);
          this.sessions.harnesses.get(id)?.invalidateProbe?.();
          if (this.sessions.harnesses.get(id)?.updates) await this.updates.refreshLocal(id);
          this.broadcast("harness.changed", { harness: id });
        }
        if (launch?.purpose === "maintenance") this.refreshCli(launch.owner.harness);
        if (launch?.purpose === "login" || launch?.purpose === "interactive" || launch?.purpose === "configuration") {
          const { harness } = launch.owner;
          sessionOpsRegistry.invalidateHarness(this.sessions, harness, true);
          this.sessions.harnesses.get(harness)?.invalidateProbe?.();
          this.broadcast("harness.changed", { harness, cliChanged: true });
        }
        if (launch?.purpose === "conversation") await sessionOpsCli.catchUpAfterCli(this.sessions, launch.owner.sessionId, launch.nativeId, () => !!this.stopping);
      },
      notifyClient: (clientId, method, params) => this.connections.get(clientId)?.notify(method, params),
      log: this.log,
    });
    const configureAgents = (settings: Settings, previous?: Settings) => {
      for (const harness of registry.all) {
        if (settings.acpAgents[harness.id]) continue;
        const cli = settings.agents[harness.id];
        const old = previous?.agents[harness.id];
        if (cli?.executable === old?.executable && cli?.extraArgs === old?.extraArgs) continue;
        sessionOpsRegistry.invalidateHarness(this.sessions, harness.id, true);
        harness.configureCli?.({ executable: cli?.executable || null, extraArgs: splitCliArgs(cli?.extraArgs ?? "") });
        this.broadcast("harness.changed", { harness: harness.id, cliChanged: true });
      }
    };
    let previous = this.settings.get();
    configureAgents(previous);
    this.updates.configure(previous);
    this.composerShell = new ComposerShell(this.repos, new LocalTerminalProcesses(),
      (id, item) => sessionOpsTranscript.recordTerminalItem(this.sessions, id, item),
      sessionId => {
        this.broadcast("terminal.command.changed", { sessionId });
        if (!this.stopping) this.lifecycle.evaluate();
      });
    this.schedules = new Schedules(this.repos, this.sessions, this.log);
    this.schedules.register(this.router);
    this.activeWork = new ActiveWork(this.sessions, this.terminals, this.composerShell, registry.all);
    this.activeWork.register(this.router);
    this.settings.prepareAgents = (next, previous) => {
      const apply = registry.prepare(next.acpAgents, previous.acpAgents, this.sessions);
      return () => {
        const changed = apply();
        for (const harness of changed) {
          if (this.opts.watchConfig && this.wss) this.watchConfiguration(harness);
          this.broadcast("harness.changed", { harness, registryChanged: true, cliChanged: true });
        }
      };
    };
    this.settings.onChange((s) => {
      configureAgents(s, previous);
      this.updates.configure(s, previous);
      previous = s;
      if (this.wss && !this.stopping) this.sessions.history.setEnabled(s.integrations.syncConversations);
      this.broadcast("settings.changed", s);
      this.lifecycle.evaluate();
    });
    this.registerCoreMethods();
    registerNativeSettings(this.router, this.sessions);
    registerExtensions(this.router, this.sessions, harness => this.harnessConfigChanged(harness));
    registerConfiguration(this.router, this.sessions, harness => this.harnessConfigChanged(harness));
    registerHarnessRoutes(this.router, this.sessions, this.updates, (adapter, cwd) => this.configWatchers.get(adapter.id)?.watchProject(adapter, cwd));
    sessionOpsProjects.registerProjectRoutes(this.router, this.sessions);
    registerScriptRoutes(this.router, this.sessions);
    sessionOpsTranscript.registerTranscriptRoutes(this.router, this.sessions);
    registerHistoryRoutes(this.router, this.sessions);
    registerCheckpointRoutes(this.router, this.sessions);
    registerGitRoutes(this.router, this.sessions);
    registerTerminalRoutes(this.router, this.sessions, this.terminals, this.updates);
    this.registerSessionMethods();
  }

  private harnessConfigChanged(harness: string) {
    sessionOpsRegistry.invalidateHarness(this.sessions, harness);
    this.updates.invalidate(harness);
    this.broadcast("harness.changed", { harness });
  }

  get port() {
    return this._port;
  }

  info(): ServerInfo {
    return {
      version: SERVER_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      pid: process.pid,
      startedAt: this.startedAt,
      dataDir: this.opts.dataDir,
      restoreGeneration: this.restoreGeneration,
    };
  }

  async start(): Promise<void> {
    if (!this.opts.ephemeral) this.lock = lockDataFolder(this.opts.dataDir);
    try {
      if (this.lock) {
        this.opts.dataDir = realpathSync.native(this.opts.dataDir);
        this.restoreGeneration = restoreGeneration(this.opts.dataDir);
        this.initialize(await openDataFolder(this.opts.dataDir));
        if (!this.opts.ephemeral) {
          try { reclaimUnusedAttachments(this.opts.dataDir, this.store.db); }
          catch (err) { this.log.warn("could not reclaim unused attachments", { err: String(err) }); }
        }
        await this.composerEditor.clean().catch(err => this.log.warn("could not clean temporary editor files", { err: String(err) }));
      }
      await this.listen();
    } catch (err) {
      if (this.terminals) await this.stop("startup failed");
      else {
        this.store?.close();
        this.lock?.close();
      }
      throw err;
    }
  }

  private async listen(): Promise<void> {
    this.sessions.turnQueue.waitForRecovery();
    const http = createServer((_req, res) => {
      res.writeHead(426, { "content-type": "text/plain" }).end("WebSocket only\n");
    });
    this.http = http;

    // Reserve the client port before MCP takes an ephemeral port. Accept clients once both are ready.
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(this.opts.port ?? 0, this.opts.host ?? "127.0.0.1", () => resolve());
    });
    await this.terminals.reconnect();
    await this.terretTools.start();
    await sessionOpsProjects.recoverProjectRemovals(this.sessions);
    await sessionOpsHandoff.recoverHandoffs(this.sessions);
    if (await repairWorktrees(this.store, this.opts.dataDir, this.log, this.sessions.registry.all)) sessionOpsProjects.reloadWorkingFolders(this.sessions);
    await this.sessions.locations.recover();
    await this.teams.recoverFolders();
    await this.sessions.retention.sweep();
    this.teams.start();
    await sessionOpsRestart.recoverTeamQueue(this.sessions, this.settings.get().server.continueAfterRestart, () => this.schedules.recover());
    sessionOpsGoals.recoverGoalStops(this.sessions);
    this.schedules.start();
    if (this.opts.watchConfig) for (const id of this.sessions.harnesses.keys()) this.watchConfiguration(id);
    this.retentionTimer = setInterval(() => void this.sessions.retention.sweep(), DAY).unref();
    const wss = new WebSocketServer({ server: http, maxPayload: 64 * 1024 * 1024 });
    wss.on("connection", (socket) => this.accept(socket));
    this.wss = wss;
    if (this.opts.scheduleUpdates) this.updates.start();
    this.sessions.history.setEnabled(this.settings.get().integrations.syncConversations);
    this.historyTimer = setInterval(() => {
      if (this.lifecycle.clientCount) void this.sessions.history.run();
    }, 3 * 60_000).unref();
    this._port = (http.address() as AddressInfo).port;

    if (!this.opts.ephemeral) {
      writeDiscovery(this.opts.dataDir, {
        pid: process.pid,
        port: this._port,
        token: this.token,
        protocolVersion: PROTOCOL_VERSION,
        version: SERVER_VERSION,
        startedAt: this.startedAt,
      });
    }
    this.log.info("server listening", { port: this._port, dataDir: this.opts.dataDir });
  }

  private watchConfiguration(id: string) {
    this.configWatchers.get(id)?.close();
    this.configWatchers.delete(id);
    const adapter = this.sessions.harnesses.get(id);
    if (!adapter?.configWatchRules && !adapter?.watchProjectSettings) return;
    this.configWatchers.set(id, new ConfigWatcher(
      (adapter.configWatchRules?.() ?? []).map(rule => ({ ...rule, harness: id })),
      (harness, cwd) => {
        if (cwd) {
          sessionOpsRegistry.harness(this.sessions, harness).invalidate?.(cwd);
          this.broadcast("harness.changed", { harness, cwd: cwd === sessionOpsProjects.chatDirectory(this.sessions) ? "" : cwd });
          return;
        }
        this.log.info("harness config changed", { harness });
        this.harnessConfigChanged(harness);
      },
      this.log,
    ));
  }

  stop(reason = "requested"): Promise<void> {
    if (!this.lifecycle) return Promise.resolve();
    if (!this.stopping) {
      this.stopAccepting();
      this.stopping = Promise.resolve().then(() => this.doStop(reason));
    }
    return this.stopping;
  }

  private stopAccepting() {
    this.updates.stop();
    for (const client of this.accepted) client.stopAccepting();
    this.sessions.lifecycle.stopStarting();
    this.teams.stopClock();
  }

  private async prepareUpdate(stopWork: boolean) {
    if (this.stopping) throw new RpcError(ErrorCode.Conflict, "The server is stopping.");
    this.terminals.requireUpdateInventory();
    const teams = new Set<string>();
    const turns = new Set(this.sessions.pendingCreates);
    let unboundRuns = 0;
    for (const run of this.repos.schedules.running()) {
      if (run.sessionId) turns.add(run.sessionId);
      else unboundRuns++;
    }
    for (const entry of this.sessions.entries.values()) {
      const { id, archived } = entry.summary;
      const member = activeTeam(this.sessions, entry);
      const busy = this.sessions.isBusy(entry, "delegation") || this.sessions.isBusy(entry, "schedule");
      if (!busy && (!member || member.held || archived)) continue;
      if (member) teams.add(member.teamId);
      else if (busy) turns.add(id);
    }
    const terminals = this.terminals.updateCount() + this.composerShell.running().length;
    const turnCount = turns.size + unboundRuns;
    if (!stopWork && (turnCount || teams.size || terminals))
      return { accepted: false as const, turns: turnCount, teams: teams.size, terminals };

    // Take the shutdown lock in the same tick as the inventory. Keep the RPC alive
    // until the worker confirms exit, even if another client requests shutdown.
    this.router.closing = true;
    this.stopAccepting();
    const prepare = Promise.resolve().then(async () => {
      const results = await Promise.allSettled([
        this.schedules.stop(),
        this.terminals.shutdownForUpdate(),
        ...Array.from(teams, id => this.teams.stop(id)),
        ...[...turns].filter(id => this.sessions.entries.has(id)).map(id => interrupt(this.sessions, id)),
      ]);
      const failure = results.find(result => result.status === "rejected");
      if (failure) throw failure.reason;
    });
    this.stopping = prepare.then(() => this.doStop("desktop update"), () => this.doStop("update preparation failed"));
    await prepare;
    return { accepted: true as const };
  }

  private async doStop(reason: string): Promise<void> {
    this.log.info("server stopping", { reason });
    this.lifecycle.dispose();
    clearInterval(this.retentionTimer);
    clearInterval(this.historyTimer);
    const shutdown = async (step: string, work: () => unknown) => {
      try { await work(); } catch (err) { this.log.error("server shutdown step failed", { step, err: String(err) }); }
    };
    try {
      await shutdown("configuration watcher", () => {
        for (const watcher of this.configWatchers.values()) watcher.close();
      });
      const inventory = shutdown("active work", () => this.activeWork.stop());
      if (!this.router.closing) await shutdown("schedules", () => this.schedules.stop());
      await Promise.all([
        shutdown("terminals", () => this.terminals.disconnect()),
        shutdown("composer shell", () => this.composerShell.stopAll()),
      ]);
      await shutdown("sessions", () => disposeSessions(this.sessions, this.router.closing));
      await inventory;
      await Promise.allSettled(this.inFlight);
      await shutdown("Terret tools", () => this.terretTools.close());
      await shutdown("teams", () => this.teams.close());
    } finally {
      await shutdown("client sockets", async () => {
        this.broadcast("server.stopping", {});
        for (const socket of this.wss?.clients ?? []) socket.close(1001, "server stopping");
        await new Promise<void>(resolve => this.wss ? this.wss.close(() => resolve()) : resolve());
      });
      await shutdown("HTTP server", () => new Promise<void>(resolve => this.http ? this.http.close(() => resolve()) : resolve()));
      if (!this.opts.ephemeral) await shutdown("discovery", () => removeDiscovery(this.opts.dataDir, process.pid));
      if (!this.opts.ephemeral && this.store) await shutdown("attachments", () => reclaimUnusedAttachments(this.opts.dataDir, this.store.db));
      await shutdown("store", () => this.store.close());
      await shutdown("data lock", () => this.lock?.close());
    }
    if (reason !== "startup failed") this.opts.onStopped?.(reason);
  }

  private accept(socket: import("ws").WebSocket): void {
    if (this.stopping) return socket.close(1001, "server stopping");
    // Only authenticated clients count toward the lifecycle policy.
    let counted = false;
    const conn = new Connection(
      socket,
      this.token,
      this.router,
      (client, firstHello) => {
        if (firstHello) {
          if (client.kind === "desktop" && client.terretPid) {
            void this.terminals.setTerretPid(client.terretPid).catch(err => this.log.warn("terminal owner update failed", { err: String(err) }));
          }
          // The tray observes work after the last window disconnects.
          counted = client.kind !== "tray";
          if (client.kind === "tray") this.browserHosts.add(conn.id);
          this.connections.set(conn.id, conn);
          if (counted) this.lifecycle.clientConnected();
        }
        return { server: this.info(), settings: this.settings.get() };
      },
      this.log,
      (work, method) => {
        // These external windows can outlive the server.
        if (method === "editors.compose" || method === "cli.openNative") return;
        this.inFlight.add(work);
        void work.finally(() => {
          this.inFlight.delete(work);
          if (counted && !this.stopping) this.lifecycle.evaluate();
        });
      },
    );
    this.accepted.add(conn);
    socket.on("close", () => {
      this.accepted.delete(conn);
      if (!this.connections.delete(conn.id)) return;
      this.browserHosts.delete(conn.id);
      this.browser.disconnect(conn.id);
      sessionOpsTranscript.unsubscribe(this.sessions, conn.id);
      void this.terminals.detachClient(conn.id);
      if (counted) this.lifecycle.clientDisconnected();
      this.log.info("client disconnected", { clientId: conn.id, remaining: this.lifecycle.clientCount });
    });
  }

  private refreshCli(harness: string) {
    if (this.stopping) return;
    sessionOpsRegistry.invalidateHarness(this.sessions, harness);
    this.updates.invalidate(harness);
    this.broadcast("harness.changed", { harness, cliChanged: true });
  }

  private broadcast<N extends NotificationName>(method: N, params: NotificationOf<N>): void {
    for (const c of this.connections.values()) c.notify(method, params);
  }

  private registerCoreMethods(): void {
    this.router
      .handle("desktop.windowClosed", () => {
        // A window can close during startup, before its renderer has sent hello.
        this.lifecycle.evaluate();
        return { ok: true as const };
      })
      .handle("server.shutdown", () => {
        setTimeout(() => void this.stop("shutdown requested by client"), 10);
        return { ok: true as const };
      })
      .handle("server.prepareUpdate", ({ stopWork }) => this.prepareUpdate(stopWork))
      .handle("settings.set", (patch) => this.settings.update(patch));
  }

  private registerSessionMethods(): void {
    const sm = this.sessions;
    registerSessionConfig(this.router, this.sessions);
    registerReviews(this.router, this.sessions);
    registerSessionInput(this.router, this.sessions, this.composerShell);
    registerSessionRemoval(this.router, this.sessions, this.composerShell);
    registerHistoryActions(this.router, this.sessions);
    registerFileRoutes(this.router, sm, {
      files: this.files, composer: this.composerEditor, shell: this.composerShell,
      editor: () => this.settings.get().editor,
      stopping: () => !!this.stopping,
      evaluate: () => this.lifecycle.evaluate(),
      composeReady: (id, clientId) => {
        for (const conn of this.connections.values()) if (conn.id !== clientId) conn.notify("editors.composeReady", { id });
      },
    });
    const ok = { ok: true as const };
    this.router
      .handle("session.list", (p) => sm.listSessions(p?.includeArchived))
      .handle("promptHistory.list", ({ harness }) => this.repos.drafts.listPrompts(harness))
      .handle("promptHistory.record", params => {
        if (params.prompt.text.trim()) sessionOpsTranscript.recordPrompt(sm, params);
        return null;
      })
      .handle("draft.list", () => this.repos.drafts.listDrafts())
      .handle("draft.save", (edit, ctx) => {
        const change = this.repos.drafts.saveDraft(edit);
        for (const conn of this.connections.values()) if (conn.id !== ctx.clientId) conn.notify("draft.changed", change);
        return change;
      })
      .handle("session.stopDelegatedChildren", async ({ sessionId }) => (await stopDelegatedChildren(sm, sessionId), ok))
      .handle("team.hold", ({ sessionId }) => (sessionOpsSessionTeam.hold(sm, sessionId), ok))
      .handle("team.resume", ({ sessionId }) => (sessionOpsSessionTeam.resume(sm, sessionId), ok))
      .handle("session.setAutoResume", p => (sessionRateLimit.setAutoResume(sm, p.sessionId, p.autoResume), ok))
      .handle("session.resumeAfterLimit", p => (sessionRateLimit.resumeAfterLimit(sm, p.sessionId, p.resetAt), ok))
      .handle("session.respond", async ({ sessionId, requestId, response }) => (await requests.respond(sm, sessionId, requestId, response), ok))
      .handle("session.answerQuestion", async ({ sessionId, itemId, answers }) => (await requests.answerQuestion(sm, sessionId, itemId, answers), ok))
      .handle("session.workspace", ({ sessionId, folders }) => sessionOpsWorkspace.sessionWorkspace(sm, sessionId, folders))
      .handle("session.implementPlan", ({ sessionId, plan }) => sessionPlan.implementPlan(sm, sessionId, plan))
      .handle("session.confirmPlanHandoff", async ({ sessionId, confirmationId }) => { await sessionPlan.confirmPlanHandoff(sm, sessionId, confirmationId); return { ok: true }; })
      .handle("session.retryGuardianDenial", async ({ sessionId, actionId }) => { await sessionReview.retryGuardianDenial(sm, sessionId, actionId); return { ok: true }; })
      .handle("session.stopChild", async p => (await children.stopChild(sm, p.sessionId, p.childId, p.stopId), ok))
      .handle("session.review", async ({ sessionId, review }) => (await sessionReview.review(sm, sessionId, review), ok))
      .handle("session.updateGoal", async ({ sessionId, patch }) => (await sessionOpsGoals.updateGoal(sm, sessionId, patch), ok))
      .handle("cli.openNative", async params => {
        await sessionOpsCli.openNativeCli(sm, params, harness => this.refreshCli(harness), () => !!this.stopping);
        return { ok: true };
      });
  }
}
