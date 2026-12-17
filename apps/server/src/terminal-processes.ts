import { execFile, spawn } from "node:child_process";
import { basename } from "node:path";
import { findOnPath, refreshedPath, terminalEnvironment, toPowerShell, windowsPowerShell } from "@terret/platform";
import * as pty from "node-pty";

export type CommandResult = { output: string; exitCode: number | null; stopped: boolean };
export type ShellCommand = { done: Promise<CommandResult>; output?(): string; stop(): void };
export type ShellTerminal = Pick<pty.IPty, "onData" | "onExit" | "write" | "resize" | "pid"> & { stop(): void };

/** The PTY host and composer each use their own local process handles. */
export interface TerminalProcesses {
  open(cwd: string, cols: number, rows: number, path: string, command?: string[], direct?: boolean, extraEnv?: Record<string, string>, script?: string): { proc: ShellTerminal; title: string };
  run(cwd: string, command: string): ShellCommand;
}

export const COMMAND_OUTPUT_LIMIT = 16_384;

/** Quote a direct Windows process argument, including backslashes before a closing quote. */
export function windowsArgument(arg: string) {
  // Start only at the first backslash of a run, so a long run is scanned once instead of from each backslash.
  return '"' + arg.replace(/(?<!\\)(\\*)"/g, '$1$1\\"').replace(/(?<!\\)\\+$/, "$&$&") + '"';
}

export class LocalTerminalProcesses implements TerminalProcesses {
  private shell(env: NodeJS.ProcessEnv) {
    return findOnPath("pwsh", env).find(p => /\.exe$/i.test(p)) ?? windowsPowerShell();
  }

  open(cwd: string, cols: number, rows: number, path: string, command?: string[], direct = false, extraEnv?: Record<string, string>, script?: string) {
    const env = terminalEnvironment(path);
    const shell = this.shell(env);
    const args = ["-NoLogo"];
    // Windows PowerShell mangles quoted config values and drops empty tool lists.
    const executable = direct && /\.exe$/i.test(command?.[0] ?? "") ? command![0] : undefined;
    if (script) {
      args.push("-Command", script + "\nif (!$?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }");
    } else if (command?.length && !executable) {
      args.push("-Command", toPowerShell(command) + "; exit $LASTEXITCODE");
    }
    // ConPTY owns the console lifetime and can close it through its native handle.
    const child = pty.spawn(executable ?? shell, executable ? command!.slice(1).map(windowsArgument).join(" ") : args, {
      name: "xterm-256color", cols, rows, cwd, useConpty: true, useConptyDll: true,
      env: { ...env, ...extraEnv, TERM: "xterm-256color", COLORTERM: "truecolor" } as Record<string, string>,
    });
    const proc: ShellTerminal = {
      pid: child.pid, onData: child.onData, onExit: child.onExit,
      write: data => child.write(data), resize: (w, h) => child.resize(w, h),
      stop: () => child.kill(),
    };
    const title = command?.join(" ") ?? (/pwsh/i.test(shell) ? "PowerShell" : /powershell/i.test(shell) ? "Windows PowerShell" : basename(shell));
    return { proc, title };
  }

  run(cwd: string, command: string): ShellCommand {
    // Reserve the command immediately so Stop or worktree cleanup can cancel a pending spawn.
    let running: ShellCommand | undefined;
    let stopped = false;
    const done = refreshedPath().then(path => {
      if (stopped) return { output: "", exitCode: null, stopped: true };
      running = this.spawnCommand(cwd, command, path);
      return running.done;
    }).catch((err: Error) => ({ output: err.message, exitCode: null, stopped }));
    return { done, output: () => running?.output?.() ?? "", stop() { stopped = true; running?.stop(); } };
  }

  private spawnCommand(cwd: string, command: string, path: string): ShellCommand {
    // Pipes capture text without terminal repaint sequences, prompts or echoed input.
    const args = ["-NoLogo", "-NonInteractive", "-Command",
      "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n" + command +
      "\nif (!$?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }"];
    const env = terminalEnvironment(path);
    const child = spawn(this.shell(env), args, { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "", truncated = false;
    const append = (chunk: string) => {
      const left = COMMAND_OUTPUT_LIMIT - output.length;
      if (chunk.length > left) truncated = true;
      output += chunk.slice(0, left);
    };
    child.stdout.setEncoding("utf8").on("data", append);
    child.stderr.setEncoding("utf8").on("data", append);
    let finished = false, stopped = false, grace: NodeJS.Timeout | undefined;
    let finish: (code: number | null) => void;
    const done = new Promise<CommandResult>(resolve => {
      finish = exitCode => {
        if (finished) return;
        finished = true;
        clearTimeout(grace);
        child.stdout.destroy();
        child.stderr.destroy();
        resolve({ output: output.replace(/\r?\n$/, "") + (truncated ? "\n[Output truncated]" : ""), exitCode, stopped });
      };
      child.once("error", err => { append(err.message); finish(null); });
      child.once("close", code => finish(code));
      // A background child can inherit the pipes. Drain the shell's final bytes without waiting for that child.
      child.once("exit", code => { if (!finished) grace = setTimeout(() => finish(code), 200); });
    });
    return { done, output: () => output, stop() {
      if (finished || stopped) return;
      stopped = true;
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        execFile("taskkill.exe", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }, error => {
          if (error && child.exitCode === null && child.signalCode === null) child.kill();
        });
      }
    } };
  }
}
