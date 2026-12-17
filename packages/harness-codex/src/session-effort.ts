import { readCodexConfig } from "./codex-config.ts";
import type { EffortState } from "./effort.ts";
import { ReasoningSummaryLevel, type InheritedEffort, type SessionSettings } from "@terret/protocol";
import type { CodexConnection } from "./connection.ts";
import { codexAppliedEffort, codexDefaultEffort, configuredEffort, effortResetReason } from "./effort.ts";
import type { ConfigReadResponse, ThreadResumeResponse, ThreadSettings, ThreadStartResponse, TurnStartParams } from "./generated/protocol.ts";
import { listModels } from "./models.ts";

type AppliedSettings = Pick<SessionSettings, "model" | "effort" | "planMode"> & { serviceTier?: string | null };
type TurnSettings = Pick<TurnStartParams, "model" | "effort" | "serviceTier" | "summary" | "collaborationMode">;

export class SessionEffort {
  private defaults?: { model: string | null; inherited?: InheritedEffort; recommended?: string };
  private revision = 0;
  private applied: AppliedSettings = { model: null, effort: null, planMode: false };
  private readonly persist: (state: EffortState, settings?: SessionSettings) => void;

  state: EffortState | undefined;

  constructor(state: EffortState | undefined, persist: (state: EffortState, settings?: SessionSettings) => void) {
    this.state = state;
    this.persist = persist;
  }

  private selectedModel(current: SessionSettings) {
    return current.model ?? this.defaults?.model ?? this.applied.model;
  }

  settings(current: SessionSettings) {
    const { applied } = this;
    const selected = this.selectedModel(current);
    const defaults = this.defaults?.model === selected ? this.defaults : undefined;
    const reported = selected === applied.model && !this.state?.resetPending ? applied.effort : undefined;
    return { appliedModel: applied.model ?? undefined, appliedServiceTier: applied.serviceTier,
      effortInfo: codexAppliedEffort(current.effort, defaults?.inherited, defaults?.recommended, reported) };
  }

  get inherited() { return this.defaults?.inherited?.value; }
  get appliedEffort() { return this.applied.effort; }
  get resetReason() { return effortResetReason(this.state); }

  adopt({ model, reasoningEffort: effort, serviceTier }: ThreadStartResponse | ThreadResumeResponse, planMode: boolean) {
    this.applied = { model, effort, planMode, serviceTier: serviceTier === "default" ? null : serviceTier };
  }

  updated(settings: ThreadSettings, showTier: boolean) {
    const { model, effort, collaborationMode } = settings;
    const serviceTier = settings.serviceTier === "default" ? null : settings.serviceTier;
    const { applied } = this;
    this.applied = { model, effort, serviceTier, planMode: collaborationMode.mode === "plan" };
    return applied.model !== model || applied.effort !== effort || showTier && applied.serviceTier !== serviceTier;
  }

  async prepare(conn: CodexConnection, cwd: string, current: SessionSettings, team: boolean, planMode?: boolean) {
    const { applied, state } = this;
    const reset = this.resetReason;
    const params: TurnSettings = {};
    if (reset) {
      const reading = this.revision + 1;
      params.effort = (await this.readDefaults(conn, cwd, current))?.value;
      if (reading !== this.revision) throw new Error("Codex settings changed while preparing the turn. Try again.");
      if (!params.effort && reset === "overrideCleared")
        throw new Error("Codex has not reported a default effort for this model. Retry when the default is available.");
    }
    const model = this.selectedModel(current);
    const plan = planMode ?? current.planMode;
    if (model && model !== applied.model) params.model = model;
    if (current.effort && current.effort !== applied.effort) params.effort = current.effort;
    const summary = ReasoningSummaryLevel.unwrap().safeParse(current.adapterOptions?.reasoningSummary).data;
    const tier = current.adapterOptions?.serviceTier;
    if (!team && summary) params.summary = summary;
    if (!team && tier !== undefined && (typeof tier === "string" || tier === null)) params.serviceTier = tier ?? "default";
    if (model && (planMode !== undefined || plan !== applied.planMode)) {
      params.collaborationMode = { mode: plan ? "plan" : "default", settings: {
        model, reasoning_effort: params.effort ?? (reset ? null : current.effort ?? applied.effort), developer_instructions: null,
      } };
    }
    return { params, accepted: (selected: SessionSettings) => {
      const reported = this.applied;
      if (reported === applied) this.applied = { ...applied, model, effort: params.effort ?? applied.effort, planMode: plan };
      const resetApplied = reset && params.effort && state && this.state === state && selected.model === current.model;
      if (resetApplied) this.save({ inherited: state.inherited });
      return resetApplied || this.applied.effort !== reported.effort || this.applied.model !== reported.model;
    } };
  }

  save(state: EffortState, settings?: SessionSettings) {
    if (state === this.state) return;
    this.persist(state, settings);
    this.state = state;
  }

  invalidate() { this.revision++; }

  async readDefaults(conn: CodexConnection, cwd: string, current: SessionSettings,
    snapshot?: ConfigReadResponse, initialEffort?: string) {
    const { applied } = this;
    const reading = ++this.revision;
    const response = snapshot ?? await readCodexConfig(conn.rpc, cwd);
    const configured = configuredEffort(response);
    const previous = this.state?.inherited;
    const saved = previous?.configured === (configured?.value ?? null) ? previous : undefined;
    let model = current.model ?? response.config.model;
    let recommended = model && this.defaults?.model === model ? this.defaults.recommended : undefined;
    if (!recommended) {
      // Thread resume can report the last pinned model even after the user has chosen Default.
      let reportedRecommendation: string | undefined;
      try {
        for await (const option of listModels(conn.rpc, AbortSignal.timeout(5000))) {
          if (option.model === applied.model) reportedRecommendation = option.defaultReasoningEffort;
          if (model ? option.model === model : option.isDefault) {
            model = option.model;
            recommended = option.defaultReasoningEffort;
            break;
          }
        }
      } catch (err) {
        // A pending reset needs a confirmed default model and effort before the next turn.
        if (this.state?.resetPending && (!model || !configured && saved?.model !== model)) throw err;
        if (!configured && !previous && !initialEffort) throw err;
      }
      if (!model) {
        if (this.state?.resetPending) throw new Error("Codex has not reported the default model for the pending effort reset.");
        model = applied.model;
        recommended = reportedRecommendation;
      }
    }
    const inherited = codexDefaultEffort(recommended, configured, initialEffort ?? (saved?.model === model ? saved?.value : undefined));
    if (reading !== this.revision || conn.rpc.closed) return;
    this.defaults = { model, recommended, inherited };
    if (initialEffort && model) this.save({ ...this.state,
      inherited: { model, value: initialEffort, configured: configured?.value ?? null } });
    return inherited;
  }
}
