import { folderKey } from "@terret/platform";
import { launchFor } from "./launch-settings.ts";
import { type PersistenceHandle, type SessionConfig } from "@terret/harness-api";
import { type EffectiveWorkspace, type ForkPoint, ReasoningSummaryLevel, type SessionSettings } from "@terret/protocol";
import { readCodexConfig } from "./codex-config.ts";
import type { CodexConnection } from "./connection.ts";
import type { ConfigReadResponse, ThreadResumeParams, ThreadResumeResponse, ThreadStartResponse, TurnStartParams } from "./generated/protocol.ts";
import { mcpOverrides, readMcpDefaults } from "./mcp.ts";
import { windowsSandbox, codexPolicyFor } from "./modes.ts";
import { effectivePermission, verifyPermissionChoice } from "./permissions.ts";
import { missingThread, threadWriterBusy, type CodexRpc } from "./rpc.ts";
import type { SessionPermissions } from "./session-permissions.ts";

export function sessionRole(config: SessionConfig) {
  return config.role ?? "solo";
}

export function turnContext(config: SessionConfig): TurnStartParams["additionalContext"] {
  if (config.soloInstructions) return { terret_solo: { kind: "application", value: config.soloInstructions() } };
  if (config.teamInstructions) return Object.fromEntries(config.teamInstructions.map((value, i) =>
    ["terret_team_" + String(i + 1).padStart(2, "0"), { kind: "application", value }]));
}

export function sessionMcpDefaults(config: SessionConfig, snapshot?: ConfigReadResponse) {
  if (snapshot) return new Map([...readMcpDefaults(snapshot)].filter(([name]) =>
    /^[\w-]+$/.test(name) && !config.toolServers?.some(tool => tool.name === name)));
}

export function sessionMcpOverrides(config: SessionConfig, role: ReturnType<typeof sessionRole>, snapshot?: ConfigReadResponse) {
  if (!config.mcpChoices || role === "teamMember") return;
  let defaults: ReturnType<typeof sessionMcpDefaults>;
  try { defaults = sessionMcpDefaults(config, snapshot); }
  catch { /* An unreadable config must not retire a saved choice. */ }
  config.onMcpConfigRead?.(defaults);
  return mcpOverrides(config.mcpChoices, defaults);
}

export async function launchThread(conn: CodexConnection, config: SessionConfig, cwd: string, current: SessionSettings,
  role: ReturnType<typeof sessionRole>, permissions: SessionPermissions, threadId?: string) {
  const { rpc } = conn;
  const [sandbox, snapshot] = await Promise.all([
    windowsSandbox(conn),
    readCodexConfig(rpc, cwd).catch(() => undefined),
  ]);
  permissions.sandbox = sandbox;
  const solo = role === "solo";
  const launch = solo ? launchFor(current.launch) : undefined;
  const features = Object.fromEntries(Object.entries(launch?.features ?? {}).map(([name, value]) => ["features." + name, value]));
  const launchOverrides = { ...features, ...(launch?.webSearch && { web_search: launch.webSearch }) };
  const roots = config.folders && [cwd, ...config.folders.extraRoots];
  const options = { cwd, ...(roots && { runtimeWorkspaceRoots: roots }), ...(launch?.model && { model: launch.model }),
    ...(launch?.provider && { modelProvider: launch.provider }) };
  const inherit = solo && !!current.inheritPermissionMode;

  if (threadId !== undefined) {
    if (role === "teamMember") await permissions.checkSandbox(conn, current);
    try {
      const explicit = !current.inheritPermissionMode ? await verifyPermissionChoice(rpc, cwd, current) : undefined;
      const overrides = { ...sessionMcpOverrides(config, role, snapshot), ...launchOverrides };
      const params: ThreadResumeParams = { threadId, ...options, excludeTurns: true,
        config: Object.keys(overrides).length ? overrides : undefined, ...explicit, developerInstructions: config.instructions };
      const response = await resumeThread(conn, params);
      confirmThread(response, cwd, roots, launch?.provider);
      return { response, mode: effectivePermission(response).mode, planMode: response.collaborationMode?.mode === "plan", resumed: true, snapshot };
    } catch (error) {
      if (!config.mayStartFresh || !missingThread(error, "thread/resume", threadId)) throw error;
    }
  }

  // Sandbox readiness depends on filesystem enforcement, independent of the approval reviewer.
  if (config.options?.nativePermission?.kind !== "profile" || config.options?.nativePermission.id !== ":danger-full-access") {
    const mode = inherit ? snapshot?.config.sandbox_mode === "danger-full-access" ? "full-access" : "ask" : config.mode;
    await permissions.checkSandbox(conn, current, mode);
  }
  const explicit = !inherit && solo ? await verifyPermissionChoice(rpc, cwd, current) : undefined;
  const reasoningSummary = ReasoningSummaryLevel.unwrap().safeParse(config.options?.adapterOptions?.reasoningSummary).data;
  const serviceTier = config.options?.adapterOptions?.serviceTier;
  const startConfig = { ...sessionMcpOverrides(config, role, snapshot), ...launchOverrides,
    ...(solo && reasoningSummary && { model_reasoning_summary: reasoningSummary }),
    ...(solo && config.effort && { model_reasoning_effort: config.effort }),
  };
  const response = await rpc.call("thread/start", {
    ...options, model: launch?.model ?? config.model ?? null,
    ...(explicit ?? (!inherit && !solo ? codexPolicyFor(config.mode) : {})),
    ...(solo && serviceTier !== undefined && (typeof serviceTier === "string" || serviceTier === null) && { serviceTier: serviceTier ?? "default" }),
    ...(Object.keys(startConfig).length && { config: startConfig }),
    developerInstructions: config.instructions ?? null,
    serviceName: "terret",
  });
  confirmThread(response, cwd, roots, launch?.provider);
  return { response, mode: inherit ? effectivePermission(response).mode : config.mode, planMode: false, resumed: false, snapshot };
}

async function resumeThread({ rpc }: CodexConnection, params: ThreadResumeParams) {
  // An app-server can still own the writer while it shuts down, even with immediate unload.
  for (let attempt = 0; ; attempt++) {
    try { return await rpc.call("thread/resume", params); }
    catch (error) {
      if (attempt >= 15 || !threadWriterBusy(error)) throw error;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
}

function confirmThread(response: ThreadStartResponse | ThreadResumeResponse, cwd: string, roots?: string[], provider?: string) {
  if (provider && response.modelProvider !== provider) throw new Error("Codex did not confirm the requested model provider.");
  if (roots && (folderKey(response.cwd) !== folderKey(cwd) || roots.length !== response.runtimeWorkspaceRoots.length ||
      roots.some(root => !response.runtimeWorkspaceRoots.some(path => folderKey(path) === folderKey(root)))))
    throw new Error("Codex did not confirm the requested working folders.");
}

export class NativeThread {
  id = "";
  private roots: string[] = [];
  private instructions: string[] = [];

  cwd: string;

  constructor(cwd: string) { this.cwd = cwd; }

  async open(conn: CodexConnection, config: SessionConfig, selected: SessionSettings, permissions: SessionPermissions,
    id: string | undefined, opened: (result: Awaited<ReturnType<typeof launchThread>>) => Promise<void>) {
    const result = await launchThread(conn, config, this.cwd, selected, sessionRole(config), permissions, id);
    if (conn.rpc.closed) throw new Error("Codex disconnected while opening the thread.");
    const { response } = result;
    this.id = response.thread.id;
    this.cwd = response.cwd;
    this.roots = response.runtimeWorkspaceRoots;
    this.instructions = response.instructionSources;
    await opened(result);
  }

  workspace(extraRoots: string[]): EffectiveWorkspace {
    return { cwd: this.cwd, extraRoots,
      reportedRoots: this.roots.map(path => ({ path, source: "Codex workspace", sessionGrant: true })),
    };
  }

  instructionSources() { return this.instructions.map(path => ({ path })); }

  async fork(rpc: CodexRpc, point?: ForkPoint, childId?: string): Promise<PersistenceHandle> {
    const threadId = childId ?? this.id;
    const res = await rpc.call("thread/fork", {
      threadId,
      cwd: this.cwd,
      excludeTurns: true,
      ...(point?.position === "after" && { lastTurnId: point.turnId }),
      ...(point?.position === "before" && { beforeTurnId: point.turnId }),
    });
    const forkId = res.thread.id;
    const sourceIds = [threadId, this.id];
    if (!forkId || sourceIds.some(id => id.toLowerCase() === forkId.toLowerCase()) ||
      (res.thread.forkedFromId && res.thread.forkedFromId !== threadId)) {
      throw new Error("Codex did not return a new fork");
    }
    await rpc.call("thread/unsubscribe", { threadId: forkId });
    return { harness: "codex", nativeId: forkId, cwd: res.cwd };
  }

  async rewind(rpc: CodexRpc, beforeTurnId: string, changed: () => void) {
    await rpc.call("thread/revert", { threadId: this.id, beforeTurnId });
    changed();
  }
}
