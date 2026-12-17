import { canonicalPermission, delegationMode, delegationRefused, reportedPolicy, type DelegationPolicy } from "@terret/harness-api";
import type { PermissionReport } from "@terret/protocol";
import { reportedCodexPolicy } from "./permissions.ts";
import { codexPolicyFor, defaultCodexMode, presetIds } from "./modes.ts";

const namedProfile = (report?: PermissionReport) => report?.profile && !report.profile.startsWith(":") ? report.profile : undefined;
const refused = () => new Error("The requested permissions exceed what this custom parent can delegate. A custom parent can only pass its identical named Codex profile to a Codex child.");

export const delegationPolicy: DelegationPolicy = {
  customRestriction: "A custom parent can only pass its identical named Codex profile to a Codex child.",
  authority(settings) {
    const actual = delegationMode(settings);
    const mode = actual.mode === "auto-edit" ? defaultCodexMode : actual.mode;
    const level = presetIds.findIndex(candidate => candidate === mode);
    if (level < 0 && mode !== "custom") throw delegationRefused();
    const report = settings.permissionReport;
    const facts = reportedCodexPolicy(report);
    const preset = level >= 0 ? codexPolicyFor(mode) : undefined;
    const custom = level < 0 || !!(namedProfile(report) || settings.extraRoots?.length || facts.writableRoots?.length ||
      facts.excludeTmpdirEnvVar || facts.excludeSlashTmp ||
      preset && (report?.policy?.sandboxEnabled !== undefined && report.policy.sandboxEnabled !== (preset.sandbox !== "danger-full-access") ||
        facts.networkAccess !== undefined && facts.networkAccess !== (preset.sandbox === "danger-full-access") ||
        facts.approvalPolicy !== undefined && facts.approvalPolicy !== preset.approvalPolicy ||
        facts.reviewer !== undefined && facts.reviewer !== preset.approvalsReviewer ||
        facts.sandbox !== undefined && facts.sandbox !== preset.sandbox));
    return { mode, planning: actual.planning, level: custom ? null : level, full: !custom && preset?.sandbox === "danger-full-access" && !actual.planning };
  },
  modeAtLevel: level => presetIds[level]!,
  acceptsCustom: true,
  inheritCustom(settings, mode, request) {
    const report = settings.permissionReport;
    const facts = reportedCodexPolicy(report);
    const id = namedProfile(report);
    const choice = request.nativePermission;
    if (!id || mode && mode !== "custom" || choice && (choice.kind !== "profile" || choice.id !== id ||
      choice.reviewer !== undefined && choice.reviewer !== facts.reviewer ||
      choice.approvalPolicy !== undefined && canonicalPermission(choice.approvalPolicy) !== canonicalPermission(facts.approvalPolicy))) {
      if (!report) throw delegationRefused();
      throw refused();
    }
    return { kind: "profile", id, reviewer: facts.reviewer, approvalPolicy: facts.approvalPolicy };
  },
  matchesCustom(parent, child) {
    const profile = namedProfile(parent.permissionReport);
    return !!profile && profile === namedProfile(child.permissionReport) && !child.extraRoots?.length &&
      canonicalPermission(reportedPolicy(parent.permissionReport)) === canonicalPermission(reportedPolicy(child.permissionReport));
  },
};
