import { Button, IconButton } from "../ui/primitives.tsx";
import { needsSandboxSetup, binding, PermissionMode, type HarnessInfo, type SessionSettings, type SessionSummary } from "@terret/protocol";
import { ArrowUp, Square } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { reviewDisabled, SessionReviewSheet } from "../panels/ReviewAction.tsx";
import { useShortcutOverrides } from "../state/shortcuts.ts";
import { ComposerAddMenu } from "./ComposerAddMenu.tsx";
import { AgentOptions } from "./AgentOptions.tsx";
import { ModePicker, permissionLabel } from "./ModePicker.tsx";
import { ComposerPicker } from "./ComposerPicker.tsx";
import { useConnection } from "../state/connection.ts";
import type { ComposerAdapter } from "../state/composer-adapters.ts";
import { useWorkspace, type useCatalog } from "../state/workspace.ts";
import type { ComposerTarget } from "./Composer.tsx";
import { openSandboxSetup } from "./cli-terminal.ts";
import { permissionModes } from "./provider-model.ts";
import { CustomPermissions, SessionLaunchOptions, WorkspaceFolders } from "./WorkspaceOptions.tsx";
import { useModelSelection } from "./use-model-selection.ts";

export function ComposerToolbar({ addMenu, permission, picker, workspaceSheets, reviewSession, working, sending, connected,
  interrupt, shellMode, stopCommand, onStop, reasonId, blocked, onSend,
}: {
  addMenu: Omit<ComponentProps<typeof ComposerAddMenu>, "compact" | "permission">; permission: ComponentProps<typeof ModePicker>;
  picker: ComponentProps<typeof ComposerPicker>; workspaceSheets: ReactNode; reviewSession?: SessionSummary;
  working: boolean; sending: boolean; connected: boolean; interrupt?: () => void;
  shellMode: boolean; stopCommand?: () => void; onStop?: () => void; reasonId?: string; blocked?: string; onSend(): void;
}) {
  const overrides = useShortcutOverrides();
  const [reviewOpen, setReviewOpen] = useState(false);
  const controls = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(Infinity);
  useLayoutEffect(() => {
    const row = controls.current!;
    setWidth(row.clientWidth);
    const observer = new ResizeObserver(() => setWidth(row.clientWidth));
    observer.observe(row);
    return () => observer.disconnect();
  }, []);
  const compact = width < (working ? 680 : 560);
  return <div ref={controls} className="composer-controls">
    <ComposerAddMenu {...addMenu} permission={permission} compact={compact} />
    {workspaceSheets}
    {reviewOpen && reviewSession && <SessionReviewSheet session={reviewSession} close={() => setReviewOpen(false)} />}
    {!compact && !!permission.modes.length && <ModePicker {...permission} />}
    {reviewSession && <Button disabled={!connected || working || sending || reviewDisabled(reviewSession)}
      onClick={() => setReviewOpen(true)}>Review</Button>}
    <div className="composer-spacer" />
    <ComposerPicker {...picker} />
    {!compact && interrupt && <Button className="composer-interrupt"
      title={"Interrupt and send (" + binding("interrupt", overrides) + ")"} disabled={!!blocked} onClick={interrupt}>Interrupt and send</Button>}
    {stopCommand ? <Button variant="filled" className="btn-round" onClick={stopCommand}>Stop command</Button>
      : working && onStop && !shellMode ? <IconButton variant="filled" round label="Stop"
        title={"Stop (" + binding("stop", overrides) + ")"} onClick={onStop}><Square size={12} fill="currentColor" /></IconButton>
      : <IconButton variant="filled" round label={shellMode ? "Run shell command" : "Send"}
        aria-describedby={reasonId} title={blocked || (shellMode ? "Run shell command" : "Send") + " (" + binding("send", overrides) + ")"}
        disabled={!!blocked} onClick={onSend}><ArrowUp size={16} strokeWidth={2} /></IconButton>}
  </div>;
}

export function useComposerControls({ target, info, adapter, harness, harnesses, cwd, catalogState, settings, inheritedMode,
  onSettings, setError, showError }: {
  target: ComposerTarget; info?: HarnessInfo; adapter: ComposerAdapter; harness: string; harnesses: HarnessInfo[]; cwd: string | null; catalogState: ReturnType<typeof useCatalog>;
  settings: SessionSettings; inheritedMode?: SessionSettings["mode"];
  onSettings?(patch: Partial<SessionSettings>): void | Promise<unknown>;
  setError(message: string | null): void; showError(error: unknown): void;
}) {
  const isNew = target.kind === "new";
  const working = !isNew && target.working;
  const archived = !isNew && target.archived;
  const team = !isNew && target.teamMember;
  const presentation = info?.capabilities.presentation;
  const catalog = catalogState?.catalog ?? null;
  const [sheet, setSheet] = useState<"launch" | "folders" | "permissions">();
  const close = () => setSheet(undefined);
  const { updateDraft } = useWorkspace.getState();
  const defaultCwd = useConnection(s => s.server?.dataDir);
  const connected = useConnection(s => s.state === "open");
  const applySettings = async (patch: Partial<SessionSettings>) => {
    if (isNew) updateDraft(patch);
    else await onSettings?.(patch);
  };
  const change = (patch: Partial<SessionSettings>) => {
    setError(null);
    if (patch.model === undefined && settings.suspendedControls) {
      const parked = { ...settings.suspendedControls };
      if (patch.effort !== undefined) delete parked.effort;
      if (patch.adapterOptions && parked.adapterOptions) {
        const remaining = { ...parked.adapterOptions };
        for (const key of Object.keys(patch.adapterOptions)) delete remaining[key];
        if (Object.keys(remaining).length) parked.adapterOptions = remaining;
        else delete parked.adapterOptions;
      }
      patch = { ...patch, suspendedControls: parked };
    }
    void applySettings(patch).catch(err => {
      if (adapter.probeDraftModel && patch.model !== undefined) useWorkspace.getState().invalidateCatalogs(harness);
      showError(err);
    });
  };

  const { model, effectiveModel, pendingModel, pickerContext, options, setModelPickerOpen, selectPickerModel, modelError } =
    useModelSelection({ adapter, harness, cwd, settings, catalog, revision: catalogState?.revision, isNew, team, change, clearError: () => setError(null) });
  const modes = permissionModes(catalog, model, team, presentation);
  const reportedMode = !team && settings.permissionReport ? PermissionMode.safeParse(settings.permissionReport.mode).data : undefined;
  const permissionMode = reportedMode ?? (settings.planMode && !team ? adapter.permissionMenu?.planMode ?? settings.mode
    : isNew && settings.mode !== "custom" ? inheritedMode : settings.mode);
  const sandbox = presentation?.sandbox;
  const sandboxState = !team ? catalog?.windowsSandbox : undefined;
  const sandboxBlocked = needsSandboxSetup(sandboxState);
  const setupCwd = cwd ?? defaultCwd;
  useEffect(() => {
    if (!connected || !sandboxBlocked) return;
    const recheck = () => useWorkspace.getState().invalidateCatalogs(harness);
    window.addEventListener("focus", recheck);
    return () => window.removeEventListener("focus", recheck);
  }, [connected, sandboxBlocked, harness]);
  const customPermission = (nativePermission: NonNullable<SessionSettings["nativePermission"]>) =>
    applySettings({ mode: "custom", nativePermission });
  const permission = {
    ...(!team && !isNew && { report: settings.permissionReport }),
    ...(!team && presentation?.customPermissionEditor && { choice: settings.nativePermission, profiles: catalog?.launch?.permissionProfiles,
      ...(!archived && !working && { onProfile: (id: string) => {
        void customPermission({ kind: "profile", id }).catch(showError);
      }, onCustom: () => setSheet("permissions") }),
    }),
    modes, mode: permissionMode, label: settings.permissionReport?.note && !reportedMode ? settings.permissionReport.label
      : permissionMode === "custom" ? settings.permissionReport?.label ?? (settings.nativePermission?.kind === "profile" ? settings.nativePermission.id : "Custom permissions")
      : permissionLabel(permissionMode, team ? modes : catalog?.modes, presentation?.inheritedPermissionLabel),
    icons: presentation?.permissionIcons, sandbox: sandboxState && sandbox && { ...sandbox, readiness: sandboxState },
    onSetup: sandboxBlocked && setupCwd && info?.terminalCommands.sandboxSetupNote ? () => void openSandboxSetup(info, setupCwd, isNew && !!cwd,
      target.kind === "session" ? target.sessionId : undefined).catch(showError) : undefined,
    onChange: (mode: SessionSettings["mode"]) => change(!team && adapter.permissionMenu ? adapter.permissionMenu.choose(mode, settings.planMode) : { mode, ...(isNew && { nativePermission: undefined }) }),
  };
  const workspaceAction: "launch" | "folders" | undefined = !team && !archived ? isNew && presentation?.launchFields?.length ? "launch"
    : !isNew && info?.capabilities.workspaceFolders ? "folders" : undefined : undefined;
  const workspaceSheets = <>
    {!isNew && !archived && !team && !!catalog?.sessionOptions?.length &&
      <AgentOptions options={catalog.sessionOptions} values={settings.adapterOptions} change={change} />}
    {sheet === "folders" && target.kind === "session" &&
      <WorkspaceFolders sessionId={target.sessionId} blocked={working || !!archived} close={close} />}
    {sheet === "launch" && presentation?.launchFields &&
      <SessionLaunchOptions key={harness} harness={harness} fields={presentation.launchFields}
        catalog={catalog?.launch} value={settings.launch} close={close} apply={launch => updateDraft({ launch })} />}
    {sheet === "permissions" && presentation?.customPermissionEditor &&
      <CustomPermissions key={harness} catalog={catalog?.launch} editor={presentation.customPermissionEditor}
        settings={settings} apply={customPermission} close={close} />}
  </>;
  const picker: ComponentProps<typeof ComposerPicker> = {
    harness, harnesses, onHarness: isNew ? id => updateDraft({ harness: id }) : undefined,
    options, onChange: change, onModel: choice => void selectPickerModel(choice),
    label: pendingModel ? "Checking " + pendingModel + "…" : catalogState?.loading && !catalog ? "Loading…" : effectiveModel,
    onOpenChange: isNew ? setModelPickerOpen : undefined,
  };
  return { applySettings, toolbar: { permission, picker, workspaceSheets },
    workspace: workspaceAction && { kind: workspaceAction, run: () => setSheet(workspaceAction) },
    modelError, retryModel: () => { if (modelError) void selectPickerModel(modelError.choice); }, pendingModel, pickerContext };

}
