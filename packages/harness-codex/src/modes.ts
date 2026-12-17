import { type ModeOption, type PermissionMode } from "@terret/protocol";
import { reviewer } from "./permissions.ts";
import type { CodexConnection } from "./connection.ts";
import type { ConfigReadResponse, SandboxMode, SandboxPolicy } from "./generated/protocol.ts";

/** Approval and sandbox presets for Codex. */
const presets = [
  {
    id: "read-only",
    label: "Read only",
    description: "Can read files and answer questions. Asks before changing anything.",
    dangerous: false,
    policy: { approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: "read-only" },
  },
  {
    id: "ask",
    label: "Ask for approval",
    description: "Works in this folder. Asks before going outside it or using the network.",
    dangerous: false,
    policy: { approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: "workspace-write" },
  },
  {
    id: "auto",
    preferred: true,
    label: "Approve for me",
    description: "Like Ask for approval, but a reviewer agent decides instead of you.",
    dangerous: false,
    policy: { approvalPolicy: "on-request", approvalsReviewer: "auto_review", sandbox: "workspace-write" },
  },
  {
    id: "full-access",
    label: "Full access",
    description: "No sandbox and no approvals. Can change anything on this computer.",
    dangerous: true,
    policy: { approvalPolicy: "never", approvalsReviewer: "user", sandbox: "danger-full-access" },
  },
] as const;

export const presetIds = presets.map(({ id }) => id);
export const defaultCodexMode = "ask";
export const CODEX_MODES: ModeOption[] = presets.map(({ policy, ...mode }) => ({ ...mode,
  native: ["approval: " + policy.approvalPolicy, policy.approvalsReviewer === "auto_review" && "reviewer: " + policy.approvalsReviewer,
    "sandbox: " + policy.sandbox].filter(Boolean).join(" · "),
}));

export async function windowsSandbox({ init, rpc }: CodexConnection) {
  if (init.platformOs !== "windows") return;
  const result = await rpc.call("windowsSandbox/readiness", undefined, AbortSignal.timeout(5000)).catch(() => null);
  return result?.status;
}
/** A file setting can suggest a draft label, but every live thread reads back its policy. */
export function configuredDefaults(config?: ConfigReadResponse["config"]) {
  const configuredReviewer = config?.approvals_reviewer && reviewer(config.approvals_reviewer);
  const workspace = config?.sandbox_workspace_write;
  const customWorkspace = config?.sandbox_mode === "workspace-write" &&
    (workspace?.network_access || workspace?.writable_roots?.length || workspace?.exclude_tmpdir_env_var || workspace?.exclude_slash_tmp);
  const preset = config?.approval_policy && config.sandbox_mode && !config.default_permissions && !customWorkspace
    ? CODEX_MODES.find(option => {
      const policy = codexPolicyFor(option.id);
      return policy.approvalPolicy === config.approval_policy && policy.sandbox === config.sandbox_mode &&
        (!configuredReviewer || configuredReviewer === policy.approvalsReviewer);
    }) : undefined;
  const defaultMode = preset?.id ?? (config?.default_permissions || config?.approval_policy && config?.sandbox_mode ? "custom" as const : undefined);
  return { configuredModel: config?.model ?? undefined, defaultMode };
}

/** Codex settings updates take a complete sandbox policy. */
export function sandboxPolicyFor(sandbox: SandboxMode): SandboxPolicy {
  switch (sandbox) {
    case "read-only":
      return { type: "readOnly", networkAccess: false };
    case "workspace-write":
      return { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
    case "danger-full-access":
      return { type: "dangerFullAccess" };
  }
}

/** The app-server and interactive CLI must open a session with the same permissions. */
export function codexPolicyFor(mode: PermissionMode) {
  const preset = presets.find(({ id }) => id === (mode === "auto-edit" ? defaultCodexMode : mode));
  if (!preset) throw new Error("Choose a Codex permission preset.");
  return preset.policy;
}
