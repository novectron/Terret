import { isModeEligibleForModel, selectedModel, type HarnessInfo, type NativeSettingDescriptor, type HarnessPresentation, type DraftEffort, type EffortInfo, type GoalPatch, type SessionGoal, type HarnessCatalog, type ModelOption, type SessionSettings } from "@terret/protocol";
import { effortLabel, effortSource } from "./effort.ts";


type Patch = Partial<SessionSettings>;
export type PickerChoice = {
  modelId?: string;
  provider?: string;
  older?: boolean;
  creditGated?: boolean;
  inherited?: boolean;
  disabled?: boolean;
  id: string;
  label: string;
  title?: string;
  badge?: string;
  selected?: boolean;
  patch: Patch;
};
type PickerSwitch = { label: string; title?: string; checked: boolean; change(checked: boolean): Patch };
export type PickerContext = { catalog: HarnessCatalog | null; model?: ModelOption; settings: SessionSettings; team: boolean; draft: boolean; reading?: DraftEffort };
export type PickerOptions = {
  models: PickerChoice[];
  effortChip?: string;
  effort?: { environment?: boolean; reset?: boolean; defaultLabel?: string; heading: string; stops: PickerChoice[]; current: number };
  ultracode?: PickerSwitch;
  speed?: { toggle: PickerSwitch } | { choices: PickerChoice[]; fast: boolean };
  summary?: PickerChoice[];
};

function fastModeDetail(copy: NonNullable<HarnessPresentation["fastMode"]>, settings: SessionSettings) {
  if (settings.fastModeState === "cooldown") return copy.cooldown;
  const reason = settings.fastModeDisabledReason;
  if (reason) return copy.reasons[reason] ?? copy.unavailable.replace("{reason}", () => reason.replaceAll("_", " "));
  if (settings.adapterOptions?.fastMode && settings.fastModeState === "off") return copy.standard;
}

function serviceTierChoices(model?: ModelOption) {
  const tiers = model?.serviceTiers ?? [];
  if (!tiers.length) return [];
  const standard = tiers.find(tier => tier.standard);
  return [
    { id: null, label: standard?.name ?? "Standard", description: standard?.description },
    ...tiers.filter(tier => !tier.standard).map(tier => ({ id: tier.id, label: tier.name, description: tier.description })),
  ];
}

export function supportsAdapterOption(key: string, value: unknown, model: ModelOption | undefined, catalog: HarnessCatalog): boolean {
  if (key === "fastMode") return !!model?.supportsFastMode;
  if (key === "ultracode") return !!model?.efforts.length;
  if (key === "outputStyle") return typeof value === "string" && !!catalog.outputStyles?.includes(value);
  if (key === "serviceTier") return !!model?.serviceTiers?.length && (value === null || model.serviceTiers.some(t => t.id === value));
  return true;
}

function serviceTierOptions({ catalog, model, settings }: PickerContext): PickerOptions["speed"] {
  const choices = serviceTierChoices(model);
  const fast = choices[1];
  if (!fast) return;
  const inherited = model?.configuredServiceTier !== undefined ? model.configuredServiceTier
    : catalog?.configuredServiceTier !== undefined ? catalog.configuredServiceTier : model?.defaultServiceTier ?? null;
  const raw = settings.adapterOptions?.serviceTier;
  const setting = typeof raw === "string" || raw === null ? raw : undefined;
  const current = setting === undefined ? inherited : setting;
  if (choices.length === 2) return { toggle: {
    label: fast.label, checked: current === fast.id,
    title: [fast.description, inherited === fast.id && "Inherited from CLI settings"].filter(Boolean).join(" · "),
    change: checked => ({ adapterOptions: { serviceTier: checked ? fast.id : null } }),
  } };
  return { fast: current !== null, choices: choices.map(tier => ({
    id: tier.id ?? "", label: tier.label, title: tier.description,
    selected: current === tier.id,
    badge: inherited === tier.id ? "Inherited" : undefined,
    patch: { adapterOptions: { serviceTier: tier.id } },
  })) };
}

export function outputStyleChoices(settings: Pick<SessionSettings, "adapterOptions">, styles?: string[], draft = false) {
  const current = settings.adapterOptions?.outputStyle ?? (draft ? "default" : undefined);
  if (!current || !styles?.length) return;
  return {
    items: styles.map(id => ({ id, label: id === "default" ? "Default" : id, radio: true, selected: id === current })),
    patch: (outputStyle: string) => ({ adapterOptions: { outputStyle } }),
  };
}

export function nativeOptions(field?: NativeSettingDescriptor, configured?: ModelOption, model?: ModelOption) {
  if (field?.choices === "effort") return configured?.efforts.map(e => e.id);
  if (field?.choices === "serviceTiers") return configured?.serviceTiers?.map(t => t.id);
  if (field?.modelScoped && model?.efforts.length) return field.values?.filter(id => model.efforts.some(e => e.id === id));
  return field?.values;
}

export const compactCommandName = "compact";

export function composerAdapter(info?: Pick<HarnessInfo, "capabilities" | "sessionOptions" | "goalPolicy">) {
  const capabilities = info?.capabilities;
  const presentation = capabilities?.presentation;
  const compact = presentation?.compact;
  const goal = presentation?.goal;
  const goalPolicy = info?.goalPolicy;
  const validation = goal?.validation;
  const isClear = (objective: string) => validation?.clearWords.includes(objective.toLowerCase());
  const planMode = presentation?.planPermission;
  const defaultPermission = presentation?.defaultPermission ?? "default";
  const supports = (option: string) => info?.sessionOptions?.includes(option);

  return {
    defaultPermission,
    readDraftPermission: presentation?.readDraftPermission,
    probeDraftModel: presentation?.probeDraftModel,
    sideAlias: presentation?.sideAlias,
    compact: capabilities?.compact ? {
      commandName: compact?.commandName ?? compactCommandName,
      instructionsLabel: capabilities.compactInstructions ? compact?.instructionsLabel : undefined,
      instructionsError: compact?.instructionsError,
      fromComposer: (instructions: string | undefined, solo: boolean) =>
        !!(compact?.beforeSession && !instructions || solo && capabilities.compactInstructions),
    } : undefined,
    goal: goal && {
      ...goal,
      beforePrompt: !!goalPolicy,
      stageFirstPrompt: goalPolicy?.stageFirstPrompt,
      patch: (objective: string): GoalPatch | null => isClear(objective) ? null
        : goalPolicy?.stageFirstPrompt ? { objective, status: "active" } : { objective },
      validateObjective(objective: string) {
        if (!validation) return;
        if (isClear(objective)) throw new Error(validation.clearMessage);
        if (objective.length > validation.maxLength) throw new Error(validation.tooLong);
      },
      needsModel: (patch: GoalPatch | null | undefined) => !!patch?.objective && !!goal.requiresModel,
      key: (current: SessionGoal) => "createdAt" in current ? current.createdAt : current.objective,
      details: goalDetails,
    },
    permissionWarning: ({ catalog, model, settings, team }: PickerContext) =>
      catalog && !team && !settings.planMode && !isModeEligibleForModel(settings.mode, model, catalog)
        ? presentation?.modelPermissionUnavailable ?? "Unavailable for this model." : undefined,
    permissionMenu: planMode ? { planMode, choose: (mode: SessionSettings["mode"], inPlan: boolean): Patch =>
      mode === planMode ? { planMode: true } : { mode, ...(inPlan && { planMode: false }) } } : undefined,
    effortInfo: ({ settings, model, draft, reading }: PickerContext): EffortInfo | undefined =>
      presentation?.probeDraftModel ? draft ? reading?.effortInfo : settings.effortInfo : settings.effortInfo ?? model?.effortInfo,
    modelPatch: ({ settings, team }: PickerContext, next: ModelOption): Patch =>
      !team && !isModeEligibleForModel(settings.mode, next) ? { mode: defaultPermission } : {},
    outputStyles: supports("outputStyle") ? (settings: SessionSettings) => outputStyleChoices(settings, settings.availableOutputStyles) : undefined,
    defaultOptions(model: ModelOption | undefined, catalog: HarnessCatalog | null) {
      const toggles = [{ id: true, label: "On" }, { id: false, label: "Off" }];
      return [
        ...(presentation?.fastMode ? [{ key: "fastMode", label: presentation.fastMode.label, options: model?.supportsFastMode ? toggles : [] }] : []),
        ...(presentation?.ultracode ? [{ key: "ultracode", label: presentation.ultracode.label, options: model?.efforts.length ? toggles : [] }] : []),
        ...(supports("outputStyle") ? [{ key: "outputStyle", label: "Output style", options: (catalog?.outputStyles ?? []).map(id => ({ id, label: id })) }] : []),
        ...(supports("serviceTier") ? [{ key: "serviceTier", label: "Service tier", options: serviceTierChoices(model) }] : []),
        ...(presentation?.reasoningSummary ? [{ key: "reasoningSummary", label: "Reasoning summary", options: presentation.reasoningSummary.options }] : []),
      ];
    },
    extras(context: PickerContext): Pick<PickerOptions, "ultracode" | "speed" | "summary"> {
      if (context.team) return {};
      const { model, settings } = context;
      const fastMode = presentation?.fastMode;
      const ultracode = presentation?.ultracode;
      const summary = presentation?.reasoningSummary;
      const rawUltracode = settings.adapterOptions?.ultracode;
      const rawFast = settings.adapterOptions?.fastMode;
      const rawSummary = settings.adapterOptions?.reasoningSummary;
      const fastChecked = typeof rawFast === "boolean" ? rawFast : (settings.fastModeState === "on" || settings.fastModeState === "cooldown");
      return {
        ...(ultracode && model?.efforts.length && { ultracode: { ...ultracode,
          checked: !!rawUltracode, change: checked => ({ adapterOptions: { ultracode: checked } }) } }),
        speed: fastMode && model?.supportsFastMode ? { toggle: { label: fastMode.label, title: fastModeDetail(fastMode, settings),
          checked: fastChecked,
          change: checked => ({ adapterOptions: { fastMode: checked } }) } } : supports("serviceTier") ? serviceTierOptions(context) : undefined,
        summary: summary?.options.map(({ id, label }) => ({
          id, label, selected: id === (rawSummary ?? summary.default), patch: { adapterOptions: { reasoningSummary: id } },
        })),
      };
    },
  };
}

function goalDetails(goal: SessionGoal) {
  if ("checks" in goal) return [goal.checks ? goal.checks + (goal.checks === 1 ? " turn evaluated" : " turns evaluated")
    : "Awaiting first evaluation", goal.detail, goal.lastReason && "Last check · " + goal.lastReason];
  if ("tokensUsed" in goal) return [
    goal.tokensUsed.toLocaleString() + " tokens used",
    goal.tokenBudget === null ? "No token budget" : goal.tokenBudget.toLocaleString() + " token budget",
  ];
  return [];
}

export type ComposerAdapter = ReturnType<typeof composerAdapter>;
/** An absent patch opens the inspector; null clears the native goal. */
export function goalBlock(goal: ComposerAdapter["goal"], patch: GoalPatch | null | undefined, context: {
  connected: boolean; modelBlock?: string; working?: boolean; continuing?: boolean; inCli?: boolean;
}) {
  if (!goal) return "Goal is unavailable for this session.";
  if (!context.connected) return "Waiting for the server connection.";
  if (patch === undefined) return;
  if (context.inCli) return "Close the CLI before changing the goal.";
  if (context.working && !(goal.pause && context.continuing && patch?.status === "paused"))
    return "Wait for the current turn to finish before changing the goal.";
  if (goal.needsModel(patch)) return context.modelBlock;
}

export const canSetDraftGoal = (goal: ComposerAdapter["goal"], catalog?: HarnessCatalog | null) => !!goal?.beforePrompt
  && !!catalog?.commands.some(command => command.name === "goal" && command.kind === "command");

/** The default row inherits future defaults; a session already pinned to today's default shows it checked too. */
export function modelChoices(catalog: HarnessCatalog | null, pin: string | null, inherited = selectedModel(catalog)) {
  const selected = selectedModel(catalog, pin);
  const choices: (PickerChoice & { model: ModelOption })[] = [];
  if (inherited) choices.push({ model: inherited, modelId: inherited.resolvedModel ?? inherited.id, id: "", label: inherited.label, provider: inherited.provider, title: inherited.description,
    badge: "Default", selected: pin === null || selected === inherited, patch: { model: null } });
  for (const model of catalog?.models ?? []) {
    if (model !== inherited) choices.push({ model, older: model.older, modelId: model.resolvedModel ?? model.id, id: model.id, label: model.label,
      provider: model.provider, title: model.description, selected: pin !== null && model === selected, patch: { model: model.id } });
  }
  return choices;
}

function switchControls(settings: SessionSettings, model: ModelOption): Patch {
  const parked = { ...settings.suspendedControls };
  const parkedOptions: Record<string, unknown> = { ...parked.adapterOptions };
  const currentOptions = settings.adapterOptions ?? {};
  const patch: Patch = {};
  const patchOptions: Record<string, unknown> = {};
  const effort = parked.effort ?? settings.effort;
  if (effort && !model.efforts.some(level => level.id === effort)) {
    parked.effort = effort; patch.effort = null;
  } else if (parked.effort) { patch.effort = parked.effort; delete parked.effort; }
  const tier = (typeof parkedOptions.serviceTier === "string" ? parkedOptions.serviceTier : undefined)
    ?? (typeof currentOptions.serviceTier === "string" ? currentOptions.serviceTier : undefined);
  if (tier && !model.serviceTiers?.some(t => t.id === tier)) {
    parkedOptions.serviceTier = tier; patchOptions.serviceTier = null;
  } else if (parkedOptions.serviceTier !== undefined) {
    patchOptions.serviceTier = parkedOptions.serviceTier; delete parkedOptions.serviceTier;
  }
  for (const key of ["fastMode", "ultracode"] as const) {
    const available = key === "fastMode" ? model.supportsFastMode : model.efforts.length > 0;
    if (!available && currentOptions[key]) { parkedOptions[key] = true; patchOptions[key] = false; }
    else if (available && parkedOptions[key] !== undefined) { patchOptions[key] = parkedOptions[key]; delete parkedOptions[key]; }
  }
  if (Object.keys(patchOptions).length) patch.adapterOptions = patchOptions;
  if (Object.keys(parkedOptions).length) parked.adapterOptions = parkedOptions;
  else delete parked.adapterOptions;
  if (Object.keys(parked).length || settings.suspendedControls) patch.suspendedControls = parked;
  return patch;
}

export function effectiveEffort(adapter: ComposerAdapter, context: PickerContext, info = adapter.effortInfo(context)) {
  const { draft, settings, model, team } = context;
  const environment = info?.environmentLocked || info?.inherited?.source === "environment";
  if ((draft || !settings.effortInfo) && settings.effort && !environment) return settings.effort;
  return info ? info.effective : settings.effort ?? (team ? model?.defaultEffort : undefined);
}

export function pickerOptions(adapter: ComposerAdapter, context: PickerContext): PickerOptions {
  const { catalog, model, settings } = context;
  const info = adapter.effortInfo(context);
  const pin = settings.effort;
  const levels = model?.efforts ?? [];
  const inherited = info?.inherited?.value;
  const environment = info?.environmentLocked || info?.inherited?.source === "environment";
  const value = effectiveEffort(adapter, context, info);
  const unknownDefault = !pin && inherited != null && !levels.some(level => level.id === inherited);
  const current = unknownDefault ? -1 : levels.findIndex(level => level.id === value);
  const effective = effortLabel(model, value);
  const reset = !!model && !!pin && !levels.some(level => level.id === inherited);
  return {
    models: modelChoices(catalog, settings.model).map(({ model: next, ...choice }) => ({
      ...choice,
      creditGated: next.creditGated || next.id === model?.id && context.reading?.creditGated,
      patch: {
        ...choice.patch,
        ...switchControls(settings, next),
        ...adapter.modelPatch(context, next),
      },
    })),
    effortChip: effective,
    ...((levels.length > 0 || reset) && { effort: {
      heading: current >= 0 ? levels[current]!.label : "Default",
      current, environment,
      reset,
      defaultLabel: effortLabel(model, inherited),
      stops: levels.map(level => {
        const follows = level.id === inherited;
        const disabled = environment && !follows;
        const reason = disabled ? "Cannot override the environment" : follows && (environment ? "from environment" : effortSource(info?.inherited?.source));
        return { id: level.id, label: level.label, inherited: follows, disabled,
          title: [level.description, reason].filter(Boolean).join(" · "),
          badge: level.id === info?.recommended ? "Recommended" : undefined,
          patch: { effort: follows ? null : level.id } };
      }),
    } }),
    ...adapter.extras(context),
  };
}
