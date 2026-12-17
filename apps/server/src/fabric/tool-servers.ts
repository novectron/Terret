import { mapToolCall, renderToolResult, teamTools, type TeamToolName, type ToolResult } from "@terret/acf-agent";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { z } from "zod";

import type { TeamToolContribution } from "../session-mcp.ts";
import type { TaskFolderTurns } from "./task-folder-turns.ts";
import type { LiveTeam } from "./live-team.ts";
import type { TeamTurns } from "./team-turns.ts";
import type { TeamWork } from "./team-work.ts";
import type { WorktreeAlerts } from "./worktree-alerts.ts";

const mcpResult = (result: ToolResult) => ({ content: [{ type: "text" as const, text: result.content }], isError: result.isError });

export type MemberTools = {
  call(name: TeamToolName, args: unknown, invocationId?: string): ToolResult | Promise<ToolResult>;
  shared(): boolean;
  current(): boolean;
};

type TeamToolContext = {
  team: LiveTeam; id: string; turns: TeamTurns; work: TeamWork; folderTurns: TaskFolderTurns;
  alerts: WorktreeAlerts;
};

export function teamToolCall({ team, id, turns, work, folderTurns, alerts }: TeamToolContext): MemberTools["call"] {
  return async (tool, args, invocationId) => {
    const options = turns.options(team, id, invocationId);
    const turn = options.turnId;
    const mapped = mapToolCall(tool, args, options.turnThreads, options.threadlessStart);
    if ("error" in mapped) return renderToolResult({ ok: false, error: mapped.error });
    const intercepted = ["claim", "submit", "work.diff", "work.checkout"].includes(mapped.op);
    const call = () => intercepted ? work.call(team, id, mapped, options) :
      team.dispatch({ actor: { kind: "agent", id }, op: mapped.op, args: mapped.args, key: options.key });
    if (turn && (tool === "submit" || tool === "my_status")) {
      const files = Array.isArray(mapped.args.files) ? mapped.args.files.filter((f): f is string => typeof f === "string" && !!f) : undefined;
      await folderTurns.check(id, turn, files);
    }
    // Assignments, releases and rulings share the order of any snapshot already being prepared.
    let result: ToolResult;
    try {
      const serialized = intercepted || tool === "release" || tool === "raise" || tool === "vote";
      result = renderToolResult(serialized ? await work.run(team, call) : await call());
    } catch (err) {
      return renderToolResult({ ok: false, error: { code: "work_unavailable", message: err instanceof Error ? err.message : String(err) } });
    }
    if (tool === "claim" && turn && folderTurns.cwd(id, turn)) await folderTurns.ready(id, turn);
    const warning = alerts.warning(team.id, id);
    if (warning) result.content += "\n" + warning;
    return result;
  };
}

// Both MCP implementations take a Zod shape. Derive each field from the agent catalog.
const validators = new AjvJsonSchemaValidator();
const catalog = teamTools.map(({ name, description, inputSchema }) => {
  const shape: z.ZodRawShape = Object.fromEntries(Object.entries(inputSchema.properties).map(([field, json]) => {
    const schema = z.fromJSONSchema(json);
    // A missing body is refused by MCP before the kernel can return its kind-specific hint.
    if (name === "raise" && field === "body" && typeof json.description === "string") {
      return [field, schema.nonoptional(json.description).describe(json.description)];
    }
    return [field, inputSchema.required.includes(field) ? schema : schema.optional()];
  }));
  // MCP validates the fields. Only conditional requirements span multiple fields.
  const { properties: _fields, required: _required, additionalProperties: _extra, type, ...conditions } = inputSchema;
  const schema = z.strictObject(shape);
  if (Object.keys(conditions).length) {
    const check = validators.getValidator({ type, ...conditions });
    return { name, description, schema: schema.superRefine((args, ctx) => {
      const result = check(args);
      if (!result.valid) ctx.addIssue({ code: "custom", message: result.errorMessage });
    }).meta(inputSchema) };
  }
  return { name, description, schema: schema.meta(inputSchema) };
});

export function teamToolContribution(member: MemberTools): TeamToolContribution {
  return {
    shared: () => member.shared(),
    current: () => member.current(),
    tools: isCurrent => catalog.map(tool => ({
      name: tool.name,
      description: tool.description,
      schema: tool.schema,
      strict: true,
      eager: tool.name === "send_message" || tool.name === "my_status",
      invoke: async (args, context) => isCurrent()
        ? mcpResult(await member.call(tool.name, args, context?.invocationId))
        : mcpResult({ content: "This team membership has ended.", isError: true }),
    })),
  };
}
