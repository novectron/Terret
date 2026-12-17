import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";

const [scenario, log, literal] = process.argv.slice(2);
const write = data => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n");
const reply = (id, result = {}) => write({ id, result });
const update = (sessionUpdate, data) => write({ method: "session/update",
  params: { sessionId: "native", update: { sessionUpdate, ...data } } });
const chunk = (kind, text) => update(kind + "_chunk", { content: { type: "text", text } });
const choices = (...values) => values.map(value => ({ value, name: value }));
const config = [
  { category: "model", id: "engine", name: "Model", type: "select", currentValue: "a",
    options: [{ group: "g", name: "Group", options: choices("a", "b") }] },
  { category: "thought_level", id: "level", name: "Thought", type: "select", currentValue: "low", options: choices("low") },
  { id: "toggle", name: "Toggle", type: "boolean", currentValue: false },
];
const settings = () => ({ configOptions: config, modes: { currentModeId: "chat",
  availableModes: [{ id: "chat", name: "Chat" }, { id: "work", name: "Work" }] } });
const caps = {
  mcpCapabilities: { http: scenario !== "no-http" }, loadSession: scenario !== "new-only",
  auth: { status: {} }, sessionCapabilities: {
    ...(["fork", "same-id", "new-only", "options"].includes(scenario) && { fork: {} }),
    close: {}, ...(scenario !== "no-delete" && { delete: {} }), ...(scenario === "options" && { options: {} }),
    ...((scenario === "resume" || scenario === "team-resume") && { resume: {} }),
    ...(scenario.startsWith("team") && { systemPrompt: {} }),
  },
};
let current;
let header;
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params, result } = JSON.parse(line);
  if (method) appendFileSync(log, JSON.stringify({ method, params }) + "\n");
  switch (method) {
    case "initialize":
      return reply(id, { protocolVersion: scenario === "invalid" ? 2 : 1,
        authMethods: scenario === "unauthenticated" && params.clientCapabilities.auth?.terminal ?
          [{ id: "user", name: "User" }, { type: "terminal", id: "tui", name: "Interactive", args: ["--login", "x y"], env: { EXAMPLE: "login" } }] : [],
        agentInfo: { name: "fake", version: "1.0" }, agentCapabilities: caps });
    case "auth/status":
      return reply(id, { state: scenario === "unauthenticated" ? scenario : "unknown" });
    case "session/fork": return reply(id, { sessionId: scenario === "same-id" ? params.sessionId : "separate" });
    case "session/new":
    case "session/load":
    case "session/resume":
      if (scenario === "denied") return write({ id, error: { code: -32000, message: "sensitive" } });
      if (method === "session/load") {
        chunk("user_message", "past");
        chunk("agent_message", "past");
      }
      header = params.mcpServers[0]?.headers[0]?.value;
      reply(id, { sessionId: "native", ...settings() });
      return setTimeout(() => update("available_commands_update",
        { availableCommands: [{ name: "late", description: "Late arrival" }] }), 50);
    case "session/options": return reply(id, settings());
    case "session/set_config_option": {
      config.find(c => c.id === params.configId).currentValue = params.value;
      if (params.value === "b") config[1].options = choices("low", "high");
      return reply(id, settings());
    }
    case "session/set_mode":
      update("current_mode_update", { currentModeId: params.modeId });
      return reply(id);
    case "session/prompt": {
      current = id;
      const text = params.prompt[0].text;
      if (text === "die") return process.exit(1);
      if (text === "wait") return;
      if (text === "usd" || text === "credits") {
        for (const amount of [2, 5]) update("usage_update", { used: 10, size: 100,
          cost: { currency: text === "usd" ? "USD" : text, amount } });
        return reply(id, { stopReason: "end_turn" });
      }
      if (text === "edit") {
        update("tool_call", { toolCallId: "tool", kind: "edit", title: "Edit", status: "pending" });
        return write({ id: "request", method: "session/request_permission", params: {
          sessionId: "native", toolCall: { toolCallId: "tool",
            content: [{ type: "diff", path: "f", oldText: "a\nb\n", newText: "a\nc\n" }] },
          options: [{ kind: "allow_once", optionId: "yes", name: "Only this time" },
            { kind: "reject_once", optionId: "stop", name: "No" }],
        } });
      }
      if (text === "permission") return write({ id: "request", method: "session/request_permission", params: {
        sessionId: "native", toolCall: { toolCallId: "tool", title: "Allow this?", rawInput: { header } },
        options: [{ kind: "allow_once", optionId: "yes", name: "Only this time" }],
      } });
      if (text === "error") return write({ id, error: { code: -32603, message: "sensitive" } });
      if (text === "refusal") return reply(id, { stopReason: "refusal" });
      // A title request from Terret's throwaway conversation.
      if (text.startsWith("Generate a thread title")) {
        if (scenario === "title-hangs") return;
        chunk("agent_message", '"Tides and the Moon."');
        return reply(id, { stopReason: "end_turn" });
      }
      chunk("user_message", text);
      chunk("agent_thought", "checking");
      chunk("agent_message", literal);
      chunk("agent_message", process.env.EXAMPLE);
      update("tool_call", { toolCallId: "t", kind: "edit", title: "Edit", rawInput: { file: "f" }, status: "in_progress" });
      update("tool_call_update", { toolCallId: "t", content: [{ type: "diff", path: "f", oldText: "a\nb\n", newText: "a\nc\n" }] });
      for (let i = 0; i < 2; i++) update("tool_call_update", { toolCallId: "t", status: "completed" });
      update("plan", { entries: [{ content: "finish", priority: "high", status: "completed" }] });
      update("usage_update", { used: 20, size: 100 });
      update("available_commands_update", { availableCommands: [] });
      const untitled = ["untitled", "no-delete", "title-hangs", "late-title"].includes(scenario);
      if (!untitled) update("session_info_update", { title: "New title" });
      if (scenario === "late-title") setTimeout(() => update("session_info_update", { title: "Late title" }), 20);
      chunk("agent_message", header ?? "done");
      return reply(id, { stopReason: "end_turn" });
    }
    case "session/cancel":
      if (scenario !== "stuck") setTimeout(() => reply(current, { stopReason: "cancelled" }), 100);
      return;
    case undefined:
      if (result?.outcome?.optionId === "stop") {
        update("tool_call_update", { toolCallId: "tool", status: "failed" });
        return reply(current, { stopReason: "end_turn" });
      }
      if (result?.outcome?.optionId === "yes") reply(current, { stopReason: "end_turn" });
      return;
    default: reply(id);
  }
});
