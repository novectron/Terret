import type { McpServerStatus, Query } from "@anthropic-ai/claude-agent-sdk";
import { McpServer } from "@terret/protocol";

export type McpQuery = Pick<Query, "mcpServerStatus" | "reconnectMcpServer">;

export async function mcpDetails(q: McpQuery, name: string) {
  const server = (await q.mcpServerStatus()).find(row => row.name === name);
  if (!server) throw new Error("This MCP server is unavailable.");
  return { tools: (server.tools ?? []).map(({ name, description }) => ({ name, description })) };
}

export function mcpServer(server: McpServerStatus): McpServer {
  return {
    name: server.name, scope: server.scope ?? server.source, status: McpServer.shape.status.safeParse(server.status).data ?? "unknown",
    detail: (server.error === "Authorization expired" ? server.error : server.error ? "Claude Code reported a connection error." : null), tools: server.tools?.length ?? null,
    canSignIn: server.status === "needs-auth",
    enabled: server.status !== "disabled" && server.source !== "sdk" ? true : undefined,
    reconnect: "server",
  };
}
