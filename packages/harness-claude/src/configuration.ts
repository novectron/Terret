import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { McpBrowserUrl, safeMcpEndpoint, type McpChange, type McpChangeResult, type McpInventory, type NativeScope } from "@terret/protocol";
import { checkVersion, editSettingsFileValues, isObject, readSettingsFile } from "@terret/harness-api";

export function claudeCommand({ pathToClaudeCodeExecutable, executableArgs = [] }: { pathToClaudeCodeExecutable: string; executableArgs?: string[] }, cwd: string, plugin = false) {
  return (args: string[], input?: string) => new Promise<string>((resolve, reject) => {
    const inspectPlugin = plugin && input === undefined;
    const child = execFile(pathToClaudeCodeExecutable, [...executableArgs, ...args], {
      cwd, windowsHide: true, timeout: inspectPlugin ? 120_000 : 60_000, encoding: "utf8",
      maxBuffer: (inspectPlugin ? 32 : 16) * 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (err) reject(inspectPlugin ? err : new Error("Claude Code could not complete this configuration command."));
      else resolve(stdout.trim() || stderr.trim());
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}
export type ClaudeCommand = ReturnType<typeof claudeCommand>;

export function claudeConfigPaths(home = homedir(), env: NodeJS.ProcessEnv = process.env) {
  const root = env.CLAUDE_CONFIG_DIR;
  return { settingsDir: root || join(home, ".claude"), mcpFile: join(root || home, ".claude.json") };
}

function mcpFile(scope: NativeScope, project?: string) {
  if (scope !== "user" && !project) throw new Error("Choose a project for this scope.");
  if (scope === "project") return { file: join(project!, ".mcp.json"), path: ["mcpServers"] };
  const { mcpFile: file } = claudeConfigPaths();
  if (scope === "user") return { file, path: ["mcpServers"] };
  const unixPath = project!.replaceAll("\\", "/");
  const { data } = readSettingsFile(file);
  const key = isObject(data.projects) && Object.keys(data.projects).find(key => key.replaceAll("\\", "/").toLowerCase() === unixPath.toLowerCase());
  return { file, path: ["projects", key || unixPath, "mcpServers"] };
}

function readScope(scope: NativeScope, project?: string) {
  const target = mcpFile(scope, project);
  const { data, version } = readSettingsFile(target.file);
  const item = target.path.reduce<unknown>((parent, key) => isObject(parent) && Object.hasOwn(parent, key) ? parent[key] : undefined, data);
  if (item !== undefined && !isObject(item)) throw new Error("Expected MCP servers to be an object.");
  return { ...target, version, servers: item ?? {} };
}

export async function claudeMcpConfig(run: ClaudeCommand, project?: string): Promise<McpInventory> {
  const scopes: NativeScope[] = project ? ["user", "project", "local"] : ["user"];
  const help = await run(["mcp", "add", "--help"]).catch(() => "");
  return { scopes, web: /--web\b/.test(help), rows: scopes.flatMap(scope => {
    const { servers, version } = readScope(scope, project);
    return Object.entries(servers).flatMap(([name, entry]) => isObject(entry) ? [{
      name, scope, version, editable: /^[\w-]+$/.test(name), transport: typeof entry.type === "string" ? entry.type : "stdio",
      endpoint: safeMcpEndpoint(entry.url),
      credentialsSet: !!(entry.headers || entry.env || entry.oauth || typeof entry.url === "string" &&
        (/[?#@]/.test(entry.url) || entry.url.includes("$"))),
    }] : []);
  }) };
}

export async function changeClaudeMcp(run: ClaudeCommand, change: McpChange, project?: string): Promise<McpChangeResult> {
  if (change.action === "web") {
    const output = await run(["mcp", "add", "--web", "--", change.name, change.url]);
    const url = output.match(/https:\/\/claude\.ai\/[^\s<>"']+/g)?.map(value => McpBrowserUrl.safeParse(value).data).find(Boolean);
    return { message: url ? "Finish connecting in the browser, then restart the session." : "Check Claude’s connectors after restarting the session.", url };
  }
  const { name, scope, version } = change;
  const current = readScope(scope, project);
  const exists = Object.hasOwn(current.servers, name);
  if (version) checkVersion(current.version, version);
  if (change.action === "remove") {
    if (!exists) throw new Error("This MCP server is no longer in this scope.");
    editSettingsFileValues(current.file, change.version, [{ path: [...current.path, name], value: undefined }]);
  } else {
    const transport = change.transport;
    if (transport.type === "stdio" && transport.command && /[\r\n\0]/.test(transport.command)) throw new Error("Use one executable path.");
    if (!version) {
      if (exists) throw new Error("Choose Edit to change an existing server.");
      if (transport.type === "stdio" ? !transport.command : !transport.url) throw new Error("Enter an executable or endpoint.");
      // The CLI opens this scope itself when adding a new entry.
      await run(["mcp", "add", "--scope", scope, "--transport", transport.type, "--", name,
        ...(transport.type === "stdio" ? [transport.command!, ...(transport.args ?? [])] : [transport.url!])]);
    } else {
      const entry = current.servers[name];
      if (!isObject(entry) || (entry.type ?? "stdio") !== transport.type)
        throw new Error("Choose the current transport to edit this server.");
      // The native add command refuses replacement. Preserve the rest of the server definition.
      const fields: Record<string, unknown> = Object.fromEntries(Object.entries(transport)
        .filter(([key, value]) => key !== "type" && value !== undefined));
      if (transport.type === "stdio" && transport.command !== undefined && transport.command !== entry.command) {
        fields.args = transport.args;
        fields.env = undefined;
      } else if (transport.type !== "stdio" && transport.url !== undefined && transport.url !== entry.url) {
        for (const key of ["headers", "headersHelper", "oauth", "oauthClientId", "oauthClientSecret", "bearerToken", "bearerTokenEnvVar"])
          fields[key] = undefined;
      }
      editSettingsFileValues(current.file, current.version, Object.entries(fields).map(([key, value]) => ({ path: [...current.path, name, key], value })));
    }
  }
  return { message: "Saved. Restart the session to apply." };
}
