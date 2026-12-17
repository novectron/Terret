import { filterEscalatingDefaultMode, resolveSettings, type PermissionMode as SdkPermissionMode } from "@anthropic-ai/claude-agent-sdk";
import { toTeamPermission, type ModeOption, type PermissionMode, type SessionSettings } from "@terret/protocol";

/** The SDK accepts these IDs directly in setPermissionMode. */
export const CLAUDE_MODES: ModeOption[] = [
  {
    id: "default",
    label: "Ask for approval",
    description: "Asks before editing files or running commands.",
    dangerous: false,
    native: "default",
  },
  {
    id: "acceptEdits",
    label: "Accept edits",
    description: "Edits files without asking. Still asks before running commands.",
    dangerous: false,
    native: "acceptEdits",
  },
  {
    id: "dontAsk",
    label: "Don't ask",
    description: "Denies actions that would otherwise ask for approval.",
    dangerous: false,
    native: "dontAsk",
  },
  {
    id: "plan",
    label: "Plan mode",
    description: "Researches and proposes a plan before making changes.",
    dangerous: false,
    native: "plan",
  },
  {
    id: "auto",
    preferred: true,
    label: "Auto",
    description: "A safety classifier approves routine actions and asks about risky ones.",
    dangerous: false,
    native: "auto",
  },
  {
    id: "bypassPermissions",
    label: "Bypass permissions",
    description: "Never asks. Can change anything on this computer.",
    dangerous: true,
    native: "bypassPermissions",
  },
];

export async function claudeModeOptions(cwd: string) {
  const layers = await resolveSettings({ cwd }).catch(() => undefined);
  const managed = layers?.sources.find(source => source.source === "managed")?.settings;
  return CLAUDE_MODES.map(mode => {
    const denied = mode.id === "bypassPermissions" && managed?.permissions?.disableBypassPermissionsMode === "disable"
      || mode.id === "auto" && managed?.disableAutoMode === "disable";
    return denied ? { ...mode, disabledReason: "Blocked by your organization's Claude Code policy." } : mode;
  });
}

export async function readDefaultMode(cwd: string, args?: readonly string[]) {
  // These launch overrides are outside the SDK's filesystem settings read.
  if (args?.some(arg => /^--(?:permission-mode|(?:allow-)?dangerously-skip-permissions|settings|setting-sources|managed-settings)(?:=|$)/.test(arg))) return;
  try {
    const resolved = await resolveSettings({ cwd });
    if (resolved.machinePolicy?.didNotLoad || resolved.sources.some(s => s.source === "managed" && s.settings.policyHelper)) return;
    return filterEscalatingDefaultMode(resolved).permissions?.defaultMode;
  } catch {
    return undefined;
  }
}

export function sdkModeFor(mode: PermissionMode, planMode: boolean) {
  return planMode ? "plan" : claudeMode(mode);
}

export const claudeTeamPermissions = {
  default: "ask", dontAsk: "ask", plan: "ask", acceptEdits: "auto-edit", auto: "auto", bypassPermissions: "full-access",
} as const;

export function modeFromSdk(mode: SdkPermissionMode, team: boolean): PermissionMode {
  return team && mode !== "plan" ? toTeamPermission(mode, claudeTeamPermissions) ?? mode : mode;
}

export function confirmClaudeMode(raw: unknown, expected?: string) {
  const mode = raw === "manual" ? "default" : raw;
  const reported = CLAUDE_MODES.some(option => option.id === mode) ? mode as SdkPermissionMode : undefined;
  const stricter = mode === "plan" || mode === "dontAsk" && expected !== "plan" ||
    mode === "default" && (expected === "acceptEdits" || expected === "auto") || expected === "bypassPermissions";
  return {
    mode: reported,
    note: !reported || expected && mode !== expected && !stricter
      ? "Claude Code did not confirm the requested permission mode. Choose a mode it can apply before sending." : undefined,
  };
}

/** The stored mode is the policy Claude returns to when Plan ends. */
export function normalizeClaudePermission(settings: SessionSettings, patch: Partial<SessionSettings> = {}, team = false): SessionSettings {
  const requested = patch.mode ?? settings.mode;
  const underlying = requested === "plan" ? settings.mode === "plan" ? "default" : settings.mode : requested;
  const planMode = !team && (patch.planMode ?? (requested === "plan" || settings.planMode));
  const next = { ...settings,
    mode: team ? underlying : claudeMode(underlying), planMode };
  if (!team && settings.mode === "plan" && requested === "plan") next.inheritPermissionMode = true;
  if (patch.mode !== undefined && patch.mode !== "plan") {
    if (!patch.inheritPermissionMode) delete next.inheritPermissionMode;
  }
  return next;
}

export function claudeMode(mode: PermissionMode) {
  switch (mode) {
    case "read-only":
    case "ask": return "default";
    case "auto-edit": return "acceptEdits";
    case "full-access": return "bypassPermissions";
    case "custom": throw new Error("Choose a Claude Code permission mode.");
    case "default":
    case "dontAsk":
    case "acceptEdits":
    case "plan":
    case "auto":
    case "bypassPermissions": return mode;
    default: throw new Error("Choose a Claude Code permission mode.");
  }
}
