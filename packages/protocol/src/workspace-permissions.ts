import { z } from "zod";

const name = z.string().trim().min(1);

export const NativePermission = z.object({ kind: name, id: name.optional() }).catchall(z.unknown());
export type NativePermission = z.infer<typeof NativePermission>;

export const PermissionFieldChoice = z.object({
  id: name,
  label: z.string(),
  value: z.unknown(),
  flagGroup: z.object({ key: name, labels: z.record(name, z.string()) }).optional(),
});
export type PermissionFieldChoice = z.infer<typeof PermissionFieldChoice>;

export const CustomPermissionField = z.object({
  key: name,
  label: z.string(),
  inheritLabel: z.string().optional(),
  hideWhenProfile: z.boolean().optional(),
  defaultValue: z.unknown(),
  choices: z.array(PermissionFieldChoice),
});
export type CustomPermissionField = z.infer<typeof CustomPermissionField>;

export const CustomPermissionEditor = z.object({
  profileLabel: z.string(),
  customLabel: z.string(),
  fields: z.array(CustomPermissionField),
});
export type CustomPermissionEditor = z.infer<typeof CustomPermissionEditor>;

export const SessionLaunch = z.object({ harness: name }).catchall(z.unknown());
export type SessionLaunch = z.infer<typeof SessionLaunch>;

export const LaunchCatalog = z.object({
  profiles: z.array(name).optional(), profileDisabledReason: z.string().optional(), agents: z.array(name).optional(),
  providers: z.array(z.object({ id: name, label: name })).optional(), features: z.array(name).optional(),
  webSearch: z.array(name).optional(),
  permissionProfiles: z.array(z.object({ id: name, description: z.string().optional(), disabledReason: z.string().optional() })).optional(),
  permissionChoices: z.record(name, z.array(z.unknown())).optional(),
});
export type LaunchCatalog = z.infer<typeof LaunchCatalog>;

export const SessionFolders = z.object({ cwd: name, extraRoots: z.array(name).max(64) });
export type SessionFolders = z.infer<typeof SessionFolders>;
export const EffectiveWorkspace = SessionFolders.extend({
  reportedRoots: z.array(z.object({ path: name, source: name, sessionGrant: z.literal(true).optional() })).optional(),
  note: z.string().optional(),
});
export type EffectiveWorkspace = z.infer<typeof EffectiveWorkspace>;

export const PermissionReport = z.object({
  label: z.string(), mode: name.optional(), note: z.string().optional(), planning: z.literal(true).optional(),
  profile: name.optional(), details: z.array(z.string()).optional(),
  policy: z.record(z.string(), z.json()).optional(),
});
export type PermissionReport = z.infer<typeof PermissionReport>;

export function permissionDetails(report?: PermissionReport): string[] {
  return [...(report?.details ?? []), ...(report?.note ? [report.note] : [])];
}
