import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";

const [log, scenario] = process.argv.slice(2);
const write = message => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const update = (sessionUpdate, fields) => write({ method: "session/update", params: {
  sessionId: "native", update: { sessionUpdate, ...fields },
} });
const select = (id, currentValue, options) => ({
  id, name: id, currentValue, type: "select", options: options.map(value => ({ name: value, value })),
});
let model = "a";
let effort = "low";
let first;
const options = () => [select("model", model, ["a", "b"]),
  select("thought_level", effort, model === "a" ? ["low"] : ["low", "high"])];
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  appendFileSync(log, JSON.stringify({ method, params }) + "\n");
  const reply = result => write({ id, result });
  switch (method) {
    case "initialize": return reply({ protocolVersion: 1, agentCapabilities: {
      loadSession: true, sessionCapabilities: { close: {}, ...(scenario === "subscription" && { options: {} }) },
      ...(scenario === "status" && { auth: { status: {} } }),
      ...(scenario === "team" && { mcpCapabilities: { http: true } }),
      _meta: { antigravity: { systemPrompt: { append: scenario === "append" || scenario === "team" } } },
    } });
    case "auth/status": return reply({ state: "unauthenticated" });
    case "session/options":
    case "session/new":
    case "session/load":
      if (scenario === "auth") return write({ id, error: { code: -32000, message: "Auth required" } });
      if (scenario === "subscription") return write({ id, error: { code: -32603, message: "SUBSCRIPTION_REQUIRED" } });
      reply({ sessionId: "native", configOptions: options(),
        modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }] } });
      return setTimeout(() => update("available_commands_update", {
        availableCommands: [{ name: "compact", description: "Summarize" }, { name: "custom", description: "Skill" }],
      }), 40);
    case "session/set_config_option":
      if (params.configId === "model") model = params.value;
      if (params.configId === "thought_level") effort = params.value;
      return reply({ configOptions: options() });
    case "session/prompt": {
      if (scenario === "expired") return write({ id, error: { code: -32603, message: "Please sign in" } });
      const text = params.prompt[0].text;
      if (text === "wait") {
        first = reply;
        return update("agent_message_chunk", { content: { type: "text", text: "before" } });
      }
      if (text === "steer") {
        const prompts = scenario === "reverse" ? [reply, first] : [first, reply];
        prompts[0]({ stopReason: "end_turn" });
        return setTimeout(() => {
          update("agent_message_chunk", { content: { type: "text", text: "after" } });
          prompts[1]({ stopReason: "end_turn" });
        }, 30);
      }
      if (text === "shell") {
        update("tool_call", { toolCallId: "11111111-1234-5678-9012-123456789abc:child", status: "in_progress", title: "child" });
        update("tool_call", { toolCallId: "run", name: "run_command", title: "Shell", rawInput: { CommandLine: "echo 1" }, status: "in_progress" });
        reply({ stopReason: "end_turn" });
        return setTimeout(() => update("tool_call_update", { toolCallId: "run", status: "completed",
          rawOutput: { output: "1", exit_code: 0 } }), 50);
      }
      update("agent_message_chunk", { content: { type: "text", text } });
      return reply({ stopReason: "end_turn" });
    }
    default: return reply({});
  }
});
