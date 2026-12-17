import { z } from "zod";
import { isModeEligibleForModel, mergeAdapterOptions, PermissionMode, SessionChoiceFields, type HarnessCatalog, type ModelOption, type SessionSettings } from "./harness.ts";

export const Workspace = z.enum(["local", "worktree"]);
export type Workspace = z.infer<typeof Workspace>;

export const LaunchDefaults = SessionChoiceFields.omit({ nativePermission: true, planMode: true, suspendedControls: true })
  .extend({ model: z.string().min(1), effort: z.string().min(1), workspace: Workspace })
  .partial();
export type LaunchDefaults = z.infer<typeof LaunchDefaults>;
export const HarnessDefaults = z.record(z.string().min(1), LaunchDefaults);
export type HarnessDefaults = z.infer<typeof HarnessDefaults>;

/** A field edit merges with other open windows' edits. */
export const DefaultsEdit = z.object({
  harness: z.string().min(1),
  set: LaunchDefaults,
  clear: z.string().min(1).optional(),
  clearAdapterOption: z.string().min(1).optional(),
});
export type DefaultsEdit = z.infer<typeof DefaultsEdit>;

export function editDefaults(current: HarnessDefaults | undefined, edit: DefaultsEdit): HarnessDefaults {
  const existing = current?.[edit.harness];
  const values: LaunchDefaults = { ...existing, ...edit.set };
  const mergedOptions = mergeAdapterOptions(existing?.adapterOptions, edit.set.adapterOptions);
  if (mergedOptions && edit.clearAdapterOption) delete mergedOptions[edit.clearAdapterOption];
  if (mergedOptions && Object.keys(mergedOptions).length) values.adapterOptions = mergedOptions;
  else delete values.adapterOptions;
  if (edit.clear) delete (values as Record<string, unknown>)[edit.clear];
  return HarnessDefaults.parse({ ...current, [edit.harness]: values });
}

export function selectedModel(catalog: HarnessCatalog | null, id?: string | null) {
  const models = catalog?.models ?? [];
  const wanted = id ?? catalog?.configuredModel;
  return wanted ? models.find(m => m.id === wanted) ?? models.find(m => m.resolvedModel === wanted)
    : models.find(m => m.isDefault) ?? models[0];
}

/** With no saved choice, the adapter can recommend an eligible mode. */
export function preferredMode(catalog: HarnessCatalog | null, model?: string | null): PermissionMode | undefined {
  const option = catalog?.modes.find(mode => mode.preferred);
  if (!catalog || !option || option.disabledReason || option.defaultUnavailable || option.dangerous) return undefined;
  if (!isModeEligibleForModel(option.id, selectedModel(catalog, model), catalog)) return undefined;
  return option.id;
}

type Draft = Partial<SessionSettings> & { workspace?: Workspace; useCliEffort?: true };

/** Resolve the model first, so other fields fall through independently on that model. */
export function resolveDefaults(harness: string, draft: Draft, project: HarnessDefaults | undefined,
  global: HarnessDefaults | undefined, catalog: HarnessCatalog | null, acceptMode: (mode: PermissionMode) => boolean = () => true,
  options?: {
    optionKeys?: readonly string[];
    supportsOption?: (key: string, value: unknown, selected: ModelOption | undefined, catalog: HarnessCatalog) => boolean;
  }): LaunchDefaults {
  const layers: LaunchDefaults[] = [{ ...draft, model: draft.model ?? undefined, effort: draft.effort ?? undefined,
    mode: draft.mode }, project?.[harness] ?? {}, global?.[harness] ?? {}];
  function first<T>(read: (layer: LaunchDefaults) => T | undefined, supports?: (value: T) => boolean) {
    for (const layer of layers) {
      const value = read(layer);
      if (value !== undefined && (!catalog || !supports || supports(value))) return value;
    }
  }
  const model = draft.model === null ? undefined : first(l => l.model, id => !!selectedModel(catalog, id));
  const selected = selectedModel(catalog, model);
  const mode = first(l => l.mode && acceptMode(l.mode) ? l.mode : undefined, id => {
    const option = catalog?.modes.find(mode => mode.id === id);
    return !!option && isModeEligibleForModel(option.id, selected, catalog ?? undefined)
      && (id === draft.mode || (!option.defaultUnavailable && !option.disabledReason));
  });
  const optionKeys = options?.optionKeys ?? [...new Set(layers.flatMap(l => Object.keys(l.adapterOptions ?? {})))];
  const resolvedOptions: Record<string, unknown> = {};
  for (const key of optionKeys) {
    const value = first(l => l.adapterOptions?.[key],
      v => !options?.supportsOption || !catalog || options.supportsOption(key, v, selected, catalog));
    if (value !== undefined) resolvedOptions[key] = value;
  }
  return {
    model, mode, effort: draft.useCliEffort ? undefined : first(l => l.effort, id => !!selected?.efforts.some(e => e.id === id)),
    workspace: first(l => l.workspace),
    ...(Object.keys(resolvedOptions).length && { adapterOptions: resolvedOptions }),
  };
}
