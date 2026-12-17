import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type { HarnessEvent, SessionConfig } from "@terret/harness-api";
import { mergeAdapterOptions, SessionSettings } from "@terret/protocol";

const boolOption = (settings: Partial<SessionSettings>, key: string) =>
  typeof settings.adapterOptions?.[key] === "boolean" ? settings.adapterOptions[key] : undefined;
const strOption = (settings: Partial<SessionSettings>, key: string) =>
  typeof settings.adapterOptions?.[key] === "string" && settings.adapterOptions[key] ? settings.adapterOptions[key] : undefined;
import { creditsRequired, readEffort, reportEffort, type ReportedEffort } from "./effort.ts";
import { confirmClaudeMode, modeFromSdk, normalizeClaudePermission, readDefaultMode, sdkModeFor } from "./modes.ts";
import type { ClaudeSessionDeps, QueryLike } from "./query-types.ts";
import type { ClaudeRun } from "./run.ts";

type SettingsHost = {
  config(): SessionConfig;
  emit(event: HarnessEvent): void;
  warn(text: string): void;
};

export class ClaudeSettings {
  current: SessionSettings;
  work: Promise<unknown> = Promise.resolve();
  private observedInheritedMode: boolean;
  private readonly deps: ClaudeSessionDeps;
  private readonly host: SettingsHost;
  private readonly cwd: string;

  constructor(config: SessionConfig, deps: ClaudeSessionDeps, host: SettingsHost) {
    this.cwd = config.cwd;
    this.deps = deps;
    this.host = host;
    const solo = config.role !== "teamMember";
    const adapterOptions = solo ? mergeAdapterOptions(undefined, {
      ...(typeof config.options?.adapterOptions?.ultracode === "boolean" && { ultracode: config.options.adapterOptions.ultracode }),
      ...(typeof config.options?.adapterOptions?.fastMode === "boolean" && { fastMode: config.options.adapterOptions.fastMode }),
    }) : undefined;
    this.current = normalizeClaudePermission({ suspendedControls: config.options?.suspendedControls, model: config.model ?? null, effort: config.effort ?? null,
      mode: config.mode, planMode: !!config.planMode,
      ...(solo && { launch: config.options?.launch, extraRoots: config.folders?.extraRoots, transcriptCwd: config.transcriptCwd }),
      ...(solo && config.options?.inheritPermissionMode && { inheritPermissionMode: true }),
      ...(solo && config.options?.launchOutputStyles && { launchOutputStyles: config.options?.launchOutputStyles }),
      ...(adapterOptions && { adapterOptions }) },
      {}, !solo || !!(config.role === "inactiveTeamMember"));
    this.observedInheritedMode = this.current.mode !== "default";
  }

  private get isTeam() { return this.host.config().role === "teamMember"; }

  snapshot() { return { ...this.current }; }

  launchSettings(config: SessionConfig) {
    return config.role === "teamMember" || config.role === "inactiveTeamMember"
      ? normalizeClaudePermission(this.current, { planMode: false }, true) : this.current;
  }

  initialize(run: ClaudeRun) {
    this.current.permissionReport = { label: "Unconfirmed permissions", note: "Claude Code has not confirmed its permission mode yet." };
    this.setOption("outputStyle", undefined);
    delete this.current.availableOutputStyles;
    delete this.current.effortInfo;
    this.work = this.applyLaunchSettings(run).catch(err => {
      if (!run.signal.aborted) throw err;
    });
  }

  private setOption(key: string, value: unknown) {
    const next = mergeAdapterOptions(this.current.adapterOptions, { [key]: value });
    if (next) this.current.adapterOptions = next;
    else delete this.current.adapterOptions;
  }

  private async applyLaunchSettings(run: ClaudeRun) {
    if (this.isTeam) return this.readInitSettings(run);
    const fastMode = boolOption(this.current, "fastMode");
    const ultracode = boolOption(this.current, "ultracode");
    if (ultracode !== undefined && !await this.tryFlag(run, "Ultracode", { ultracode })) this.setOption("ultracode", undefined);
    if (fastMode !== undefined && !await this.tryFlag(run, "Fast mode", { fastMode })) this.setOption("fastMode", undefined);
    await this.readInitSettings(run);
    if (run.signal.aborted) return;
    await this.readEffortInfo(run);
    if (run.signal.aborted) return;
    const style = this.current.launchOutputStyles?.find(s => this.current.availableOutputStyles?.includes(s));
    if (style && await this.tryFlag(run, "output style", { outputStyle: style })) {
      this.current.launchOutputStyles = [style];
      this.setOption("outputStyle", style);
    } else {
      delete this.current.launchOutputStyles;
    }
    this.emitSettings();
  }

  private async tryFlag(run: ClaudeRun, label: string, flags: Parameters<QueryLike["applyFlagSettings"]>[0]) {
    run.signal.throwIfAborted();
    try {
      await run.q.applyFlagSettings(flags);
    } catch (err) {
      run.signal.throwIfAborted();
      this.host.warn("Could not set " + label + ": " + (err instanceof Error ? err.message : String(err)));
      return false;
    }
    run.signal.throwIfAborted();
    return true;
  }

  private emitSettings() { this.host.emit({ type: "settings.updated", settings: this.snapshot() }); }

  reportModel(run: ClaudeRun, model: string) {
    if (model === this.current.appliedModel) return;
    run.contextWindow = null;
    this.current = { ...this.current, appliedModel: model, ...((this.isTeam || (this.host.config().role === "inactiveTeamMember")) && { model }) };
    if (this.current.effortInfo && !this.isTeam) void this.queue(async () => {
      if (run.signal.aborted) return;
      await this.readEffortInfo(run);
      if (!run.signal.aborted) this.emitSettings();
    });
    this.emitSettings();
  }

  reportFastMode(state: SessionSettings["fastModeState"], reason: SessionSettings["fastModeDisabledReason"]) {
    if (!this.isTeam && state && (this.current.fastModeState !== state || this.current.fastModeDisabledReason !== reason)) {
      this.current = { ...this.current, fastModeState: state, fastModeDisabledReason: reason };
      this.emitSettings();
    }
  }

  queue<T>(work: () => Promise<T>): Promise<T> {
    const change = this.work.then(work);
    this.work = change.catch(() => {});
    return change;
  }

  async refreshEffort(run: ClaudeRun): Promise<void> {
    if (this.isTeam) return;
    await this.queue(async () => {
      if (run.signal.aborted) return;
      const report = await this.readRunEffort(run);
      // Claude refreshes the source files without always updating the live applied effort.
      const info = report && await this.effortInfo(run, report, true);
      if (run.signal.aborted) return;
      if (info?.inherited && !this.current.effort && info.inherited.value !== info.effective) {
        await this.applyEffort(run, null, info, boolOption(this.current, "ultracode") ?? false);
        await this.readEffortInfo(run);
      } else if (info) {
        this.current.effortInfo = info;
      } else {
        delete this.current.effortInfo;
      }
      if (!run.signal.aborted) this.emitSettings();
    });
  }

  private readRunEffort(run: ClaudeRun) {
    return readEffort(run.q, AbortSignal.any([run.signal, AbortSignal.timeout(7000)]));
  }

  private async effortInfo(run: ClaudeRun, report: ReportedEffort, readInherited: boolean) {
    const { model } = report.applied;
    const scope = run.effortScope;
    const override = this.current.effort;
    const probes = this.deps.effortProbes;
    const [inherited, recommendation] = await Promise.all([
      readInherited ? probes.read(this.cwd, model, scope).then(result => result.report) : report,
      probes.recommended(this.cwd, model, scope),
    ]);
    return reportEffort(report, override, scope, inherited, recommendation.report);
  }

  private async readEffortInfo(run: ClaudeRun) {
    const report = await this.readRunEffort(run);
    if (run.signal.aborted) return;
    const info = report && await this.effortInfo(run, report, run.effortReset || !!this.current.effort);
    if (run.signal.aborted) return;
    if (info) this.current.effortInfo = info;
    else delete this.current.effortInfo;
  }

  private async applyEffort(run: ClaudeRun, override: string | null, info: SessionSettings["effortInfo"], ultracode?: boolean) {
    // A null flag bypasses settings files. Use it only when Claude reported null explicitly.
    const inherited = info?.inherited;
    if (override === null && !inherited) throw new Error("Claude Code could not read its default effort. Try again by selecting Default.");
    const level = override === null ? inherited!.value : override;
    // Claude clears Ultracode on a level change unless the same request carries the flag.
    await run.q.applyFlagSettings({ effortLevel: level as Options["effort"] | null, ...(ultracode !== undefined && { ultracode }) });
    if (!run.signal.aborted) run.effortReset = override === null;
  }

  async reloadOutputStyles(run: ClaudeRun): Promise<SessionSettings> {
    return this.queue(async () => {
      if (run.signal.aborted || this.isTeam) throw new Error("Output styles are unavailable for this session.");
      const result = await run.q.reloadOutputStyles();
      run.signal.throwIfAborted();
      const styles = SessionSettings.shape.availableOutputStyles.safeParse(result.available_output_styles);
      this.current.availableOutputStyles = styles.data;
      this.emitSettings();
      return this.snapshot();
    });
  }

  update(patch: Partial<SessionSettings>, run?: ClaudeRun, requestSignal?: AbortSignal) {
    return this.queue(() => this.applySettings(patch, run, requestSignal));
  }

  private async applySettings(patch: Partial<SessionSettings>, run?: ClaudeRun, requestSignal?: AbortSignal): Promise<SessionSettings> {
    run?.signal.throwIfAborted();
    requestSignal?.throwIfAborted();
    const modelChanged = patch.model !== undefined && patch.model !== this.current.model;
    const effortChanged = patch.effort !== undefined && patch.effort !== this.current.effort;
    const solo = !this.isTeam;
    try {
      if (modelChanged) await this.applyModel(patch.model!, run);
      // Keep each parked pin until its corresponding native update has succeeded.
      const nextSuspendedOptions = mergeAdapterOptions(this.current.suspendedControls?.adapterOptions, patch.suspendedControls?.adapterOptions);
      const parked = patch.suspendedControls && {
        ...this.current.suspendedControls,
        ...patch.suspendedControls,
        ...(nextSuspendedOptions ? { adapterOptions: nextSuspendedOptions } : {}),
      };
      if (parked && !nextSuspendedOptions) delete parked.adapterOptions;
      if (parked) this.current.suspendedControls = parked;
      const confirmEffort = () => {
        if (parked && patch.effort !== undefined && patch.suspendedControls?.effort === undefined) delete parked.effort;
      };
      const confirmOption = (key: "ultracode" | "fastMode") => {
        if (parked?.adapterOptions && patch.adapterOptions?.[key] !== undefined && patch.suspendedControls?.adapterOptions?.[key] === undefined) {
          delete parked.adapterOptions[key];
          if (!Object.keys(parked.adapterOptions).length) delete parked.adapterOptions;
        }
      };

      const nextUltracode = boolOption(patch, "ultracode");
      const nextFastMode = boolOption(patch, "fastMode");
      const nextOutputStyle = strOption(patch, "outputStyle");

      if (solo) {
        if (effortChanged || modelChanged && (run?.effortReset || this.current.effort)) {
          await this.applyEffortChange(patch, run, nextUltracode ?? boolOption(this.current, "ultracode") ?? false);
        } else if (nextUltracode !== undefined) {
          await run?.q.applyFlagSettings({ ultracode: nextUltracode });
          run?.signal.throwIfAborted();
        }
        if (nextUltracode !== undefined) this.setOption("ultracode", nextUltracode);
      } else if (effortChanged) {
        await this.applyEffortChange(patch, run);
      }
      confirmEffort();
      confirmOption("ultracode");

      if (patch.mode !== undefined || patch.planMode !== undefined) await this.applyPermission(patch, run, requestSignal);
      if (solo) {
        if (nextFastMode !== undefined) {
          await this.applyFastMode(nextFastMode, run);
          confirmOption("fastMode");
        }
        if (run && (nextFastMode !== undefined || patch.model !== undefined)) await this.readInitSettings(run);
      }
      run?.signal.throwIfAborted();
      if (patch.suspendedControls) this.current.suspendedControls = parked;
      if (nextOutputStyle !== undefined) await this.applyOutputStyle(nextOutputStyle, run);
    } finally {
      // A later SDK call can fail after an earlier setting has already taken effect.
      if (run && solo && !run.signal.aborted && (modelChanged || effortChanged || patch.adapterOptions?.ultracode !== undefined)) await this.readEffortInfo(run);
      else if (!run && (modelChanged || effortChanged)) delete this.current.effortInfo;
      if (!run?.signal.aborted) this.emitSettings();
    }
    return this.snapshot();
  }

  private async applyModel(model: string | null, run?: ClaudeRun) {
    if (run) {
      try {
        // setModel(undefined) selects the built-in model even when the user configured another.
        const selected = model ?? await this.deps.defaultModel(this.cwd);
        run.signal.throwIfAborted();
        await run.q.setModel(selected);
      } catch (err) {
        if (model && creditsRequired(err)) this.deps.rememberCreditGate(this.cwd, model);
        throw err;
      }
      run.signal.throwIfAborted();
      run.contextWindow = null;
    }
    this.current.model = model;
    delete this.current.appliedModel;
  }

  private async applyEffortChange(patch: Partial<SessionSettings>, run?: ClaudeRun, ultracode?: boolean) {
    const effort = patch.effort === undefined ? this.current.effort : patch.effort;
    if (run) {
      if (effort === null && patch.suspendedControls?.effort) {
        // A model without the selected level need not report an inherited effort to release the pin.
        await run.q.applyFlagSettings({ effortLevel: null, ...(ultracode !== undefined && { ultracode }) });
        run.effortReset = false;
      } else {
        const report = effort === null ? await this.readRunEffort(run) : undefined;
        const info = report && await this.effortInfo(run, report, true);
        run.signal.throwIfAborted();
        await this.applyEffort(run, effort, info, ultracode);
      }
      run.signal.throwIfAborted();
    }
    this.current.effort = effort;
  }

  private async applyFastMode(fastMode: boolean, run?: ClaudeRun) {
    await run?.q.applyFlagSettings({ fastMode });
    run?.signal.throwIfAborted();
    this.setOption("fastMode", fastMode);
  }

  private async applyOutputStyle(outputStyle: string, run?: ClaudeRun) {
    if (this.isTeam || !run || !this.current.availableOutputStyles?.includes(outputStyle))
      throw new Error("That output style is unavailable for this session.");
    await run.q.updateSettings("localSettings", { outputStyle });
    run.signal.throwIfAborted();
    if (this.current.launchOutputStyles) {
      await run.q.applyFlagSettings({ outputStyle: null });
      run.signal.throwIfAborted();
      delete this.current.launchOutputStyles;
    }
    this.setOption("outputStyle", outputStyle);
  }

  private async applyPermission(patch: Partial<SessionSettings>, run?: ClaudeRun, requestSignal?: AbortSignal) {
    run?.signal.throwIfAborted();
    let next = normalizeClaudePermission(this.current, patch, !!(this.isTeam || (this.host.config().role === "inactiveTeamMember")));
    if (this.current.planMode && !next.planMode && next.inheritPermissionMode && !this.observedInheritedMode && run) {
      const inherited = await readDefaultMode(this.cwd, run.effortScope.executableArgs);
      run.signal.throwIfAborted();
      requestSignal?.throwIfAborted();
      if (inherited) {
        // A CLI default of Plan provides no underlying mode to restore.
        next = normalizeClaudePermission(next, { mode: inherited === "plan" ? "default" : inherited,
          inheritPermissionMode: inherited === "plan" ? undefined : true });
        this.observedInheritedMode = true;
      }
    }
    requestSignal?.throwIfAborted();
    const before = sdkModeFor(this.current.mode, this.current.planMode);
    const after = sdkModeFor(next.mode, next.planMode);
    if (run && (before !== after || next.inheritPermissionMode !== this.current.inheritPermissionMode || this.current.permissionReport?.note)) {
      await run.q.setPermissionMode(after);
      run.signal.throwIfAborted();
      const init = await run.q.reinitialize().catch(() => undefined);
      run.signal.throwIfAborted();
      this.recordPermission(run, init, after);
      this.assertPermission();
    }
    run?.signal.throwIfAborted();
    this.current = { ...this.current, mode: next.mode, planMode: next.planMode };
    if (!next.inheritPermissionMode) delete this.current.inheritPermissionMode;
  }

  private recordPermission(run: ClaudeRun, init: Pick<Awaited<ReturnType<QueryLike["reinitialize"]>>, "current_permission_mode" | "sandbox_enabled"> | undefined, expected?: string) {
    const { mode, note } = confirmClaudeMode(init?.current_permission_mode, expected);
    this.current.permissionReport = {
      label: mode ?? "Unconfirmed permissions", mode, note,
      ...(mode === "plan" && { planning: true as const }),
      ...(init?.sandbox_enabled !== undefined && {
        policy: { sandboxEnabled: init.sandbox_enabled },
        details: [init.sandbox_enabled ? "Sandbox enabled" : "Sandbox disabled"],
      }),
    };
    if (!expected && mode) this.adoptPermissionMode(run, mode);
  }

  assertPermission() {
    const note = this.current.permissionReport?.note;
    if (note) throw new Error(note);
  }

  private async readInitSettings(run: ClaudeRun) {
    const q = run.q;
    let init: Awaited<ReturnType<QueryLike["reinitialize"]>> | undefined;
    try {
      init = await q.reinitialize();
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      if (!run.signal.aborted) this.host.warn(this.isUltracodeNotice(text) ? text : `Could not read Claude settings: ${text}`);
    }
    if (run.signal.aborted) return;
    this.recordPermission(run, init,
      !this.current.inheritPermissionMode || this.current.planMode ? sdkModeFor(this.current.mode, this.current.planMode) : undefined);
    const styles = SessionSettings.shape.availableOutputStyles.safeParse(init?.available_output_styles);
    const outputStyle = typeof init?.output_style === "string" && init.output_style ? init.output_style : undefined;
    const adapterOptions = mergeAdapterOptions(this.current.adapterOptions, { outputStyle });
    this.current = { ...this.current, fastModeState: init?.fast_mode_state,
      ...(adapterOptions ? { adapterOptions } : {}),
      availableOutputStyles: styles.data,
      fastModeDisabledReason: init ? init.fast_mode_disabled_reason : "status_unavailable" };
    if (!adapterOptions) delete this.current.adapterOptions;
  }

  isUltracodeNotice(text: string): boolean {
    return !this.isTeam && (/ultra[ _-]?code/i.test(text) || (!!boolOption(this.current, "ultracode") && /workflow/i.test(text)));
  }

  observePermission(run: ClaudeRun, mode: Parameters<typeof modeFromSdk>[0]) {
    const inherit = this.current.inheritPermissionMode && !this.current.planMode;
    const sandbox = this.current.permissionReport?.policy?.sandboxEnabled;
    this.recordPermission(run, { current_permission_mode: mode, sandbox_enabled: typeof sandbox === "boolean" ? sandbox : undefined },
      inherit ? undefined : sdkModeFor(this.current.mode, this.current.planMode));
    if (mode === "plan" && !this.current.planMode || this.isTeam && mode !== "plan" && this.current.planMode) this.adoptPermissionMode(run, mode);
    this.emitSettings();
  }

  private adoptPermissionMode(run: ClaudeRun, mode: Parameters<typeof modeFromSdk>[0]): void {
    const mapped = modeFromSdk(mode, this.isTeam);
    if (mapped === "plan" && (this.host.config().role === "inactiveTeamMember") && !this.isTeam) {
      // Without the team queue there is no relaunch before the next delivery.
      void this.queue(async () => {
        if (!run.signal.aborted) await run.q.setPermissionMode(sdkModeFor(this.current.mode, false));
      }).catch(err => this.deps.log("warn", "Could not restore team permission mode", { err: String(err) }));
      return;
    }
    if (mapped !== "plan") this.observedInheritedMode = true;
    // A queue-enabled member still reports actual CLI drift so the queue can
    // repair the launch before dispatching another message.
    const next = normalizeClaudePermission(this.current, { mode: mapped, planMode: mapped === "plan",
      inheritPermissionMode: this.current.inheritPermissionMode }, this.isTeam && mapped !== "plan");
    if (next.mode === this.current.mode && next.planMode === this.current.planMode) return;
    this.current = next;
    this.emitSettings();
  }

}
