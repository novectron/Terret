import { spawn } from "node:child_process";
import { refreshedPath, terminalEnvironment, toPowerShell, windowsPowerShell } from "@terret/platform";
import { windowsArgument } from "./terminal-processes.ts";

const encode = (script: string) => Buffer.from(script, "utf16le").toString("base64");
const literal = (value: string) => "'" + value.replace(/['\u2018-\u201b]/g, "$&$&") + "'";

export async function openNativeConsole(cwd: string, command: string[], note?: string) {
  const [program, ...args] = command;
  const powershell = windowsPowerShell();
  const useShell = note || !/\.exe$/i.test(program!);
  const executable = useShell ? powershell : program!;
  const launchArgs = useShell ? ["-NoLogo", "-NoProfile", "-EncodedCommand", encode([
    note ? "Write-Host " + literal(note) : "",
    toPowerShell(command),
    "exit $LASTEXITCODE",
  ].join("\n"))] : args;
  const argumentList = launchArgs.length ? " -ArgumentList " + literal(launchArgs.map(windowsArgument).join(" ")) : "";
  // Start-Process gives the CLI its own console without redirecting its streams.
  const script = "$ErrorActionPreference = 'Stop'\n" +
    "$p = Start-Process -FilePath " + literal(executable) + argumentList +
    " -WorkingDirectory " + literal(cwd) + " -WindowStyle Normal -PassThru\n" +
    "$p.WaitForExit()\nexit $p.ExitCode";
  const env = terminalEnvironment(await refreshedPath());
  await new Promise<void>((resolve, reject) => {
    const failure = () => reject(new Error("The CLI did not complete. Check the external terminal and try again."));
    const child = spawn(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encode(script)],
      { cwd, env, windowsHide: true, stdio: "ignore" });
    child.once("error", failure);
    child.once("exit", code => code === 0 ? resolve() : failure());
    child.unref();
  });
}
