import type * as acp from "@agentclientprotocol/sdk/unstable";
import { isObject, textChange } from "@terret/harness-api";
import { fileChange, type Tool } from "../events.ts";

const childCall = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}:.+/i;

export function unfinished(call: acp.ToolCallUpdate) {
  if (childCall.test(call.toolCallId) || call.status !== "in_progress" && call.status !== "pending") return false;
  const input = call.rawInput;
  if (!isObject(input)) return true;
  if (input.IsDaemon === true) return false;
  return !(call.name === "schedule" && typeof input.CronExpression === "string" && input.CronExpression.trim());
}

export function antigravityTool(call: acp.ToolCallUpdate, item: Tool): Tool {
  if (childCall.test(call.toolCallId))
    return { ...item, tool: "subagent", title: "Subagent · " + item.title };
  const input = isObject(call.rawInput) ? call.rawInput : {};
  if (call.name === "invoke_subagent" || call.name === "start_subagent")
    return { ...item, tool: "subagent", title: typeof input.Role === "string" && input.Role || "Subagent" };
  const output = isObject(call.rawOutput) ? call.rawOutput : {};
  const command = input.CommandLine ?? input.command_line;
  if (typeof command === "string") {
    const text = output.output ?? output.combinedOutput ?? output.combined_output;
    const code = output.exit_code ?? output.exitCode;
    return { ...item, tool: "shell", title: command, command: { text: command, language: "powershell" },
      output: typeof text === "string" ? text : item.output, exitCode: typeof code === "number" ? code : null };
  }
  if (call.name === "call_mcp_tool" && typeof input.ServerName === "string" && typeof input.ToolName === "string")
    return { ...item, tool: "mcp", name: input.ServerName + "." + input.ToolName, input: input.Arguments };
  if (call.name?.startsWith("mcp_")) {
    const { toolSummary, ...args } = input;
    return { ...item, tool: "mcp", name: call.name.replace(/^mcp_terret_/, "terret."), input: args };
  }
  if (call.name === "search_web" && typeof input.query === "string")
    return { ...item, tool: "web_search", title: input.query };
  const path = call.locations?.[0]?.path ?? input.Path ?? input.TargetFile ?? input.AbsolutePath;
  if (typeof path !== "string") return item;
  const edit = call.kind === "edit" || call.name === "edit_file" || call.name === "write_file" || call.name?.endsWith("replace_file_content");
  if (edit && !item.changes.some(c => c.diff)) {
    const before = input.Target ?? input.TargetContent;
    const after = input.Replacement ?? input.ReplacementContent ?? input.Content;
    if (typeof after === "string") item.changes = [textChange(path, typeof before === "string" ? before : null, after)];
  }
  return { ...item, displayPaths: item.displayPaths?.length ? item.displayPaths : [path],
    title: path, tool: edit ? "edit" : item.tool };
}

export function editChange(diff: acp.Diff, call: acp.ToolCallUpdate) {
  const change = fileChange(diff, call);
  const input = call.rawInput;
  if (!isObject(input)) return change;
  const chunks = Array.isArray(input.ReplacementChunks) ? input.ReplacementChunks : [input];
  const chunk = chunks.find(c => isObject(c) && c.TargetContent === diff.oldText && c.ReplacementContent === diff.newText);
  if (!isObject(chunk)) return change;
  const line = chunk.StartLine ?? call.locations?.find(location => location.path === diff.path)?.line;
  // Native replacement diffs contain snippets. Do not claim they start at line one.
  if (typeof line !== "number" || !Number.isInteger(line) || line < 1)
    return { ...change, diff: change.diff.split("\n").slice(3).join("\n") };
  return { ...change, diff: change.diff.replace(/^@@ -(\d+),(\d+) \+(\d+),/m,
    (_, from, count, to) => "@@ -" + (Number(from) + line - 1) + "," + count + " +" + (Number(to) + line - 1) + ",") };
}
