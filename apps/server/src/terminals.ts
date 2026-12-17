import { randomUUID } from "node:crypto";
import type { UpdateCenter } from "./updates/center.ts";
import type { SessionCore } from "./session-core.ts";
import { terminalCommand } from "./cli-terminal.ts";
import { projectScript } from "./project-scripts.ts";
import type { Router } from "./router.ts";
import { refreshedPath, insideFolder } from "@terret/platform";
import { ErrorCode, RpcError, type NotificationName, type NotificationOf, type ParamsOf, type ResultOf, type WorkerEvent, type WorkerTab } from "@terret/protocol";
import { isProcessAlive, lockTerminalHost, readWorker } from "./discovery.ts";
import type { Logger } from "./log.ts";
import { shutdownTerminalsForUpdate } from "./update-shutdown.ts";
import { appendOutput } from "./terminal-host.ts";
import { WorkerConnection, workerScript } from "./terminal-worker-client.ts";

type NotifyClient = <N extends NotificationName>(clientId: string, method: N, params: NotificationOf<N>) => void;
type Tab = WorkerTab & { subscribers: Set<string>; lost: boolean };
type Conversation = Extract<WorkerTab["launch"], { purpose: "conversation" }>;
type Options = {
  dataDir: string; notifyClient: NotifyClient; log: Logger; workerScript?: string;
  prepareResume(ref: Conversation, cwd: string): Promise<{ cwd: string; command: string[] }>;
  restoreResume(ref: Conversation): void;
  onExit(launch: WorkerTab["launch"]): Promise<void>;
};
const WORKER_ENDED = "\r\n[Terminal worker stopped. This process has ended.]\r\n";

/** Keeps client subscriptions on this server. The worker holds the authoritative PTYs and replay. */
export class TerminalManager {
  private readonly opts: Options;
  private readonly tabs = new Map<string, Tab>();
  private readonly uncertainLaunches = new Map<string, { ref: Conversation; launchId: string }>();
  private retry?: NodeJS.Timeout;
  private startupReplayPending = false;
  private readonly pendingTabs = new Map<string, Promise<unknown>>();
  private host?: WorkerConnection;
  private connecting?: Promise<WorkerConnection>;
  private terretPid?: number;
  private stopped = false;

  constructor(opts: Options) { this.opts = opts; }

  /** Recover hidden tabs as well, so removing a worktree can release it before any tab reopens. */
  async reconnect(): Promise<void> {
    const endpoint = readWorker(this.opts.dataDir);
    if (endpoint && isProcessAlive(endpoint.pid)) {
      this.startupReplayPending = true;
      try {
        await this.backend();
        await Promise.allSettled(this.pendingTabs.values());
      } catch (err) {
        this.opts.log.warn("could not reconnect to terminal worker", { err: String(err) });
        this.retryConnection();
      }
    }
  }

  requireStartupReplay() {
    if (this.startupReplayPending)
      throw new RpcError(ErrorCode.Conflict, "Wait for Terret to reconnect to the terminal worker.");
  }

  requireUpdateInventory() {
    this.requireStartupReplay();
    const dir = this.opts.dataDir;
    const endpoint = readWorker(dir);
    if (this.connecting || this.uncertainLaunches.size ||
        this.host && !this.host.matches(endpoint))
      throw new RpcError(ErrorCode.Conflict, "Wait for the terminal worker to reconnect before installing.");
    if (this.host) return;
    const lock = lockTerminalHost(dir);
    if (!lock) throw new RpcError(ErrorCode.Conflict, "The terminal worker still owns its lock.");
    lock.close();
    if (endpoint && isProcessAlive(endpoint.pid))
      throw new RpcError(ErrorCode.Conflict, "Terret couldn't verify the running terminal worker.");
  }

  async setTerretPid(pid: number): Promise<void> {
    if (this.terretPid === pid) return;
    this.terretPid = pid;
    if (this.host) await this.host.execute({ op: "owner", pid });
  }

  private async backend() {
    if (this.stopped) throw new Error("Server stopping");
    if (this.connecting) return this.connecting;
    if (this.host) return this.host;
    this.connecting = this.connect().finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  private async connect() {
    const { dataDir, log } = this.opts;
    try {
      const worker = await WorkerConnection.acquire(dataDir, this.opts.workerScript ?? workerScript, this.terretPid,
        event => this.receive(event), lost => this.workerLost(lost), replay => this.reconcileReplay(replay));
      this.host = worker;
      if (this.terretPid) await worker.execute({ op: "owner", pid: this.terretPid });
      return worker;
    } catch (err) {
      this.host?.disconnect();
      this.host = undefined;
      log.warn("terminal worker unavailable", { err: String(err) });
      throw new RpcError(ErrorCode.Conflict, "Could not connect to the terminal worker. Try opening the terminal again.");
    }
  }

  private workerLost(worker: WorkerConnection) {
    if (this.host !== worker) return;
    this.host = undefined;
    if (this.stopped) return;
    this.opts.log.warn("terminal worker disconnected");
    this.retryConnection();
  }

  private retryConnection() {
    clearTimeout(this.retry);
    if (this.stopped) return;
    this.retry = setTimeout(() => {
      void this.backend().catch(() => this.retryConnection());
    }, 250).unref();
  }

  private reconcileReplay(replay: WorkerEvent[]) {
    const seen = new Set(replay.flatMap(e => e.type === "tab" ? [e.tab.terminalId] : []));
    for (const tab of this.tabs.values()) {
      if (seen.has(tab.terminalId) || tab.lost) continue;
      tab.lost = true;
      if (tab.exitCode !== null) continue;
      this.receive({ type: "data", terminalId: tab.terminalId, data: WORKER_ENDED });
      this.reportExit(tab, 1);
    }
    for (const event of replay) this.receive(event, true);
    for (const [key, { ref }] of this.uncertainLaunches) {
      void this.inTabOrder(key, () => this.finishLaunch(ref))
        .catch(err => this.opts.log.warn("could not refresh after unconfirmed CLI launch", { key, err: String(err) }));
    }
    this.uncertainLaunches.clear();
    this.startupReplayPending = false;
  }

  private receive(event: WorkerEvent, replay = false) {
    if (event.type === "tab") {
      const existing = this.tabs.get(event.tab.terminalId);
      const tab = { ...event.tab, subscribers: existing?.subscribers ?? new Set<string>(), lost: false };
      this.tabs.set(tab.terminalId, tab);
      if (tab.launch?.purpose === "conversation" && this.uncertainLaunches.get(tab.key)?.launchId === tab.launchId)
        this.uncertainLaunches.delete(tab.key);
      if (replay && existing && tab.buffer.startsWith(existing.buffer)) {
        const missed = tab.buffer.slice(existing.buffer.length);
        if (missed) this.notifyData(tab, missed);
      }
      if (tab.exitCode === null) {
        if ((!existing || replay) && tab.launch?.purpose === "conversation") this.opts.restoreResume(tab.launch);
      } else if (existing?.exitCode === null || ((!existing || replay) && tab.launch?.purpose === "conversation")) {
        this.reportExit(tab, tab.exitCode);
      }
      return;
    }
    const tab = this.tabs.get(event.terminalId);
    if (!tab) return;
    if (event.type === "closed") {
      this.tabs.delete(tab.terminalId);
    } else if (event.type === "data") {
      tab.buffer = appendOutput(tab.buffer, event.data);
      this.notifyData(tab, event.data);
    } else {
      this.reportExit(tab, event.exitCode);
    }
  }

  private notifyData(tab: Tab, data: string) {
    for (const id of tab.subscribers) this.opts.notifyClient(id, "terminal.data", { terminalId: tab.terminalId, data });
  }

  private reportExit(tab: Tab, exitCode: number) {
    tab.exitCode = exitCode;
    this.cliExited(tab);
    for (const id of tab.subscribers) this.opts.notifyClient(id, "terminal.exit", { terminalId: tab.terminalId, exitCode });
  }

  private cliExited(tab: Tab) {
    if (this.stopped) return;
    void this.inTabOrder(tab.key, async () => {
      await this.finishLaunch(tab.launch);
      // Acknowledge only after catch-up. A crash before this point replays the exit.
      if (tab.launch?.purpose === "conversation" && !tab.lost && !this.stopped) {
        await (await this.backend()).execute({ op: "caughtUp", params: { terminalId: tab.terminalId } });
      }
    }).catch(err => this.opts.log.warn("could not refresh after CLI exit", { key: tab.key, err: String(err) }));
  }

  private finishLaunch(launch: WorkerTab["launch"]) {
    if (launch?.purpose === "conversation" && this.active().some(tab => tab.launch?.purpose === "conversation" &&
      tab.launch.owner.sessionId === launch.owner.sessionId && tab.launch.nativeId === launch.nativeId)) return;
    return this.opts.onExit(launch);
  }

  /** A close or detach may follow an open while the first worker is still starting. */
  private inTabOrder<T>(key: string, run: () => T | Promise<T>): Promise<T> {
    const prior = this.pendingTabs.get(key);
    const next = prior ? prior.then(run, run) : Promise.resolve().then(run);
    this.pendingTabs.set(key, next);
    const done = () => { if (this.pendingTabs.get(key) === next) this.pendingTabs.delete(key); };
    void next.then(done, done);
    return next;
  }

  open(clientId: string, req: ParamsOf<"terminal.open">, resolveCommand: () => ReturnType<typeof terminalCommand>) {
    if (req.launch?.purpose === "update") req = { ...req, key: "update:" + req.launch.owner.harness };
    return this.inTabOrder(req.key, async () => {
      if (req.launch?.purpose === "update" && this.byKey(req.key)?.exitCode === null)
        throw new RpcError(ErrorCode.Conflict, "An update is already running for this harness.");
      return this.attach(clientId, req, resolveCommand);
    });
  }

  private async attach(clientId: string, req: ParamsOf<"terminal.open">, resolveCommand: () => ReturnType<typeof terminalCommand>): Promise<ResultOf<"terminal.open">> {
    const host = await this.backend();
    let tab = this.byKey(req.key);
    if (req.attachId && req.attachId !== tab?.terminalId) {
      return { terminalId: req.attachId, title: tab?.title ?? "Terminal", exitCode: 1, buffer: WORKER_ENDED };
    }
    if (!(tab?.lost && (!req.launchId || req.launchId === tab.launchId))) {
      if (tab?.lost) this.tabs.delete(tab.terminalId);
      const ref = req.launch?.purpose === "conversation" ? req.launch : undefined;
      // Pin a reopen to the process we found. It can exit before the worker receives our request.
      const matchingTab = ref && tab && (tab.exitCode === null || req.launchId && req.launchId === tab.launchId) ? tab : undefined;
      const attachId = req.attachId ?? matchingTab?.terminalId;
      const opening = ref && !req.attachOnly && !attachId ? { ref, launchId: req.launchId ?? randomUUID() } : undefined;
      const resolved = await resolveCommand();
      // Update preflight has just refreshed the server PATH for the selected installation.
      const path = req.attachOnly || attachId ? "" : req.launch?.purpose === "update" ? process.env.PATH ?? "" : await refreshedPath();
      const command = resolved && !Array.isArray(resolved) ? resolved : { command: resolved };
      const confirmed = opening && await this.opts.prepareResume(opening.ref, req.cwd);
      if (this.host !== host) {
        if (opening) await this.finishLaunch(opening.ref);
        throw new RpcError(ErrorCode.Conflict, "The terminal worker changed. Try opening the terminal again.");
      }
      if (opening) this.uncertainLaunches.set(req.key, opening);
      try {
        const id = await host.execute({ op: "open", path, params: { ...req, ...command, ...confirmed, launchId: opening?.launchId ?? req.launchId, attachId } });
        tab = id ? this.tabs.get(id) : undefined;
      } catch (err) {
        if (err instanceof RpcError) {
          if (opening && this.uncertainLaunches.delete(req.key)) await this.finishLaunch(opening.ref);
        } else {
          host.disconnect();
          this.workerLost(host);
        }
        throw err;
      }
    }
    if (!tab) throw new RpcError(ErrorCode.NotFound, "Terminal closed while opening");
    tab.subscribers.add(clientId);
    const { terminalId, buffer, title, exitCode } = tab;
    return { terminalId, buffer, title, exitCode };
  }

  private byKey(key: string) { return [...this.tabs.values()].findLast(t => t.key === key); }

  private get(terminalId: string) {
    const tab = this.tabs.get(terminalId);
    if (!tab) throw new RpcError(ErrorCode.NotFound, "Unknown terminal");
    return tab;
  }

  async write(terminalId: string, data: string) {
    const host = await this.backend();
    const tab = this.get(terminalId);
    if (!tab.lost) await host.execute({ op: "write", params: { terminalId, data } });
  }

  async resize(terminalId: string, cols: number, rows: number) {
    const host = await this.backend();
    const tab = this.get(terminalId);
    if (!tab.lost) await host.execute({ op: "resize", params: { terminalId, cols, rows } });
  }

  async detachClient(clientId: string) {
    await Promise.allSettled(this.pendingTabs.values());
    for (const tab of this.tabs.values()) tab.subscribers.delete(clientId);
  }

  detachTab(clientId: string, key: string) {
    return this.inTabOrder(key, () => this.byKey(key)?.subscribers.delete(clientId));
  }

  closeTab(key: string) {
    return this.inTabOrder(key, async () => {
      const tab = this.byKey(key);
      if (tab) await this.close(tab.terminalId);
    });
  }

  async close(terminalId: string) {
    const tab = this.tabs.get(terminalId);
    if (!tab) return;
    if (tab.lost) this.tabs.delete(terminalId);
    else if (await (await this.backend()).execute({ op: "close", params: { terminalId } }) === "pending")
      throw new RpcError(ErrorCode.Conflict, "The terminal is still closing. Wait for the process to exit.");
  }

  async closeUnder(dir: string) {
    await Promise.allSettled(this.pendingTabs.values());
    await Promise.all([...this.tabs.values()].filter(t => insideFolder(dir, t.cwd))
      .map(t => this.close(t.terminalId)));
  }

  active() { return [...this.tabs.values()].filter(t => t.exitCode === null); }
  output(terminalId: string) { return this.get(terminalId).buffer; }

  updateCount() {
    return new Set([...this.active().map(tab => tab.key), ...this.pendingTabs.keys()]).size;
  }

  shutdownForUpdate() { return shutdownTerminalsForUpdate(this); }

  async stopForUpdate() {
    this.requireUpdateInventory();
    const dir = this.opts.dataDir;
    const host = this.host;
    const active = this.active().map(tab => tab.terminalId);
    this.stopped = true;
    clearTimeout(this.retry);
    await Promise.allSettled(this.pendingTabs.values());
    if (host) {
      const pid = host.endpoint.pid;
      if (!host.matches(readWorker(dir))) throw new RpcError(ErrorCode.Conflict, "The terminal worker changed.");
      if (await host.execute({ op: "shutdown", pid, active }) !== null)
        throw new RpcError(ErrorCode.Conflict, "A terminal process is still running.");
      return { dir, pid };
    }
    return { dir };
  }

  async disconnect() {
    this.stopped = true;
    clearTimeout(this.retry);
    await Promise.allSettled(this.pendingTabs.values());
    await this.connecting;
    this.host?.disconnect();
  }
}

export function registerTerminalRoutes(router: Router, sm: SessionCore, terminals: TerminalManager, updates: UpdateCenter) {
  const ok = { ok: true as const };
  router
    .handle("terminal.closeTab", async ({ key }) => (await terminals.closeTab(key), ok))
    .handle("terminal.open", async (p, ctx) => {
      if (p.launch?.purpose === "script") {
        const { key, cwd, command } = projectScript(sm, p.launch);
        const opened = await terminals.open(ctx.clientId, { ...p, cwd, key }, async () => [command]);
        return { ...opened, script: { key, cwd } };
      }
      return terminals.open(ctx.clientId, p, () => terminalCommand(sm, p, updates));
    })
    .handle("terminal.write", async ({ terminalId, data }) => (await terminals.write(terminalId, data), ok))
    .handle("terminal.resize", async ({ terminalId, cols, rows }) => (await terminals.resize(terminalId, cols, rows), ok))
    .handle("terminal.detach", async ({ key }, ctx) => (await terminals.detachTab(ctx.clientId, key), ok))
    .handle("terminal.close", async ({ terminalId }) => (await terminals.close(terminalId), ok));
}
