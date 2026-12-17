import { dirname } from "node:path";
import { wingetRoute, type SetupTool, type UpdateRoute } from "@terret/harness-api";
import type { CodexLaunch } from "./resolve.ts";

const npmSource = (executable: string) => ({ kind: "npm", executable, package: "@openai/codex", tag: "latest" } as const);

export async function npmInstall(tool: SetupTool) {
  const [node, npm] = await Promise.all([tool("node"), tool("npm")]);
  return node && npm ? [npm, "install", "-g", "@openai/codex"] : undefined;
}

export async function codexUpdate(launch: CodexLaunch, tool: SetupTool,
  help: () => Promise<string | null>, instructions: string): Promise<UpdateRoute> {
  if (/[\\/]OpenAI\.Codex_[^\\/]+[\\/]app[\\/]resources[\\/]codex\.exe$/i.test(launch.file))
    return { route: "manual", action: { hint: "Update the Codex desktop app to update its bundled CLI.",
      updateUrl: "https://developers.openai.com/codex/app/windows/" } };
  if (!launch.env.CODEX_MANAGED_BY_NPM) {
    const winget = await wingetRoute(launch.file, "OpenAI.Codex", "codex", tool, instructions);
    if (winget) return winget;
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
