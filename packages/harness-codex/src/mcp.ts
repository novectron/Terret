import { isObject } from "@terret/harness-api";
import { type McpDetails, type McpServer } from "@terret/protocol";
import type { ConfigReadResponse, McpServerConnectionStatus, McpServerStatusUpdatedNotification,
  ListMcpServerStatusParams } from "./generated/protocol.ts";
import { type CodexRpc } from "./rpc.ts";
import { collectPages, cursorPages } from "@terret/harness-api";

const statuses: Record<McpServerConnectionStatus, McpServer["status"]> = {
  notStarted: "pending", starting: "pending", connected: "connected", authenticationRequired: "needs-auth",
  failed: "failed", cancelled: "failed", disabled: "disabled",
};

export function readMcpDefaults({ config }: ConfigReadResponse) {
  const servers = config.mcp_servers;
  if (servers == null) return new Map<string, boolean>();
  if (!isObject(servers)) throw new Error("Codex reported an invalid MCP configuration.");
  return new Map(Object.entries(servers).flatMap(([name, server]) => isObject(server) ? [[name, server.enabled !== false] as const] : []));
}

export function mcpOverrides(choices: Record<string, boolean>, defaults?: Map<string, boolean>) {
  const overrides = Object.entries(choices).filter(([name]) => /^[\w-]+$/.test(name) && defaults?.has(name));
  if (overrides.length) return Object.fromEntries(overrides.map(([name, enabled]) => ["mcp_servers." + name + ".enabled", enabled]));
}

function resource(name: string, uri: string, description?: string | null, template?: true) {
  if (!uri || name.includes(uri) || /[a-z][\w+.-]*:\/\//i.test(name)) return [];
  return [{ name, description: description?.replaceAll(uri, "[hidden]"), template }];
}

function statusPages(rpc: CodexRpc, params: ListMcpServerStatusParams) {
  const signal = AbortSignal.timeout(5000);
  return cursorPages(cursor => rpc.call("mcpServerStatus/list", { ...params, cursor }, signal));
}

/** Startup notifications belong to the app-server process that produced them. */
export class CodexMcp {
  private startup = new Map<string, McpServerStatusUpdatedNotification>();

  async status(rpc: CodexRpc, threadId: string): Promise<McpServer[]> {
    const data = await collectPages(statusPages(rpc, { threadId, detail: "toolsAndAuthOnly" }));
    return data.map(s => {
      const event = this.startup.get(s.name);
      const update = event?.threadId && event.threadId !== threadId ? undefined : event;
      let status = (s.runtimeStatus && statuses[s.runtimeStatus]) ?? "unknown";
      if (status === "unknown" || status === "pending") {
        if (update?.status === "starting") status = "pending";
        if (update?.status === "ready") status = "connected";
        if (update?.status === "failed" || update?.status === "cancelled") status = "failed";
      }
      if (status === "failed" && update?.failureReason === "reauthenticationRequired") status = "needs-auth";
      if (status !== "disabled" && status !== "failed" && s.authStatus === "notLoggedIn") status = "needs-auth";
      return {
        // A thread-level mcp_servers override addresses a configured server by its bare key.
        enabled: !s.pluginId && !s.environmentId && /^[\w-]+$/.test(s.name) ? status !== "disabled" : undefined,
        name: s.name, status, detail: (status === "failed" && update?.error) || s.toolsError || null,
        tools: Object.keys(s.tools ?? {}).length, canSignIn: status === "needs-auth" || s.authStatus === "notLoggedIn",
        reconnect: "all",
      };
    });
  }

  async details(rpc: CodexRpc, threadId: string, name: string): Promise<McpDetails> {
    const data = await collectPages(statusPages(rpc, { threadId, serverName: name, detail: "full" }));
    const server = data.find(row => row.name === name);
    if (!server) throw new Error("This MCP server is unavailable.");
    return {
      tools: Object.entries(server.tools ?? {}).map(([name, tool]) => ({ name, description: tool?.description ?? undefined })),
      // A model can find the resource again by server and name. URIs may carry credentials.
      resources: [
        ...(server.resources ?? []).flatMap(item => resource(item.name, item.uri, item.description)),
        ...(server.resourceTemplates ?? []).flatMap(item => resource(item.name, item.uriTemplate, item.description, true)),
      ],
    };
  }

  updated(event: McpServerStatusUpdatedNotification) {
    this.startup.set(event.name, event);
  }

  async reload(rpc: CodexRpc) {
    await rpc.call("config/mcpServer/reload");
  }
}
