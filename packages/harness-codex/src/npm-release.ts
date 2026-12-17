import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { compareRelease } from "@terret/harness-api";
import { nativeExecutable, toPowerShell, windowsPowerShell } from "@terret/platform";
import type { HarnessProbe, ReleaseCheck } from "@terret/protocol";

export async function npmRelease(probe: HarnessProbe, signal: AbortSignal): Promise<ReleaseCheck> {
  const npm = probe.setup?.command?.[0];
  if (!npm || probe.setup?.updateChannel !== "npm") return { status: "unknown" };
  const args = ["view", "@openai/codex", "dist-tags.latest", "--json", "--fetch-retries=0"];
  const shim = /\.cmd$/i.test(npm);
  const { stdout } = await promisify(execFile)(shim ? nativeExecutable("pwsh") ?? windowsPowerShell() : npm,
    shim ? ["-NoProfile", "-NonInteractive", "-Command", toPowerShell([npm, ...args]) + "; exit $LASTEXITCODE"] : args,
    { cwd: homedir(), signal, timeout: 18_000, maxBuffer: 16384, windowsHide: true });
  const version = JSON.parse(stdout);
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) return { status: "unknown" };
  const order = compareRelease(probe.version, version);
  return order === undefined ? { status: "unknown" } : order < 0 ? { status: "available", version } : { status: "current" };
}
