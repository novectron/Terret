import { homedir } from "node:os";
import { join } from "node:path";
import { isObject, wingetRoute, type SetupTool, type UpdateRoute } from "@terret/harness-api";
import { folderKey } from "@terret/platform";

const v2 = /^2\.\d+\.\d+$/;

function cliRelease(value: unknown) {
  if (!isObject(value) || value.active !== true || value.channel !== "latest" || value.name !== "cli" ||
      value.distribution !== "npm" || !isObject(value.metadata) || value.metadata.package !== "@opencode/cli") return;
  if (typeof value.version === "string" && v2.test(value.version)) return value.version;
}

export async function openCodeUpdate(path: string, version: string | null, tool: SetupTool): Promise<UpdateRoute> {
  const action = { command: ["opencode", "upgrade"], executablePolicy: "configured-cli" as const,
    restartNote: "Restart the OpenCode server to use the updated version in existing sessions." };
  const winget = await wingetRoute(path, "Anomaly.OpenCode", "opencode", tool);
  if (winget) return { ...winget, action };
  const npm = /[\\/]node_modules[\\/]@opencode[\\/]cli[\\/]bin[\\/]opencode\.exe$/i.test(path);
  const script = folderKey(path) === folderKey(join(homedir(), ".opencode", "bin", "opencode.exe"));
  // The v2 installer and npm package share the CLI feed. WinGet follows its own manifest.
  const source = (npm || script) && v2.test(version ?? "")
    ? { kind: "json" as const, url: "https://opencode.ai/update/api/latest/cli/npm", parse: cliRelease } : undefined;
  return { route: npm ? "npm" : "self", source, action };
}
