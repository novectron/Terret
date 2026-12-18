import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { jsonMcp, scopedFile, type McpFile } from "@terret/harness-api";

function files(root: string, scope: McpFile["scope"]) {
  const paths = (scope === "project" ? [root, join(root, ".opencode")] : [root])
    .flatMap(dir => ["opencode.jsonc", "opencode.json"].map(name => scopedFile(root, join(dir, name))));
  const existing = paths.filter(file => existsSync(file));
  return (existing.length ? existing : [paths[0]!]).map(file => ({ file, scope }));
}

export function openCodeMcp(home = homedir()) {
  return jsonMcp({
    path: ["mcp", "servers"],
    files: project => [...files(join(home, ".config", "opencode"), "user"), ...project ? files(project, "project") : []],
    kind: e => e.type === "remote" && typeof e.url === "string" ? "http" :
      e.type === "local" && Array.isArray(e.command) && e.command.length && e.command.every(v => typeof v === "string") ? "stdio" : undefined,
    url: () => "url",
    remote: (key, url) => ({ type: "remote", ...url && { [key]: url } }),
    local(command, args, existing) {
      const old = Array.isArray(existing?.command) ? existing.command : [];
      return { type: "local", command: [command ?? old[0], ...args ?? old.slice(1)] };
    },
  });
}
