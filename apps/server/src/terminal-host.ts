import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { ErrorCode, RpcError, type TerminalOpenParams, type WorkerCommand, type WorkerEvent, type WorkerTab } from "@terret/protocol";
import type { Logger } from "./log.ts";
import { LocalTerminalProcesses, type ShellTerminal, type TerminalProcesses } from "./terminal-processes.ts";

type Terminal = { tab: WorkerTab; proc: ShellTerminal; exited: Promise<void>; closing?: Promise<void>; closeRequested?: boolean };

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory(); }
  catch { return false; }
}

/** Keep the same bounded replay on both sides of the pipe, including after worker loss. */
export const appendOutput = (buffer: string, data: string) => (buffer + data).slice(-256 * 1024);

export class TerminalHost {
  private readonly terminals = new Map<string, Terminal>();
  private disposing = false;
  private readonly emit: (event: WorkerEvent) => void;
  private readonly log: Logger;
  private readonly processes: TerminalProcesses;

  constructor(emit: (event: WorkerEvent) => void, log: Logger, processes: TerminalProcesses = new LocalTerminalProcesses()) {
    this.emit = emit;
    this.log = log;
    this.processes = processes;
  }

  tabs(): WorkerTab[] {
    return [...this.terminals.values()].map(t => t.tab);
  }

  async execute(command: Exclude<WorkerCommand, { op: "owner" | "shutdown" }>): Promise<string | null> {
    if (command.op === "open") {
      if (this.disposing) throw new RpcError(ErrorCode.Conflict, "The terminal host is closing.");
      return this.open(command.params, command.path, command.params.env);
    }
    const t = this.terminals.get(command.params.terminalId);
    if (command.op === "caughtUp") {
      if (t?.tab.launch?.purpose === "conversation" && t.tab.exitCode !== null) {
        delete t.tab.launch;
        this.finishClose(t);
      }
    } else if (command.op === "close") {
      if (t) {
        await this.close(t);
        return t.tab.exitCode === null ? "pending" : null;
      }
    } else {
      if (!t) throw new RpcError(ErrorCode.NotFound, "Unknown terminal");
      if (t.tab.exitCode === null) {
        if (command.op === "resize") t.proc.resize(command.params.cols, command.params.rows);
        else t.proc.write(command.params.data);
      }
    }
    return null;
  }

  private open(req: TerminalOpenParams, path: string, env?: Record<string, string>): string {
    const existing = [...this.terminals.values()].findLast(t => t.tab.key === req.key);
    if (req.attachId && req.attachId !== existing?.tab.terminalId) throw new RpcError(ErrorCode.NotFound, "Terminal process has ended");
    if (existing && (req.attachOnly || existing.tab.exitCode === null || (req.launchId && req.launchId === existing.tab.launchId) || req.attachId === existing.tab.terminalId)) {
      if (req.launchId && existing.tab.launchId !== req.launchId) {
        existing.tab.launchId = req.launchId;
        this.emit({ type: "tab", tab: existing.tab });
      }
      if (existing.tab.exitCode === null) existing.proc.resize(req.cols, req.rows);
      return existing.tab.terminalId;
    }
    if (req.attachOnly) throw new RpcError(ErrorCode.NotFound, "Terminal process has ended");
    if (existing) void this.close(existing);
    if (!isDirectory(req.cwd)) {
      throw new RpcError(ErrorCode.InvalidParams, `Not a folder: ${req.cwd}`);
    }
    const script = req.launch?.purpose === "script" ? req.launch.name : undefined;
    const { proc, title } = this.processes.open(req.cwd, req.cols, req.rows, path, script ? undefined : req.command,
      req.launch?.purpose === "conversation" || !!env, env, script ? req.command?.[0] : undefined);
    const terminalId = randomUUID();
    const tab: WorkerTab = { terminalId, key: req.key, cwd: req.cwd, title: req.launch?.purpose === "login" ? "Sign in" : script ?? title, launch: req.launch, launchId: req.launchId, buffer: "", exitCode: null };
    const exited = new Promise<void>(resolve => proc.onExit(({ exitCode }) => {
      tab.exitCode = exitCode;
      this.emit({ type: "exit", terminalId, exitCode });
      resolve();
      const terminal = this.terminals.get(terminalId);
      if (terminal) this.finishClose(terminal);
    }));
    proc.onData(data => {
      tab.buffer = appendOutput(tab.buffer, data);
      this.emit({ type: "data", terminalId, data });
    });
    this.terminals.set(terminalId, { tab, proc, exited });
    this.emit({ type: "tab", tab });
    this.log.info("terminal opened", { key: tab.key, pid: proc.pid });
    return terminalId;
  }

  private finishClose(t: Terminal) {
    // Keep the exit available for replay until the server has caught up.
    if (!t.closeRequested || t.tab.exitCode === null || t.tab.launch?.purpose === "conversation") return;
    this.terminals.delete(t.tab.terminalId);
    this.emit({ type: "closed", terminalId: t.tab.terminalId });
  }

  private close(t: Terminal): Promise<void> {
    if (t.closing) return t.closing;
    t.closeRequested = true;
    if (t.tab.exitCode !== null) {
      this.finishClose(t);
      return Promise.resolve();
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>(resolve => { timer = setTimeout(resolve, 5000); });
    t.closing = Promise.race([t.exited, timeout]).finally(() => {
      clearTimeout(timer);
      delete t.closing;
    });
    try { t.proc.stop(); }
    catch (err) { this.log.warn("terminal kill failed", { err: String(err) }); }
    return t.closing;
  }

  pendingExits() {
    return [...this.terminals.values()].filter(t => t.tab.exitCode === null).map(t => t.exited);
  }

  async disposeAll(): Promise<void> {
    this.disposing = true;
    await Promise.all([...this.terminals.values()].map(t => this.close(t)));
  }
}
