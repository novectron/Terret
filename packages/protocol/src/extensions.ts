import { z } from "zod";
import { NativeContext, NativeScope } from "./native-settings.ts";

export const ExtensionKind = z.enum(["agents", "plugins", "skills"]);
export type ExtensionKind = z.infer<typeof ExtensionKind>;
export const AgentScope = z.enum(["user", "project"]);
export type AgentScope = z.infer<typeof AgentScope>;
export const ExtensionRow = z.object({
  id: z.string(), name: z.string(), scope: z.string(), description: z.string().optional(), source: z.string().optional(),
  file: z.string().optional(), agentFile: z.string().optional(), version: z.string().optional(),
  details: z.boolean().optional(), enabled: z.boolean().optional(), toggle: z.boolean().optional(), install: z.boolean().optional(),
  sourceFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
export type ExtensionRow = z.infer<typeof ExtensionRow>;
export const ExtensionList = z.object({
  rows: z.array(ExtensionRow),
  marketplaces: z.array(z.object({ name: z.string(), scope: z.string().optional(), editable: z.boolean(), refreshable: z.boolean().optional() })).optional(),
  imports: z.array(z.object({ scope: AgentScope, names: z.array(z.string()) })).optional(), note: z.string().optional(),
});
export type ExtensionList = z.infer<typeof ExtensionList>;

export const PluginDetails = z.object({
  version: z.string().optional(),
  details: z.array(z.string()),
  options: z.array(z.object({ key: z.string(), label: z.string(), description: z.string().optional(), choices: z.array(z.string()).optional(),
    configured: z.boolean(), value: z.string().optional(), secret: z.boolean().optional() })),
});
export type PluginDetails = z.infer<typeof PluginDetails>;
const selector = z.string().trim().min(1).max(1024).regex(/^[^-\x00-\x1f][^\x00-\x1f]*$/);
export const ExtensionAction = z.discriminatedUnion("type", [
  z.object({ type: z.enum(["pluginUpdate", "pluginRemove"]), id: z.string(), scope: NativeScope, confirmed: z.literal(true), sourceFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional() }),
  z.object({ type: z.enum(["marketUpdate", "marketRemove"]), name: selector, scope: NativeScope.optional(), confirmed: z.literal(true) }),
  z.object({ type: z.literal("pluginConfigure"), id: z.string(), scope: NativeScope, key: z.string().min(1).max(128),
    value: z.string().max(4000).regex(/^[^\r\n\0]*$/), version: z.string().optional() }),
  z.object({ type: z.literal("toggle"), kind: z.enum(["plugins", "skills"]), id: z.string(), scope: NativeScope,
    enabled: z.boolean(), version: z.string().optional() }),
  z.object({ type: z.literal("install"), id: z.string(), sourceFingerprint: z.string().regex(/^[a-f0-9]{64}$/), name: z.string().min(1), confirmed: z.literal(true) }),
  z.object({ type: z.literal("import"), scope: AgentScope, names: z.array(z.string()).min(1) }),
]);
export type ExtensionAction = z.infer<typeof ExtensionAction>;
const agentTarget = NativeContext.extend({ scope: AgentScope, filename: z.string().min(1).max(240) });
export const ExtensionMethods = {
  "extensions.list": { params: NativeContext.extend({ kind: ExtensionKind }), result: ExtensionList },
  "extensions.inspect": { params: NativeContext.extend({ id: z.string(), scope: z.string() }), result: PluginDetails },
  "extensions.change": { params: NativeContext.extend({ action: ExtensionAction }), result: z.string() },
  "extensions.agentRead": { params: agentTarget, result: z.object({ text: z.string(), version: z.string() }) },
  "extensions.agentSave": { params: agentTarget.extend({ text: z.string().max(1024 * 1024).nullable(), version: z.string() }), result: z.string() },
};
