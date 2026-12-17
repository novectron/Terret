import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk/core";
import type { ToolDefinition } from "@terret/harness-api";

function invocationId(extra: unknown): string | undefined {
  if (!extra || typeof extra !== "object") return undefined;
  const record = extra as { _meta?: unknown; toolUseId?: unknown };
  if (record._meta && typeof record._meta === "object") {
    const meta = record._meta as Record<string, unknown>;
    for (const key of ["claudecode/toolUseId", "toolUseId"] as const) {
      const value = meta[key];
      if (typeof value === "string" && value.length > 0) return value;
    }
  }
  return typeof record.toolUseId === "string" && record.toolUseId.length > 0 ? record.toolUseId : undefined;
}

export function sdkToolServer(name: string, definitions: ToolDefinition[]) {
  const server = createSdkMcpServer({ name, tools: definitions.filter(definition => !definition.strict).map(definition => tool(
    definition.name, definition.description, definition.schema.shape,
    async (args, extra) => definition.invoke(args, { invocationId: invocationId(extra) }), { alwaysLoad: definition.eager },
  )) });
  for (const definition of definitions) if (definition.strict) {
    server.instance.registerTool(definition.name, { description: definition.description, inputSchema: definition.schema,
      ...(definition.eager && { _meta: { "anthropic/alwaysLoad": true } }) },
      (args, extra) => definition.invoke(args, { invocationId: invocationId(extra) }));
  }
  return server;
}
