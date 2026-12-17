import { delegationRefused, type DelegationChoice, type DelegationRequest, type DelegationSettings, type Harness } from "@terret/harness-api";

export function delegationPermission(source: Harness, target: Harness, parent: DelegationSettings, request: DelegationRequest): DelegationChoice {
  const from = source.delegationPolicy?.authority(parent);
  const policy = target.delegationPolicy;
  if (!from || !policy || from.planning && request.planMode === false) throw delegationRefused();
  const same = source.id === target.id;
  const isPlan = request.mode !== undefined && (request.mode === target.planPermission || request.mode === source.planPermission);
  const requested = isPlan ? undefined : request.mode;
  const planMode = from.planning || request.planMode === true || isPlan;
  if (from.level === null) {
    if (!same || !policy.inheritCustom) throw policyMismatch(source);
    const nativePermission = policy.inheritCustom(parent, requested, request);
    return nativePermission ? { mode: "custom", nativePermission, planMode } : { mode: from.mode, planMode };
  }
  const inherited = same ? from.mode : policy.modeAtLevel(from.level);
  const mode = requested ?? (request.nativePermission ? "custom" : inherited);
  if (mode === "custom") {
    if (!policy.acceptsCustom || !request.nativePermission || !from.full) throw delegationRefused();
    return { mode, nativePermission: request.nativePermission, planMode };
  }
  // Same-mode inheritance already carries this authority, including a native sandbox readback.
  if (!same || policy.authority({ mode, planMode }).mode !== from.mode) {
    requireDelegationPermission(source, target, parent, { mode, planMode });
  }
  return { mode, planMode };
}

export function requireDelegationPermission(source: Harness, target: Harness, parent: DelegationSettings, child: DelegationSettings) {
  const from = source.delegationPolicy?.authority(parent), to = target.delegationPolicy?.authority(child);
  if (!from || !to || from.planning && !to.planning) throw delegationRefused();
  const same = source.id === target.id;
  if (from.level === null) {
    if (!same || !source.delegationPolicy?.matchesCustom?.(parent, child, from, to)) throw policyMismatch(source);
    return;
  }
  if ((to.level === null ? !from.full : to.level > from.level) ||
    same && from.sameModeOnly && from.mode !== to.mode || from.sandboxed === true && to.sandboxed === false) throw delegationRefused();
}

function policyMismatch(source: Harness) {
  return new Error("The requested permissions exceed what this custom parent can delegate. " +
    (source.delegationPolicy?.customRestriction ?? ""));
}
