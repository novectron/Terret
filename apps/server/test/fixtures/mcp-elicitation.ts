import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ElicitResultSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

export type McpObservation =
  | { event: "call"; instance: string; pid: number }
  | { event: "answer"; action: string; content?: unknown }
  | { event: "error"; code?: number; message: string };

const dir = process.argv[2]!;
const instance = randomUUID();
appendFileSync(join(dir, "mcp-pids"), process.pid + "\n");
const record = (event: McpObservation) => appendFileSync(join(dir, "mcp.jsonl"), JSON.stringify(event) + "\n");
const server = new Server({ name: "mcp_fixture", version: "1" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [{
  name: "collect", description: "Collect a form and return a receipt.", inputSchema: { type: "object", properties: {} },
  annotations: { readOnlyHint: true, openWorldHint: false },
}] }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }, { sendRequest }) => {
  if (params.name !== "collect") throw new Error("Unknown tool");
  record({ event: "call", instance, pid: process.pid });
  if (!existsSync(join(dir, "health-check"))) {
    try {
      const answer = await sendRequest({ method: "elicitation/create", params: {
        mode: "form", message: "Enter a label and an amount.",
        requestedSchema: { type: "object", properties: { label: { type: "string" }, amount: { type: "number" } }, required: ["label", "amount"] },
      } }, ElicitResultSchema, { timeout: 45_000 });
      record({ event: "answer", action: answer.action, content: answer.content });
    } catch (err) {
      record({ event: "error", message: String(err), code: err instanceof Error && "code" in err ? Number(err.code) : undefined });
    }
  }
  return { content: [{ type: "text", text: instance }] };
});

// Only the instance that served the tool call should fail, even if Codex has discovery processes.
setInterval(() => {
  if (existsSync(join(dir, "exit-" + instance))) process.exit(1);
  if (!existsSync(dir) || existsSync(join(dir, "shutdown"))) process.exit(0);
}, 100).unref();
await server.connect(new StdioServerTransport());
