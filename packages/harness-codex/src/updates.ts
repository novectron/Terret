import { dirname } from "node:path";
import { compareRelease, lookupRelease, type SetupTool, type UpdateRoute } from "@terret/harness-api";
import { setupExecutable } from "@terret/platform";
import type { HarnessProbe, ReleaseCheck } from "@terret/protocol";
import type { CodexLaunch } from "./resolve.ts";

const npmSource = (executable: string) => ({ kind: "npm", executable, package: "@openai/codex", tag: "latest" } as const);

export async function npmInstall(tool: SetupTool) {
  const [node, npm] = await Promise.all([tool("node"), tool("npm")]);
  return node && npm ? [npm, "install", "-g", "@openai/codex"] : undefined;
}

export async function codexUpdate(path: string, launch: CodexLaunch | null | undefined, tool: SetupTool,
  help: () => Promise<string | null>, instructions: string): Promise<UpdateRoute> {
  if (/[\\/]OpenAI\.Codex_[^\\/]+[\\/]app[\\/]resources[\\/]codex\.exe$/i.test(path))
    return { route: "manual", action: { hint: "Update the Codex desktop app to update its bundled CLI.",
      updateUrl: "https://developers.openai.com/codex/app/windows/" } };
  if (!launch || launch.file !== path) return { route: "manual", action: { updateUrl: instructions } };
  if (!launch.env.CODEX_MANAGED_BY_NPM) {
    if (/^\s*update\s+\S/m.test(await help() ?? ""))
      return { route: "self", action: { command: ["codex", "update"], executablePolicy: "configured-cli" } };
    return { route: "manual", action: { hint: "Follow the standalone update instructions for this Codex installation.", updateUrl: instructions } };
  }
  const root = launch.env.CODEX_MANAGED_PACKAGE_ROOT;
  const command = await npmInstall(tool);
  if (!root || !command) return { route: "npm", action: { updateUrl: instructions,
    hint: "Use the Codex install instructions to restore npm or install the standalone CLI." } };
  return { route: "npm", source: npmSource(command[0]!),
    action: { command: [...command, "--prefix", dirname(dirname(dirname(root)))] } };
}

export async function checkForUpdates(probe: HarnessProbe, signal: AbortSignal): Promise<ReleaseCheck> {
  const npm = probe.setup?.updateChannel === "npm" && setupExecutable("npm");
  if (!npm) return { status: "unknown" };
  const version = await lookupRelease(npmSource(npm), signal);
  if (!version) return { status: "unknown" };
  const order = compareRelease(probe.version, version);
  return order === undefined ? { status: "unknown" } : order < 0 ? { status: "available", version } : { status: "current" };
}
