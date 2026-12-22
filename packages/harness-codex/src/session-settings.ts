import type { SessionConfig } from "@terret/harness-api";
import { mergeAdapterOptions, type SessionSettings } from "@terret/protocol";
import type { CodexConnection } from "./connection.ts";
import { updateEffortState, type EffortState } from "./effort.ts";
import type { ConfigReadResponse, ThreadSettings } from "./generated/protocol.ts";
import { launchFor } from "./launch-settings.ts";
import { configLayers } from "./native-settings.ts";
import { reportedCodexPolicy } from "./permissions.ts";
import { SessionEffort } from "./session-effort.ts";
import { SessionPermissions } from "./session-permissions.ts";
import type { launchThread, sessionRole } from "./thread-launch.ts";

type SettingsHost = {
  config: () => SessionConfig;
  role: () => ReturnType<typeof sessionRole>;
  connection: () => CodexConnection | undefined;
  cwd: () => string;
  threadId: () => string;
  closed: () => boolean;
  assertOpen: () => void;
  busy: () => boolean;
  updated: (settings: SessionSettings) => void;
};

export class CodexSessionSettings {
  private current: SessionSettings;
  private permissions = new SessionPermissions();
  private readonly effort: SessionEffort;

  private readonly host: SettingsHost;

  constructor(config: SessionConfig, host: SettingsHost) {
    this.host = host;
    const solo = (config.role ?? "solo") === "solo";
    const adapterOptions = mergeAdapterOptions(undefined, {
      ...(solo && config.options?.adapterOptions?.reasoningSummary !== undefined && { reasoningSummary: config.options.adapterOptions.reasoningSummary }),
      ...(config.role !== "teamMember" && config.options?.adapterOptions?.serviceTier !== undefined && { serviceTier: config.options.adapterOptions.serviceTier }),
    });
    this.current = {
      suspendedControls: config.options?.suspendedControls,
      model: (solo ? launchFor(config.options?.launch)?.model : undefined) ?? config.model ?? null,
      effort: config.effort ?? null,
      mode: config.mode,
      ...(solo && {
        launch: config.options?.launch, nativePermission: config.options?.nativePermission, extraRoots: config.folders?.extraRoots,
      }),
      planMode: solo && (config.planMode ?? false),
      ...(solo && config.options?.inheritPermissionMode && { inheritPermissionMode: true }),
      ...(adapterOptions && { adapterOptions }),
    };
    this.effort = new SessionEffort(config.effortState?.read() as EffortState | undefined, (state, settings) => host.config().effortState?.save(state, settings));
  }

  private get conn() { return this.host.connection(); }
  private get closed() { return this.host.closed(); }
  private get cwd() { return this.host.cwd(); }
  private get solo() { return this.host.role() === "solo"; }
  private get team() { return this.host.role() === "teamMember"; }
  private get needsRestart() { return !this.conn || this.conn.rpc.closed; }
  get extraRoots() { return this.current.extraRoots ?? []; }

  reset() {
    this.permissions = new SessionPermissions();
    this.effort.invalidate();
  }

  applyRole() {
    if (this.team) this.current.planMode = false;
  }

  launchArguments() {
    return { selected: this.current, permissions: this.permissions };
  }

  async adopt({ response, mode, planMode, resumed, snapshot }: Awaited<ReturnType<typeof launchThread>>) {
    this.permissions.adopt(response, this.current);
    this.effort.adopt(response, planMode);
    if (this.current.inheritPermissionMode) this.current.mode = mode;
    const initialEffort = !resumed && !this.effort.resetReason && !this.current.effort ? response.reasoningEffort : undefined;
    if (snapshot) await this.readEffortDefaults(snapshot, initialEffort ?? undefined).catch(() => {});
  }

  readback(native: Parameters<SessionPermissions["readback"]>[0]) {
    this.permissions.readback(native);
  }

  grantRoots(roots: string[], accepted: boolean) {
    this.permissions.grant(roots, accepted);
  }

  async prepare(conn: CodexConnection, cwd: string, planMode?: boolean) {
    const selected = this.current;
    const effort = await this.effort.prepare(conn, cwd, selected, this.team, planMode);
    return { params: effort.params, accepted: () => {
      const planChanged = planMode !== undefined && this.current.planMode === selected.planMode && planMode !== selected.planMode;
      if (planChanged) this.current = { ...this.current, planMode };
      if (effort.accepted(this.current) || planChanged) this.publish();
    } };
  }

  private publish() { this.host.updated(this.settings()); }

  permissionReport() {
    if (this.solo) return this.permissions.report(this.current);
  }

  private requireConn() {
    const conn = this.conn;
    if (!conn || conn.rpc.closed) throw new Error("Codex is disconnected.");
    return conn;
  }

  async readSettingsLayers() {
    const layers = await configLayers(this.requireConn().rpc, this.cwd);
    const report = this.permissionReport();
    if (!report) return layers;
    const facts = reportedCodexPolicy(report);
    const values = {
      Sandbox: facts.sandbox ?? "Unconfirmed", Reviewer: facts.reviewer ?? "Unconfirmed",
      "Approval policy": facts.approvalPolicy ? JSON.stringify(facts.approvalPolicy) : "Unconfirmed",
      ...(report.profile && { "Permission profile": report.profile }),
      ...(facts.writableRoots && { "Writable folders": facts.writableRoots }),
    };
    return [{ kind: "effective" as const, label: "Active thread permissions", values, overridden: {}, note: report.note }, ...layers];
  }

  settings(): SessionSettings {
    return {
      ...this.current,
      permissionReport: this.permissionReport(),
      ...this.effort.settings(this.current),
    };
  }

  async refreshEffort(): Promise<void> {
    if (this.needsRestart) return;
    const previous = this.effort.inherited;
    await this.readEffortDefaults().catch(() => {});
    if (this.closed) return;
    const next = this.effort.inherited;
    if (!this.current.effort && next && next !== previous && next !== this.effort.appliedEffort) {
      this.effort.save({ ...this.effort.state, resetPending: true });
    }
    this.publish();
  }

  async update(patch: Partial<SessionSettings>): Promise<SessionSettings> {
    if ((patch.mode !== undefined || patch.nativePermission) && this.solo) {
      await this.changePermission({ ...this.current, ...patch });
      patch = { ...patch, mode: this.current.mode, nativePermission: this.current.nativePermission };
    } else if (patch.mode !== undefined) {
      await this.permissions.checkSandbox(this.requireConn(), { ...this.current, ...patch }, patch.mode, true);
    }
    // Applied lazily: the next turn/start carries any changed overrides.
    const effortState = updateEffortState(this.effort.state, this.current, patch);
    const modelChanged = patch.model !== undefined && patch.model !== this.current.model;
    if (modelChanged || patch.effort !== undefined) this.effort.invalidate();
    const nextAdapterOptions = mergeAdapterOptions(this.current.adapterOptions, patch.adapterOptions);
    const nextSuspended = patch.suspendedControls ? {
      ...this.current.suspendedControls,
      ...patch.suspendedControls,
      adapterOptions: mergeAdapterOptions(this.current.suspendedControls?.adapterOptions, patch.suspendedControls.adapterOptions),
    } : undefined;
    if (nextSuspended && !nextSuspended.adapterOptions) delete nextSuspended.adapterOptions;
    const next: SessionSettings = {
      ...this.current,
      ...patch,
      ...(nextSuspended && { suspendedControls: nextSuspended }),
    };
    if (nextAdapterOptions) next.adapterOptions = nextAdapterOptions;
    else delete next.adapterOptions;
    if (patch.mode !== undefined) delete next.inheritPermissionMode;
    if (patch.model !== undefined && next.launch?.harness === "codex") next.launch = { ...next.launch, model: undefined };
    if (effortState) this.effort.save(effortState as EffortState, next);
    this.current = next;
    if ((modelChanged || patch.effort === null) && !this.needsRestart) {
      await this.readEffortDefaults().catch(() => {});
    }
    this.publish();
    return this.settings();
  }

  assertPermission() {
    this.permissions.assert(this.current);
  }

  get teamPermissionCurrent() { return this.solo || this.permissions.updating || this.permissions.matches(this.current); }

  refreshTeamPermission() { return this.changePermission(this.current); }

  checkActiveSandbox() {
    if (!this.permissions.sandbox || this.permissions.sandbox === "ready") return;
    return this.permissions.checkSandbox(this.requireConn(), this.current, this.current.mode, true);
  }

  private async changePermission(next: SessionSettings) {
    const conn = this.requireConn();
    const permissions = this.permissions;
    try {
      await permissions.change(conn, this.host.threadId(), this.cwd, next, this.host.busy(), () => {
        this.host.assertOpen();
        if (conn.rpc.closed || conn !== this.conn) throw new Error("Codex disconnected while changing permissions.");
        this.current = { ...this.current, mode: next.mode, nativePermission: next.mode === "custom" ? next.nativePermission : undefined };
        delete this.current.inheritPermissionMode;
      });
    } catch (error) {
      if (this.solo && permissions === this.permissions && permissions.failed) this.publish();
      throw error;
    }
  }

  private async readEffortDefaults(snapshot?: ConfigReadResponse, initialEffort?: string) {
    const conn = this.requireConn();
    return this.effort.readDefaults(conn, this.cwd, this.current, snapshot, initialEffort);
  }

  updated(settings: ThreadSettings) {
    const mode = this.permissions.updated(settings);
    const reportChanged = this.solo && !this.permissions.updating;
    if (reportChanged && this.current.inheritPermissionMode) this.current.mode = mode;
    if (this.effort.updated(settings, !this.team) || reportChanged) this.publish();
  }
}
