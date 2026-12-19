import { scopedFile, readVersionedText } from "@terret/harness-api";
import { canEditProjectTable, editProjectConfig } from "./project-config.ts";
import { dirname, join } from "node:path";
import { Preset, safeMcpEndpoint, type PresetChange, type PresetInventory, type McpChange, type McpChangeResult, type McpInventory } from "@terret/protocol";
import { readCodexConfig, writableUserLayer } from "./codex-config.ts";
import { writeUserValue } from "./native-settings.ts";
import type { CodexRpc } from "./rpc.ts";

const record = (item: unknown): Record<string, unknown> => item && typeof item === "object" && !Array.isArray(item)
  ? item as Record<string, unknown> : {};

async function layers(rpc: CodexRpc, cwd?: string) {
  return (await readCodexConfig(rpc, cwd, { layers: true })).layers;
}

const httpCredentials = ["bearer_token_env_var", "http_headers", "env_http_headers", "oauth_client_id",
  "oauth_client_secret", "oauth_client_secret_env_var", "oauth_resource", "oauth_scopes"] as const;

function mcpFields(transport: Extract<McpChange, { action: "save" }>["transport"], entry: Record<string, unknown>) {
  const fields: Record<string, string | string[] | undefined> = {};
  if (transport.type === "stdio") {
    if (transport.command !== undefined) fields.command = transport.command;
    if (transport.args !== undefined) fields.args = transport.args;
    if (transport.command !== undefined && transport.command !== entry.command) {
      for (const key of ["args", "env", "env_vars"] as const)
        if (Object.hasOwn(entry, key) && !Object.hasOwn(fields, key)) fields[key] = undefined;
    }
  } else if (transport.url !== undefined && transport.url !== entry.url) {
    fields.url = transport.url;
    for (const key of httpCredentials) if (Object.hasOwn(entry, key)) fields[key] = undefined;
  }
  return fields;
}

export async function codexMcpConfig(rpc: CodexRpc, cwd?: string): Promise<McpInventory> {
  const config = (await layers(rpc, cwd)).map(layer => {
    const projectFile = layer.name.type === "project" && !layer.disabledReason ? join(layer.name.dotCodexFolder, "config.toml") : undefined;
    return { layer, projectFile, snapshot: projectFile ? readVersionedText(projectFile) : undefined };
  });
  const project = config.some(({ snapshot }) => snapshot && canEditProjectTable(snapshot.source, "mcp_servers", false));
  const targets = config.flatMap(({ projectFile, snapshot }) => projectFile && snapshot && canEditProjectTable(snapshot.source, "mcp_servers", false)
    ? [{ scope: "project" as const, file: projectFile }] : []);
  return { ...targets.length > 1 && { addTargets: targets }, scopes: project ? ["user", "project"] : ["user"], rows: config.flatMap(({ layer, projectFile, snapshot }) => {
    const writable = !!projectFile || layer.name.type === "user" && !layer.name.profile && !layer.disabledReason;
    const version = snapshot?.version ?? layer.version;
    return Object.entries(record(record(layer.config).mcp_servers)).map(([name, value]) => {
      const entry = record(value);
      const http = typeof entry.url === "string";
      const editable = writable && /^[\w-]+$/.test(name) && (!snapshot ||
        canEditProjectTable(snapshot.source, "mcp_servers." + name, true, http ? ["url"] : ["command", "args"]));
      return {
        name, scope: layer.name.type, transport: http ? "http" : "stdio",
        endpoint: safeMcpEndpoint(entry.url), version: editable ? version : undefined,
        editable, file: editable ? undefined : projectFile, layerFile: projectFile,
        credentialsSet: !!(entry.env || entry.env_vars || entry.bearer_token_env_var || entry.http_headers || entry.env_http_headers ||
          entry.oauth_client_secret || typeof entry.url === "string" && /[?#@$]/.test(entry.url)),
      };
    });
  }) };
}

export type CodexCommand = (args: string[], cwd: string) => Promise<string>;

export async function changeCodexMcp(rpc: CodexRpc, run: CodexCommand, change: McpChange, cwd: string): Promise<McpChangeResult> {
  if (change.action === "web" || change.scope === "local") throw new Error("Choose a Codex MCP scope.");
  const config = await layers(rpc, cwd);
  if (change.scope === "project") {
    const projects = config.flatMap(layer => layer.name.type === "project" && !layer.disabledReason
      ? [{ layer, file: join(layer.name.dotCodexFolder, "config.toml") }] : []);
    const candidates = change.version ? projects : projects.filter(({ file }) =>
      canEditProjectTable(readVersionedText(file).source, "mcp_servers", false));
    const target = change.layerFile ? candidates.find(entry => entry.file === change.layerFile)
      : !change.version && candidates.length === 1 ? candidates[0] : undefined;
    const layer = target?.layer;
    if (!layer || layer.name.type !== "project") throw new Error("Codex did not report a trusted project configuration.");
    const file = join(layer.name.dotCodexFolder, "config.toml");
    const servers = record(record(layer.config).mcp_servers);
    const exists = Object.hasOwn(servers, change.name);
    if (exists !== !!change.version) throw new Error("The server changed. Refresh the configuration.");
    const entry = record(servers[change.name]);
    const version = change.version ?? readVersionedText(file).version;
    const table = "mcp_servers." + change.name;
    if (change.action === "remove") editProjectConfig(file, version, table, null, true);
    else {
      const transport = change.transport;
      if (transport.type === "sse") throw new Error("Choose streamable HTTP or a local command.");
      if (exists && (typeof entry.url === "string") !== (transport.type === "http"))
        throw new Error("Choose the current transport to edit this server.");
      if (!exists && (transport.type === "stdio" ? !transport.command : !transport.url)) throw new Error("Enter an executable or endpoint.");
      editProjectConfig(file, version, table, mcpFields(transport, entry), exists);
    }
    return { message: "Saved. Restart the session to apply." };
  }
  const user = writableUserLayer(config);
  if (!user || user.name.type !== "user") throw new Error("The user configuration is unavailable.");
  scopedFile(dirname(user.name.file), user.name.file);
  const servers = record(record(user.config).mcp_servers);
  const entry = record(servers[change.name]);
  const exists = Object.hasOwn(servers, change.name);
  if (change.version !== undefined && (change.version !== user.version || !exists))
    throw new Error("The MCP server changed. Refresh the configuration.");
  const keyPath = "mcp_servers." + JSON.stringify(change.name);
  if (change.action === "remove") await writeUserValue(rpc, { filePath: user.name.file, expectedVersion: change.version,
    keyPath, value: null, mergeStrategy: "replace" });
  else {
    const { transport } = change;
    if (transport.type === "sse") throw new Error("Choose streamable HTTP or a local command.");
    if (!change.version) {
      if (exists) throw new Error("Choose Edit to change an existing server.");
      if (transport.type === "stdio" ? !transport.command : !transport.url) throw new Error("Enter an executable or endpoint.");
      await run(transport.type === "stdio" ? ["mcp", "add", change.name, "--", transport.command!, ...(transport.args ?? [])]
        : ["mcp", "add", "--url", transport.url!, "--", change.name], cwd);
    } else {
      if ((typeof entry.url === "string") !== (transport.type === "http")) throw new Error("Choose the current transport to edit this server.");
      const edits = Object.entries(mcpFields(transport, entry)).map(([key, value]) =>
        ({ keyPath: keyPath + "." + key, value: value ?? null, mergeStrategy: "replace" as const }));
      if (edits.length) {
        const result = await rpc.call("config/batchWrite", { filePath: user.name.file, expectedVersion: user.version, edits });
        if (result.status !== "ok" && result.status !== "okOverridden") throw new Error("Codex did not confirm the write.");
      }
    }
  }
  await rpc.call("config/mcpServer/reload").catch(() => {});
  return { message: "Saved. Restart the session to apply." };
}

async function codexUser(rpc: CodexRpc, cwd?: string) {
  const user = writableUserLayer(await layers(rpc, cwd));
  if (!user || user.name.type !== "user") throw new Error("Codex did not report its writable user configuration.");
  return { filePath: user.name.file, expectedVersion: user.version, config: record(user.config) };
}

export async function codexPresets(rpc: CodexRpc, cwd?: string): Promise<PresetInventory> {
  const user = await codexUser(rpc, cwd);
  const slots = record(record(user.config.tui).quick_dials);
  return { version: user.expectedVersion, presets: Object.entries(slots).flatMap(([key, value]) => {
    const parsed = /^\d$/.test(key) && Preset.safeParse({ ...record(value), slot: Number(key) });
    return parsed && parsed.success ? [parsed.data] : [];
  }).sort((a, b) => (a.slot || 10) - (b.slot || 10)) };
}

export async function changeCodexPreset(rpc: CodexRpc, change: PresetChange, cwd?: string) {
  const { filePath, expectedVersion } = await codexUser(rpc, cwd);
  if (change.version !== expectedVersion) throw new Error("The preset configuration changed. Refresh the list.");
  return writeUserValue(rpc, { filePath, expectedVersion, keyPath: "tui.quick_dials." + JSON.stringify(String(change.slot)),
    value: change.preset, mergeStrategy: "replace" });
}

export async function codexHookFiles(rpc: CodexRpc, cwd: string) {
  const config = await layers(rpc, cwd);
  const user = writableUserLayer(config);
  const project = config.find(layer => layer.name.type === "project" && !layer.disabledReason);
  return {
    config: user?.name.type === "user" ? { filePath: user.name.file, expectedVersion: user.version } : undefined,
    user: user?.name.type === "user" ? join(dirname(user.name.file), "hooks.json") : undefined,
    project: project?.name.type === "project" ? join(project.name.dotCodexFolder, "hooks.json") : undefined,
  };
}
