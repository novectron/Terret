import { isModeEligibleForModel, needsSandboxSetup, toTeamPermission, type HarnessCatalog, type HarnessPresentation, type ModelOption, type ModeOption } from "@terret/protocol";

export function teamPermissionModes(catalog: HarnessCatalog, presentation?: HarnessPresentation) {
  const modes = new Map<string, ModeOption>();
  for (const mode of catalog.modes) {
    const id = toTeamPermission(mode.id, presentation?.teamPermissions);
    if (id && !modes.has(id)) modes.set(id, { ...mode, id, disabledReason: undefined });
  }
  return [...modes.values()];
}

export function permissionModes(catalog: HarnessCatalog | null, model: ModelOption | undefined, team: boolean, presentation?: HarnessPresentation) {
  if (catalog && team) return teamPermissionModes(catalog, presentation);
  const modes = catalog?.modes ?? [];
  const sandbox = presentation?.sandbox;
  const readiness = catalog?.windowsSandbox;
  return modes.map(mode => {
    const disabledReason = mode.disabledReason ??
      (sandbox && needsSandboxSetup(readiness) && mode.id !== sandbox.exemptMode ? sandbox.messages[readiness] : undefined) ??
      (!isModeEligibleForModel(mode.id, model, catalog ?? undefined) ? presentation?.modelPermissionUnavailable ?? "Unavailable for this model." : undefined);
    return disabledReason === mode.disabledReason ? mode : { ...mode, disabledReason };
  });
}
