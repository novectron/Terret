import { PermissionMode, type DelegateTask, type PermissionReport, type SessionSettings } from "@terret/protocol";

export type DelegationSettings = Pick<SessionSettings, "mode" | "planMode" | "permissionReport" | "extraRoots">;
export type DelegationChoice = Pick<SessionSettings, "mode" | "planMode" | "nativePermission">;
export type DelegationRequest = Pick<DelegateTask, "mode" | "planMode" | "nativePermission">;
type DelegationAuthority = {
  mode: PermissionMode;
  level: number | null;
  planning: boolean;
  full: boolean;
  sandboxed?: boolean;
  sameModeOnly?: boolean;
};

export type DelegationPolicy = {
  authority(settings: DelegationSettings): DelegationAuthority;
  modeAtLevel(level: number): PermissionMode;
  inheritCustom?(settings: DelegationSettings, mode: PermissionMode | undefined, request: DelegationRequest): DelegationChoice["nativePermission"];
  matchesCustom?(parent: DelegationSettings, child: DelegationSettings, from: DelegationAuthority, to: DelegationAuthority): boolean;
  acceptsCustom?: boolean;
  customRestriction: string;
};

export const delegationRefused = () => new Error("The requested permissions exceed this chat's confirmed permissions. Use inherited permissions or ask the user to change them.");

export function delegationMode({ mode, planMode, permissionReport }: DelegationSettings) {
  const actual = PermissionMode.safeParse(permissionReport?.mode ?? mode);
  if (!actual.success || permissionReport?.note) throw delegationRefused();
  return { mode: permissionReport?.planning ? mode : actual.data, planning: planMode || !!permissionReport?.planning };
}

export function reportedPolicy(report: PermissionReport | undefined) {
  const { label: _label, details: _details, ...policy } = report ?? {};
  return policy;
}

/** Stored readbacks omit undefined keys. Compare the same settings for live and restored chats. */
export function canonicalPermission(settings: unknown) {
  return JSON.stringify(settings, (_key, value: unknown) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined).sort(([a], [b]) => a.localeCompare(b)))
    : value);
}
