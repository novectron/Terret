import { folderKey } from "@terret/platform";
import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import type { NativePermission, LaunchCatalog,
  PermissionMode, PermissionReport, SessionSettings } from "@terret/protocol";
import type { CodexRpc } from "./rpc.ts";
import type { ThreadStartResponse, ThreadStartParams, ThreadSettings } from "./generated/protocol.ts";
import { CODEX_MODES, sandboxPolicyFor, codexPolicyFor } from "./modes.ts";
import { approvalChoices, sandboxChoices } from "./setting-fields.ts";
import { collectPages, cursorPages } from "@terret/harness-api";

type Readback = Pick<ThreadStartResponse, "approvalPolicy" | "approvalsReviewer" | "activePermissionProfile" | "sandbox">;
export const CodexSandboxMode = z.enum(sandboxChoices);
const ApprovalReviewer = z.enum(["user", "auto_review"]);
const ApprovalPolicy = z.union([z.enum(approvalChoices), z.object({
  granular: z.strictObject({
    sandbox_approval: z.boolean(), rules: z.boolean(), skill_approval: z.boolean(),
    request_permissions: z.boolean(), mcp_elicitations: z.boolean(),
  }),
})]);

const blocked = "Blocked by your organization's Codex policy.";
const keys = { readOnly: "read-only", workspaceWrite: "workspace-write", dangerFullAccess: "danger-full-access", externalSandbox: "external" };
export const reviewer = (value: string) => value === "guardian_subagent" ? "auto_review" : value;

type LaunchPermission = Pick<ThreadStartParams, "sandbox" | "permissions" | "approvalPolicy" | "approvalsReviewer">;

export function launchPermission(settings: Pick<SessionSettings, "mode" | "nativePermission">): LaunchPermission {
  const choice = settings.nativePermission;
  if (settings.mode !== "custom") return codexPolicyFor(settings.mode);
  if (!choice) throw new Error("Select a Codex permission profile or set a custom permission policy.");
  const approvals = {
    approvalPolicy: ApprovalPolicy.optional().parse(choice.approvalPolicy),
    approvalsReviewer: ApprovalReviewer.optional().parse(choice.reviewer),
  };
  if (choice.kind === "profile") {
    if (typeof choice.id !== "string" || !choice.id.trim())
      throw new Error("Select a Codex permission profile.");
    return { ...approvals, permissions: choice.id.trim() };
  }
  if (choice.kind === "custom") {
    return {
      approvalPolicy: ApprovalPolicy.parse(choice.approvalPolicy),
      approvalsReviewer: ApprovalReviewer.parse(choice.reviewer),
      sandbox: CodexSandboxMode.parse(choice.sandbox),
    };
  }
  throw new Error("Unsupported Codex custom permission choice.");
}

export function turnPermission(settings: Pick<SessionSettings, "mode" | "nativePermission">) {
  const { sandbox, ...params } = launchPermission(settings);
  return { ...params, ...(sandbox && { sandboxPolicy: sandboxPolicyFor(sandbox) }) };
}

export function matchesPermission(actual: Readback, choice: LaunchPermission, preset = false) {
  return permissionReported(actual) && (!choice.sandbox || keys[actual.sandbox.type] === choice.sandbox)
    && (!preset || !!choice.sandbox && (!actual.activePermissionProfile || actual.activePermissionProfile.id.startsWith(":"))
      && isDeepStrictEqual(actual.sandbox, sandboxPolicyFor(choice.sandbox)))
    && (!choice.permissions || actual.activePermissionProfile?.id === choice.permissions)
    && (!choice.approvalPolicy || isDeepStrictEqual(actual.approvalPolicy, choice.approvalPolicy))
    && (!choice.approvalsReviewer || reviewer(actual.approvalsReviewer) === reviewer(choice.approvalsReviewer));
}

/** Codex lists a turn's runtime workspace roots among the sandbox's writable roots. Terret grants those itself, so they don't change the mode. */
export function withoutGrantedRoots<T extends Readback>(actual: T, granted: readonly string[]): T {
  const sandbox = actual.sandbox;
  if (sandbox?.type !== "workspaceWrite" || !granted.length) return actual;
  const keys = new Set(granted.map(folderKey));
  return { ...actual, sandbox: { ...sandbox, writableRoots: sandbox.writableRoots.filter(root => !keys.has(folderKey(root))) } };
}

export function permissionReported(actual?: Readback): actual is Readback {
  const sandbox = actual?.sandbox;
  return !!sandbox && ApprovalPolicy.safeParse(actual.approvalPolicy).success
    && ApprovalReviewer.safeParse(reviewer(actual.approvalsReviewer)).success
    && (sandbox.type === "dangerFullAccess" ||
      (sandbox.type === "externalSandbox" ? ["enabled", "restricted"].includes(sandbox.networkAccess) : typeof sandbox.networkAccess === "boolean")
      && (sandbox.type !== "workspaceWrite" || Array.isArray(sandbox.writableRoots)
        && typeof sandbox.excludeTmpdirEnvVar === "boolean" && typeof sandbox.excludeSlashTmp === "boolean"));
}

export function samePermission(left: Readback, right: Readback) {
  const normalize = (actual: Readback) => ({
    approvalPolicy: actual.approvalPolicy, reviewer: reviewer(actual.approvalsReviewer), profile: actual.activePermissionProfile?.id,
    sandbox: actual.sandbox.type === "workspaceWrite" ? { ...actual.sandbox, writableRoots: actual.sandbox.writableRoots.map(folderKey).sort() } : actual.sandbox,
  });
  return isDeepStrictEqual(normalize(left), normalize(right));
}

export function fromThreadSettings(settings: ThreadSettings): Readback {
  return { ...settings, sandbox: settings.sandboxPolicy };
}

const CodexPermissionPolicy = z.object({
  approvalPolicy: ApprovalPolicy.optional(), reviewer: ApprovalReviewer.optional(), sandbox: z.string().optional(),
  writableRoots: z.array(z.string()).optional(), networkAccess: z.boolean().optional(),
  excludeTmpdirEnvVar: z.boolean().optional(), excludeSlashTmp: z.boolean().optional(),
});

export function reportedCodexPolicy(report?: PermissionReport) {
  return CodexPermissionPolicy.parse(report?.policy ?? {});
}

export function effectivePermission(actual: Readback): { mode: PermissionMode; report: PermissionReport } {
  const sandbox = actual.sandbox;
  const profile = actual.activePermissionProfile?.id;
  const approvalPolicy = ApprovalPolicy.safeParse(actual.approvalPolicy).data;
  const approvalsReviewer = ApprovalReviewer.safeParse(reviewer(actual.approvalsReviewer)).data;
  const preset = CODEX_MODES.find(m => matchesPermission(actual, codexPolicyFor(m.id), true));
  const mode = preset ? preset.id : "custom";
  const policy = {
    approvalPolicy, reviewer: approvalsReviewer, sandbox: sandbox && keys[sandbox.type],
    writableRoots: sandbox?.type === "workspaceWrite" ? sandbox.writableRoots : undefined,
    networkAccess: sandbox?.type === "dangerFullAccess" ? true : sandbox && "networkAccess" in sandbox
      ? typeof sandbox.networkAccess === "boolean" ? sandbox.networkAccess : sandbox.networkAccess === "enabled" ? true
        : sandbox.networkAccess === "restricted" ? false : undefined : undefined,
    ...(sandbox?.type === "workspaceWrite" && { excludeTmpdirEnvVar: sandbox.excludeTmpdirEnvVar, excludeSlashTmp: sandbox.excludeSlashTmp }),
  };
  const details = [
    policy.sandbox && "Sandbox " + policy.sandbox,
    profile && "Profile " + profile,
    approvalPolicy && "Approval policy " + (typeof approvalPolicy === "string" ? approvalPolicy : JSON.stringify(approvalPolicy)),
    approvalsReviewer && "Reviewer " + approvalsReviewer,
    policy.networkAccess === undefined ? undefined : policy.networkAccess ? "Network allowed" : "Network restricted",
    policy.writableRoots?.length ? "Writable folders " + policy.writableRoots.join(", ") : undefined,
    policy.excludeTmpdirEnvVar ? "System temporary folder excluded" : undefined,
    policy.excludeSlashTmp ? "/tmp excluded" : undefined,
  ].filter((value): value is string => !!value);
  return { mode, report: { mode, label: preset?.label ?? "Custom", profile, details,
    policy: Object.fromEntries(Object.entries(policy).flatMap(([key, value]) => value === undefined ? [] : [[key, value]])),
    ...(!permissionReported(actual) && { note: "Codex did not report all active permission settings." }),
  } };
}

export async function permissionRequirements(rpc: CodexRpc) {
  return (await rpc.call("configRequirements/read", undefined, AbortSignal.timeout(4000))
    .catch(() => undefined))?.requirements;
}

export function deniedByPolicy(choice: ReturnType<typeof launchPermission>, policy: Awaited<ReturnType<typeof permissionRequirements>>) {
  if ((choice.sandbox && policy?.allowedSandboxModes && !policy.allowedSandboxModes.includes(choice.sandbox))
    || (choice.approvalPolicy && policy?.allowedApprovalPolicies && !policy.allowedApprovalPolicies.some(p => isDeepStrictEqual(p, choice.approvalPolicy)))
    || (choice.approvalsReviewer && policy?.allowedApprovalsReviewers && !policy.allowedApprovalsReviewers.some(r => reviewer(r) === choice.approvalsReviewer))
    || (choice.permissions && policy?.allowedPermissionProfiles?.[choice.permissions] === false)) return blocked;
}

export async function verifyPermissionChoice(rpc: CodexRpc, cwd: string, settings: Pick<SessionSettings, "mode" | "nativePermission">) {
  const choice = launchPermission(settings);
  const deny = deniedByPolicy(choice, await permissionRequirements(rpc));
  if (deny) throw new Error(deny);
  if (choice.permissions) {
    for await (const page of permissionProfiles(rpc, cwd)) {
      const profile = page.find(row => row.id === choice.permissions);
      if (!profile) continue;
      if (!profile.allowed) throw new Error(blocked);
      return choice;
    }
    throw new Error("Codex did not report that permission profile.");
  }
  return choice;
}

function permissionProfiles(rpc: CodexRpc, cwd: string) {
  const signal = AbortSignal.timeout(4000);
  return cursorPages(cursor => rpc.call("permissionProfile/list", { cwd, cursor }, signal));
}

export async function codexLaunchCatalog(rpc: CodexRpc, cwd: string) {
  const timeout = () => AbortSignal.timeout(4000);
  const [policy, profiles, providers, features] = await Promise.all([
    permissionRequirements(rpc),
    collectPages(permissionProfiles(rpc, cwd)).catch(() => undefined),
    rpc.call("modelProvider/list", {}, timeout()).catch(() => undefined),
    collectPages(cursorPages(cursor => rpc.call("experimentalFeature/list", { cursor }, timeout())))
      .catch(() => undefined),
  ]);
  const modes = CODEX_MODES.map(mode => ({ ...mode, disabledReason: deniedByPolicy(codexPolicyFor(mode.id), policy) }));
  const permissionChoices = {
    ...(policy?.allowedSandboxModes && { sandbox: policy.allowedSandboxModes }),
    ...(policy?.allowedApprovalPolicies && { approvalPolicy: policy.allowedApprovalPolicies }),
    ...(policy?.allowedApprovalsReviewers && { reviewer: [...new Set(policy.allowedApprovalsReviewers.map(reviewer))]
      .flatMap(r => ApprovalReviewer.safeParse(r).data ?? []) }),
  };
  const launch: LaunchCatalog = {
    // Codex names its built-in profiles with a leading colon (":read-only", ":workspace"). They are the presets
    // the menu already lists, so only the user's own named profiles are offered.
    permissionProfiles: profiles?.filter(row => !row.id.startsWith(":")).map(row => ({ id: row.id, description: row.description ?? undefined,
      disabledReason: row.allowed ? undefined : blocked })),
    providers: providers?.data.map(row => ({ id: row.id, label: row.name })),
    features: features?.map(row => row.name),
    ...(policy?.allowedWebSearchModes && { webSearch: policy.allowedWebSearchModes.filter(mode => mode !== "indexed") }),
    ...(Object.keys(permissionChoices).length && { permissionChoices }),
  };
  return { modes, launch };
}

export const customPermissionEditor: import("@terret/protocol").CustomPermissionEditor = {
  profileLabel: "Permission profile",
  customLabel: "Custom sandbox",
  fields: [
    {
      key: "sandbox",
      label: "Sandbox",
      hideWhenProfile: true,
      defaultValue: "read-only",
      choices: sandboxChoices.map(value => ({ id: value, label: value, value })),
    },
    {
      key: "approvalPolicy",
      label: "Approval policy",
      inheritLabel: "CLI default",
      defaultValue: "on-request",
      choices: [
        ...approvalChoices.map(value => ({ id: value, label: value, value })),
        {
          id: "granular",
          label: "granular",
          value: { granular: { sandbox_approval: false, rules: true, skill_approval: true, request_permissions: true, mcp_elicitations: true } },
          flagGroup: {
            key: "granular",
            labels: {
              sandbox_approval: "sandbox approval", rules: "rules", skill_approval: "skill approval",
              request_permissions: "request permissions", mcp_elicitations: "mcp elicitations",
            },
          },
        },
      ],
    },
    {
      key: "reviewer",
      label: "Review approvals",
      inheritLabel: "CLI default",
      defaultValue: "user",
      choices: [{ id: "user", label: "Ask me", value: "user" }, { id: "auto_review", label: "Guardian", value: "auto_review" }],
    },
  ],
};

export function permissionCliArgs(choice: NativePermission) {
  const settings = launchPermission({ mode: "custom", nativePermission: choice });
  return [
    ...(settings.permissions ? ["-c", "default_permissions=" + JSON.stringify(settings.permissions)] : ["--sandbox", settings.sandbox!]),
    ...(settings.approvalPolicy ? ["-c", "approval_policy=" + (typeof settings.approvalPolicy === "string"
      ? JSON.stringify(settings.approvalPolicy)
      : "{ granular = { " + Object.entries(settings.approvalPolicy.granular).map(([key, value]) => key + " = " + value).join(", ") + " } }")] : []),
    ...(settings.approvalsReviewer ? ["-c", "approvals_reviewer=" + JSON.stringify(settings.approvalsReviewer)] : []),
  ];
}
