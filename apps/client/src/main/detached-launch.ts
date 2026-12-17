import { execFile } from "node:child_process";
import { windowsPowerShell } from "@terret/platform";

function runPowerShell(script: string, data: object, env?: NodeJS.ProcessEnv): Promise<string> {
  const command = `$ErrorActionPreference = 'Stop'
    $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
    $data = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString($bytes))
    ${script}`;
  const encoded = Buffer.from(command, "utf16le").toString("base64");
  return new Promise((resolve, reject) => {
    const child = execFile(windowsPowerShell(),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      { env, windowsHide: true, timeout: 20_000 },
      (err, stdout) => err ? reject(err) : resolve(stdout.trim()));
    child.stdin?.on("error", reject);
    child.stdin?.end(Buffer.from(JSON.stringify(data)).toString("base64"));
  });
}

type ProcessIdentity = { pid: number; startedAt?: string };

/**
 * Starts a long-lived background process that shares nothing with this one.
 *
 * On Windows, Node's spawn (libuv) always calls CreateProcess with
 * bInheritHandles=TRUE, so the child receives every inheritable handle the
 * Electron main process holds (sockets, pipes, files). A server meant to outlive
 * the window would keep those open indefinitely. PowerShell's Start-Process
 * launches through ShellExecuteEx, which inherits no handles; PowerShell itself
 * only holds the inherited handles for the moment it takes to run.
 *
 * The environment does carry over (ShellExecute children inherit the caller's
 * environment), so `env` is applied to the PowerShell process.
 *
 * The creation time lets a later timeout distinguish the child from a reused PID.
 */
export async function launchDetached(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<ProcessIdentity> {
  // Start-Process takes a Windows command line. These arguments are paths and flags.
  const argumentLine = args.map(arg => '"' + arg.replace(/\\+$/, "$&$&") + '"').join(" ");
  try {
    const output = await runPowerShell(`
      $p = Start-Process -FilePath $data.file -ArgumentList $data.argumentLine -WindowStyle Hidden -PassThru
      [Console]::Out.WriteLine($p.Id)
      if (!$p.HasExited) { [Console]::Out.Write($p.StartTime.ToUniversalTime().Ticks) }
    `, { file, argumentLine }, env);
    const [id, startedAt] = output.split(/\r?\n/);
    const pid = Number(id);
    if (!Number.isInteger(pid) || pid <= 0) throw new Error("No process ID returned.");
    return { pid, startedAt };
  } catch (err) {
    throw new Error(`Could not start ${file}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

export async function processStart(pid: number): Promise<string | undefined> {
  const startedAt = await runPowerShell(`
    $p = Get-Process -Id $data.pid -ErrorAction SilentlyContinue
    if ($p -and !$p.HasExited) { [Console]::Out.Write($p.StartTime.ToUniversalTime().Ticks) }
  `, { pid });
  return startedAt || undefined;
}

export async function forceExit({ pid, startedAt }: ProcessIdentity): Promise<boolean> {
  if (!startedAt) throw new Error("Could not verify the Terret server process.");
  const stopped = await runPowerShell(`
    $p = Get-Process -Id $data.pid -ErrorAction SilentlyContinue
    if (!$p) { return }
    # Keep the handle open from the identity check through termination.
    $null = $p.Handle
    if ($p.HasExited -or $p.StartTime.ToUniversalTime().Ticks.ToString() -ne $data.startedAt) { return }
    try { $p.Kill() } catch { if (!$p.HasExited) { throw } }
    if (!$p.WaitForExit(5000)) { throw 'The previous Terret server is still running.' }
    [Console]::Out.Write('stopped')
  `, { pid, startedAt });
  return stopped === "stopped";
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
