import type { Harness } from "@terret/harness-api";
import { preferredMode, resolveDefaults, type HarnessCatalog, type HarnessDefaults, type SessionDraft, type SessionSettings } from "@terret/protocol";

export async function soloLaunchSettings(harness: Harness, catalogPath: string, draft: Partial<SessionDraft>,
  project?: HarnessDefaults, global?: HarnessDefaults, cwd = catalogPath, onCatalog?: (catalog: HarnessCatalog) => void): Promise<SessionSettings> {
  const id = harness.id;
  const isPlan = (mode?: string) => mode !== undefined && mode === harness.planPermission;
  // An untouched draft needs no utility CLI just to launch with the CLI's own settings.
  const layers = [draft, project?.[id], global?.[id]].filter(layer => layer !== undefined);
  const needsCatalog = layers.some(layer => layer.model || layer.effort || harness.needsLaunchCatalog?.(layer))
    || project?.[id]?.mode || global?.[id]?.mode;
  const readCatalog = async () => {
    const discovered = await harness.catalog(catalogPath).catch(() => null);
    if (discovered) onCatalog?.(discovered);
    return discovered && (discovered.models.length || discovered.modes.length) ? discovered : null;
  };
  const catalog: HarnessCatalog | null = needsCatalog ? await readCatalog() : null;
  const requested = draft.mode && (harness.defaultModeFor?.(draft.mode) ?? draft.mode);
  const resolvedDraft = { ...draft, mode: requested };
  const supported = (mode: SessionSettings["mode"]) => harness.defaultModes?.includes(mode) ?? true;
  const choice = resolveDefaults(id, resolvedDraft, project, global, catalog, supported, {
    optionKeys: Object.keys(harness.sessionOptions ?? {}),
    supportsOption: (key, value, selected, c) => harness.sessionOptions?.[key]?.supportsDefault?.(value, selected, c) ?? true,
  });
  const { model, mode: defaultMode, effort } = choice;
  const optionEntries = Object.entries(choice.adapterOptions ?? {})
    .filter(([key]) => harness.sessionOptions?.[key]?.persistence === "session");
  const adapterOptions = optionEntries.length ? Object.fromEntries(optionEntries) : undefined;
  if (requested && !isPlan(requested) && !draft.nativePermission) {
    const option = catalog?.modes.find(m => m.id === requested);
    if (option?.disabledReason) throw new Error(option.disabledReason);
    if (catalog && !option) throw new Error("This CLI version does not support the requested permission mode.");
  }
  const mode = requested && !isPlan(requested) ? requested : harness.normalizePermission && (isPlan(defaultMode) || isPlan(requested))
    ? resolveDefaults(id, resolvedDraft, project, global, catalog, mode => !isPlan(mode) && supported(mode)).mode : defaultMode;
  const inherited = !mode ? await harness.readDefaultMode?.(cwd) : undefined;
  const leavingNativePlan = isPlan(inherited) && draft.planMode === false;
  // Let the adapter recommend a mode when both settings sources are silent.
  const unset = !mode && !inherited && !draft.planMode;
  const launchCatalog = unset ? catalog ?? await readCatalog() : null;
  const preferred = unset && !launchCatalog?.defaultMode ? preferredMode(launchCatalog, model) : undefined;
  const settings: SessionSettings = {
    ...(adapterOptions && { adapterOptions }), launch: draft.launch, nativePermission: draft.nativePermission, ...(draft.suspendedControls && { suspendedControls: draft.suspendedControls }), model: model ?? null, effort: effort ?? null,
    planMode: draft.planMode ?? (isPlan(requested) || isPlan(defaultMode) || isPlan(inherited)),
    mode: leavingNativePlan ? harness.defaultPermission : mode ?? inherited ?? defaultMode ?? preferred ?? harness.defaultPermission,
    ...(!mode && !preferred && !leavingNativePlan && { inheritPermissionMode: true }),
    ...harness.launchDefaults?.(layers),
  };
  return harness.normalizePermission?.(settings, { planMode: settings.planMode }) ?? settings;
}
