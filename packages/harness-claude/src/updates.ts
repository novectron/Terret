import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readSettingsFile, type SetupTool, type UpdateRoute } from "@terret/harness-api";
import { folderKey } from "@terret/platform";
import { claudeSettingsFile } from "./settings-files.ts";

function channel(args: string[]) {
  // Overrides and managed settings can supersede the user's channel.
  if (args.some(arg => /^--(?:settings|setting-sources|managed-settings)(?:=|$)/.test(arg))) return;
  const managed = process.env.ProgramFiles && join(process.env.ProgramFiles, "ClaudeCode");
  if (managed && (existsSync(join(managed, "managed-settings.json")) || existsSync(join(managed, "managed-settings.d")))) return;
  try {
    const value = readSettingsFile(claudeSettingsFile("user")).data.autoUpdatesChannel;
    if (value === undefined || value === "latest") return "latest";
    if (value === "stable") return "stable";
  } catch { /* Keep manual updates available when settings cannot be read. */ }
}

export async function claudeUpdate(path: string, args: string[], tool: SetupTool, instructions: string): Promise<UpdateRoute> {
  if (/[\\/]WinGet[\\/]/i.test(path)) {
    const executable = await tool("winget");
    const id = "Anthropic.ClaudeCode";
    return executable ? { route: "winget", source: { kind: "winget", executable, id },
      action: { command: [executable, "upgrade", id] } } :
      { route: "winget", action: { hint: "See the Claude Code install instructions to update this WinGet installation.", updateUrl: instructions } };
  }
  const action = { command: ["claude", "update"], executablePolicy: "configured-cli" as const };
  const tag = channel(args);
  if (/[\\/]node_modules[\\/]@anthropic-ai[\\/]claude-code[\\/]/i.test(path)) {
    const executable = tag && await tool("npm");
    return { route: "npm", action, source: tag && executable ?
      { kind: "npm", executable, package: "@anthropic-ai/claude-code", tag } : undefined };
  }
  const native = folderKey(path) === folderKey(join(homedir(), ".local", "bin", "claude.exe"));
  return { route: "self", action, source: native && tag ?
    { kind: "text", url: "https://downloads.claude.ai/claude-code-releases/" + tag } : undefined };
}
