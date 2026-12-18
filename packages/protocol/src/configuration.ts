import { z } from "zod";
import { NativeContext, NativeScope } from "./native-settings.ts";

const identifier = z.string().regex(/^[\w-]+$/).max(128);
const version = z.string().min(1).max(2048);
const hookText = z.string().refine(text => text.trim().length > 0, "Enter a value.").max(16000);
const hookOptions = {
  if: hookText.optional(), timeout: z.number().positive().optional(), statusMessage: hookText.optional(),
  once: z.boolean().optional(), onFailure: z.enum(["continue", "block"]).optional(),
};
export const HookDefinition = z.discriminatedUnion("type", [
  z.strictObject({ ...hookOptions, type: z.literal("command"), command: hookText,
    commandWindows: hookText.optional(), shell: z.enum(["bash", "powershell"]).optional(), async: z.boolean().optional(),
    asyncRewake: z.boolean().optional(), additionalContextLimit: z.number().nonnegative().optional() }),
  z.strictObject({ ...hookOptions, type: z.literal("http"), allowedEnvVars: z.array(z.string().regex(/^[a-zA-Z_][\w]*$/)).optional() }),
  z.strictObject({ ...hookOptions, type: z.literal("prompt"), prompt: hookText, model: hookText.optional(), continueOnBlock: z.boolean().optional() }),
  z.strictObject({ ...hookOptions, type: z.literal("agent"), prompt: hookText, model: hookText.optional() }),
  z.strictObject({ ...hookOptions, type: z.literal("mcp_tool"), server: hookText, tool: hookText,
    additionalContextLimit: z.number().nonnegative().optional() }),
]);
export type HookDefinition = z.infer<typeof HookDefinition>;
export const HookRow = z.object({
  id: z.string(), event: z.string(), scope: z.string(), source: z.string(), matcher: z.string().optional(),
  kind: z.string(), summary: z.string(), file: z.string().optional(),
  canShowDetails: z.boolean().optional(),
  nativeReview: z.boolean().optional(),
  enabled: z.boolean(), editable: z.boolean().optional(),
  trust: z.enum(["managed", "trusted", "untrusted", "modified"]).optional(), version,
});
export type HookRow = z.infer<typeof HookRow>;
export const HookOptionDescriptor = z.object({
  key: z.string(),
  label: z.string(),
  format: z.union([z.enum(["text", "multiline", "number", "boolean", "names"]), z.array(z.string())]).optional(),
});
export type HookOptionDescriptor = z.infer<typeof HookOptionDescriptor>;
export const HookTypeDescriptor = z.object({
  type: z.enum(["command", "http", "prompt", "agent", "mcp_tool"]),
  label: z.string(),
  fields: z.array(HookOptionDescriptor),
  options: z.array(HookOptionDescriptor),
  note: z.string().optional(),
});
export type HookTypeDescriptor = z.infer<typeof HookTypeDescriptor>;

const commonHookOptions: readonly HookOptionDescriptor[] = [
  { key: "if", label: "Tool filter" },
  { key: "timeout", label: "Timeout in seconds", format: "number" },
  { key: "statusMessage", label: "Status message" },
  { key: "once", label: "Run once", format: "boolean" },
];
const onFailureOption: HookOptionDescriptor = { key: "onFailure", label: "On failure", format: ["continue", "block"] };
const contextLimitOption: HookOptionDescriptor = { key: "additionalContextLimit", label: "Additional context limit", format: "number" };
const HOOK_TYPE_DESCRIPTORS: Record<HookDefinition["type"], HookTypeDescriptor> = {
  command: {
    type: "command", label: "Command",
    fields: [{ key: "command", label: "Command", format: "multiline" }],
    options: [...commonHookOptions,
      { key: "commandWindows", label: "Windows command" },
      { key: "shell", label: "Shell", format: ["bash", "powershell"] },
      { key: "async", label: "Run asynchronously", format: "boolean" },
      { key: "asyncRewake", label: "Wake on failure", format: "boolean" },
      onFailureOption, contextLimitOption],
  },
  http: {
    type: "http", label: "HTTP",
    fields: [],
    options: [...commonHookOptions,
      { key: "allowedEnvVars", label: "Allowed environment variable names", format: "names" },
      onFailureOption],
    note: "Open the settings file to edit the endpoint or its headers.",
  },
  prompt: {
    type: "prompt", label: "Prompt",
    fields: [{ key: "prompt", label: "Prompt", format: "multiline" }],
    options: [...commonHookOptions,
      { key: "model", label: "Model" },
      { key: "continueOnBlock", label: "Continue on block", format: "boolean" },
      onFailureOption],
  },
  agent: {
    type: "agent", label: "Agent",
    fields: [{ key: "prompt", label: "Agent prompt", format: "multiline" }],
    options: [...commonHookOptions,
      { key: "model", label: "Model" },
      onFailureOption],
  },
  mcp_tool: {
    type: "mcp_tool", label: "MCP tool",
    fields: [{ key: "server", label: "MCP server" }, { key: "tool", label: "Tool" }],
    options: [...commonHookOptions, onFailureOption, contextLimitOption],
    note: "Configure tool arguments in the native settings file.",
  },
};

export function hookTypeDescriptors(types: readonly HookDefinition["type"][]): HookTypeDescriptor[] {
  return types.map(type => HOOK_TYPE_DESCRIPTORS[type]);
}

export const HookInventory = z.object({
  rows: z.array(HookRow), events: z.array(z.string()), scopes: z.array(NativeScope),
  types: z.array(z.enum(["command", "http", "prompt", "agent", "mcp_tool"])),
  hookTypes: z.array(HookTypeDescriptor).optional(),
  disabledScopes: z.array(NativeScope).optional(), reviewVersion: version.optional(), notices: z.array(z.string()),
  reviewableScopes: z.array(NativeScope).optional(),
  scopeReview: z.array(z.string()).optional(), scopeHasDetails: z.boolean().optional(),
  runs: z.array(z.object({ event: z.string(), source: z.string(), outcome: z.string(), exitCode: z.number().optional() })),
});
export type HookInventory = z.infer<typeof HookInventory>;
export const HookReveal = z.union([
  z.object({ id: z.string(), version, confirmed: z.literal(true) }),
  z.object({ scope: NativeScope, version, confirmed: z.literal(true) }),
]);
export type HookReveal = z.infer<typeof HookReveal>;
export const HookDisclosure = z.object({
  definition: HookDefinition.optional(), review: z.array(z.string()), proof: version,
});
export type HookDisclosure = z.infer<typeof HookDisclosure>;
export const HookChange = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("save"), scope: NativeScope, event: z.string().regex(/^[a-zA-Z][a-zA-Z0-9]*$/),
    matcher: z.string().max(1000), definition: HookDefinition, id: z.string().optional(), version: version.optional(),
    confirmed: z.literal(true), proof: version.optional() }),
  z.object({ action: z.literal("toggle"), id: z.string(), version, enabled: z.boolean(), confirmed: z.boolean(), proof: version.optional() }),
  z.object({ action: z.literal("trust"), id: z.string(), version, confirmed: z.literal(true), proof: version.optional() }),
  z.object({ action: z.literal("remove"), id: z.string(), version, confirmed: z.literal(true) }),
  z.object({ action: z.literal("scope"), scope: NativeScope, enabled: z.boolean(), confirmed: z.boolean(), version: version.optional(), proof: version.optional() }),
]);
export type HookChange = z.infer<typeof HookChange>;

export const McpConfigRow = z.object({
  name: z.string(), scope: z.string(), transport: z.string(), endpoint: z.string().optional(),
  credentialsSet: z.boolean(), version: version.optional(), editable: z.boolean().optional(), file: z.string().optional(),
  layerFile: z.string().optional(),
});
export type McpConfigRow = z.infer<typeof McpConfigRow>;
export const McpInventory = z.object({ addTargets: z.array(z.object({ scope: NativeScope, file: z.string() })).optional(), rows: z.array(McpConfigRow), scopes: z.array(NativeScope), web: z.boolean().optional() });
export type McpInventory = z.infer<typeof McpInventory>;
const endpoint = z.url({ protocol: /^https?$/ }).max(2048).refine(value => {
  const url = new URL(value);
  return !url.username && !url.password && !url.search && !url.hash;
}, "Use an HTTP endpoint without embedded credentials, query parameters or fragments.");
const McpTransport = z.discriminatedUnion("type", [
  z.object({ type: z.literal("stdio"), command: z.string().trim().min(1).max(2048).optional(), args: z.array(z.string().max(2048)).max(50).optional() }),
  z.object({ type: z.enum(["http", "sse"]), url: endpoint.optional() }),
]);
export const McpChange = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("save"), name: identifier, scope: NativeScope, version: version.optional(), layerFile: z.string().optional(), transport: McpTransport })
    .refine(change => !!change.version || (change.transport.type === "stdio" ? !!change.transport.command : !!change.transport.url), "Enter an executable or endpoint."),
  z.object({ action: z.literal("remove"), name: identifier, scope: NativeScope, version, layerFile: z.string().optional(), confirmed: z.literal(true) }),
  z.object({ action: z.literal("web"), name: identifier, url: endpoint.refine(value => value.startsWith("https://")) }),
]);
export type McpChange = z.infer<typeof McpChange>;
export const McpChangeResult = z.object({ message: z.string(), url: z.string().optional() });
export type McpChangeResult = z.infer<typeof McpChangeResult>;
export const McpResource = z.object({ name: z.string(), description: z.string().optional(), template: z.boolean().optional() });
export type McpResource = z.infer<typeof McpResource>;
export const McpDetails = z.object({
  tools: z.array(z.object({ name: z.string(), description: z.string().optional() })),
  resources: z.array(McpResource).optional(),
});
export type McpDetails = z.infer<typeof McpDetails>;
export const PRESET_SLOTS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 0] as const;
export const PRESET_LIMITS = { label: 200, input: 16000 } as const;
export const Preset = z.object({ slot: z.number().int().min(0).max(9), label: z.string().max(PRESET_LIMITS.label).optional(),
  input: z.string().min(1).max(PRESET_LIMITS.input) });
export type Preset = z.infer<typeof Preset>;
export const PresetInventory = z.object({ presets: Preset.array(), version });
export type PresetInventory = z.infer<typeof PresetInventory>;
export const PresetChange = z.object({ slot: Preset.shape.slot, preset: Preset.omit({ slot: true }).nullable(), version });
export type PresetChange = z.infer<typeof PresetChange>;
export const ConfigurationMethods = {
  "presets.list": { params: NativeContext, result: PresetInventory },
  "presets.change": { params: NativeContext.extend({ change: PresetChange }), result: z.string() },
  "hooks.list": { params: NativeContext.extend({ sessionId: z.string() }), result: HookInventory },
  "hooks.reveal": { params: NativeContext.extend({ sessionId: z.string(), reveal: HookReveal }), result: HookDisclosure },
  "hooks.change": { params: NativeContext.extend({ sessionId: z.string(), change: HookChange }), result: z.string() },
  "mcp.config": { params: NativeContext, result: McpInventory },
  "mcp.change": { params: NativeContext.extend({ change: McpChange }), result: McpChangeResult },
  "mcp.inspect": { params: NativeContext.extend({ sessionId: z.string(), name: z.string().min(1) }), result: McpDetails },
};

/** Connection information can carry credentials even when it arrives in a URL. */
export function safeMcpEndpoint(value: unknown) {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : undefined;
  } catch { return undefined; }
}
