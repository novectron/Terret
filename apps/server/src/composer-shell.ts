import { insideFolder } from "@terret/platform";
import { randomUUID } from "node:crypto";
import { ErrorCode, RpcError, type Item, type ResultOf, type UserInput } from "@terret/protocol";
import type { Repos } from "@terret/store";
import type { ShellCommand, TerminalProcesses } from "./terminal-processes.ts";

type ShellItem = Extract<Item, { kind: "tool" }>;
type Active = { id: string; cwd: string; command: string; process: ShellCommand; finished: Promise<void> };

/** Keep finished output in the session draft until its chip is sent or removed. */
export class ComposerShell {
  private readonly active = new Map<string, Active>();
  private readonly sending = new Set<string>();

  private readonly repos: Repos;
  private readonly host: TerminalProcesses;
  private readonly record: (sessionId: string, item: ShellItem) => void;
  private readonly changed: (sessionId: string) => void;

  constructor(repos: Repos, host: TerminalProcesses, record: ComposerShell["record"], changed: ComposerShell["changed"]) {
    this.repos = repos;
    this.host = host;
    this.record = record;
    this.changed = changed;
  }

  state(sessionId: string): ResultOf<"terminal.command.state"> {
    const rows = this.repos.commandOutputs.list(sessionId);
    return { running: this.active.get(sessionId)?.id ?? null,
      pending: rows.map(({ id, command, result }) => ({ id, command, text: `Terminal command: ${command}\n${result}` })) };
  }

  run(sessionId: string, cwd: string, command: string) {
    if (this.active.has(sessionId)) throw new RpcError(ErrorCode.Conflict, "A shell command is already running");
    const process = this.host.run(cwd, command);
    const id = randomUUID(), startedAt = Date.now();
    const item: ShellItem = { id, kind: "tool", tool: "shell", name: "Your shell", origin: "composer-shell", title: command, turnId: null,
      startedAt, completedAt: null, durationMs: null, exitCode: null, output: null, changes: [], status: "in_progress" };
    const finished = process.done.then(({ output, exitCode, stopped }) => {
      if (this.active.get(sessionId)?.id !== id) return;
      this.active.delete(sessionId);
      const status = stopped ? "Stopped" : exitCode === null ? "Shell terminated" : `Exit ${exitCode}`;
      const completedAt = Date.now();
      this.repos.transaction(() => {
        this.repos.commandOutputs.insert(sessionId, { id, command, result: [status, output].filter(Boolean).join("\n") });
      });
      this.record(sessionId, { ...item, output, exitCode, completedAt, durationMs: completedAt - startedAt,
        status: stopped ? "interrupted" : exitCode === 0 ? "completed" : "failed" });
      this.changed(sessionId);
    });
    this.active.set(sessionId, { id, cwd, command, process, finished });
    this.record(sessionId, item);
    this.changed(sessionId);
  }

  stop(sessionId: string, id: string) {
    const active = this.active.get(sessionId);
    if (active?.id === id) active.process.stop();
  }

  isRunning(sessionId: string) { return this.active.has(sessionId); }

  get busy() { return this.active.size > 0; }

  running() {
    return [...this.active].map(([sessionId, { id, cwd, command }]) => ({ sessionId, id, cwd, command }));
  }

  output(sessionId: string, id: string) {
    const active = this.active.get(sessionId);
    if (active?.id === id) return active.process.output?.() ?? "";
    return this.state(sessionId).pending.find(item => item.id === id)?.text ?? "";
  }

  discard(sessionId: string, id: string) {
    if (this.sending.has(id)) throw new RpcError(ErrorCode.Conflict, "This shell output is being sent");
    this.repos.commandOutputs.remove(sessionId, [id]);
    this.changed(sessionId);
  }

  async withContext<T>(sessionId: string, input: UserInput, ids: string[] | undefined, send: (parts: UserInput) => Promise<T>): Promise<T> {
    if (this.active.has(sessionId)) throw new RpcError(ErrorCode.Conflict, "Wait for the shell command or stop it before sending");
    if (!ids?.length) return send(input);
    const selected = new Set(ids);
    const outputs = this.state(sessionId).pending.filter(output => selected.has(output.id));
    if (outputs.length !== selected.size) throw new RpcError(ErrorCode.Conflict, "Shell output changed. Review the composer before sending.");
    if (ids.some(id => this.sending.has(id))) throw new RpcError(ErrorCode.Conflict, "This shell output is being sent");
    for (const id of selected) this.sending.add(id);
    try {
      const result = await send([...input, ...outputs.map(({ text }) => ({ type: "text" as const, text }))]);
      this.repos.commandOutputs.remove(sessionId, selected);
      this.changed(sessionId);
      return result;
    } finally {
      for (const id of selected) this.sending.delete(id);
    }
  }

  forget(sessionId: string) {
    this.active.get(sessionId)?.process.stop();
    this.active.delete(sessionId);
  }

  async stopAll(folder?: string) {
    await Promise.all([...this.active.values()].map(async active => {
      if (folder && !insideFolder(folder, active.cwd)) return;
      active.process.stop();
      await active.finished;
    }));
  }
}
