import { jsonMcp, type McpFile } from "@terret/harness-api";

export function acpMcp(files: (project?: string) => McpFile[], remoteKey = "url") {
  return jsonMcp({
    files, path: ["mcpServers"],
    kind: e => typeof e.command === "string" && !e.url && !e.serverUrl && (e.args === undefined ||
      Array.isArray(e.args) && e.args.every(v => typeof v === "string")) ? "stdio" :
      !e.command && (typeof e.url === "string" || remoteKey === "serverUrl" && typeof e.serverUrl === "string") ? "http" : undefined,
    url: e => typeof e.url === "string" ? "url" : remoteKey,
    remote: (key, url) => url ? { [key]: url } : {},
    local: (command, args) => ({ ...command && { command }, ...args && { args } }),
  });
}
