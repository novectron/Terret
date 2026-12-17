import { canonicalPermission, delegationMode, delegationRefused, reportedPolicy, type DelegationPolicy } from "@terret/harness-api";
import { claudeMode } from "./modes.ts";

const modes = ["default", "acceptEdits", "auto", "bypassPermissions"] as const;
const refused = () => new Error("The requested permissions exceed what this custom parent can delegate. Use a Claude Code child with the same permission mode and sandbox settings.");

export const delegationPolicy: DelegationPolicy = {
  customRestriction: "Use a Claude Code child with the same permission mode and sandbox settings.",
  authority(settings) {
    const actual = delegationMode(settings);
    const mode = claudeMode(actual.mode);
    const level = mode === "dontAsk" || mode === "plan" ? 0 : modes.findIndex(candidate => candidate === mode);
    if (level < 0) throw delegationRefused();
    const report = settings.permissionReport;
    const custom = !!settings.extraRoots?.length;
    const sandbox = report?.policy?.sandboxEnabled;
    return { mode, planning: actual.planning, level: custom ? null : level, full: !custom && level === 3 && !actual.planning,
      sandboxed: typeof sandbox === "boolean" ? sandbox : undefined, sameModeOnly: mode === "dontAsk" };
  },
  modeAtLevel: level => modes[level]!,
  inheritCustom(settings, mode, request) {
    if (request.nativePermission || mode && mode !== claudeMode(delegationMode(settings).mode) || settings.extraRoots?.length) throw refused();
    return undefined;
  },
  matchesCustom(parent, child, from, to) {
    return canonicalPermission({ ...reportedPolicy(parent.permissionReport), mode: from.mode, extraRoots: parent.extraRoots ?? [] }) ===
      canonicalPermission({ ...reportedPolicy(child.permissionReport), mode: to.mode, extraRoots: child.extraRoots ?? [] });
  },
};
