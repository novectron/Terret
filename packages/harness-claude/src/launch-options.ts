import { launchFor } from "./launch-settings.ts";
import type { McpSdkServerConfigWithInstance, Options } from "@anthropic-ai/claude-agent-sdk";
import { joinInstructions, type SessionConfig } from "@terret/harness-api";
import { NativeSchedule, type SessionSettings } from "@terret/protocol";
import { sdkModeFor } from "./modes.ts";
import type { ClaudeRun } from "./run.ts";

export function buildOptions(cwd: string, team: boolean, config: SessionConfig, current: SessionSettings,
  cli: Pick<Options, "pathToClaudeCodeExecutable" | "executableArgs">, extra: Partial<Options>, run: ClaudeRun,
  callbacks: Pick<Options, "canUseTool" | "onElicitation" | "spawnClaudeCodeProcess" | "stderr">) {
  const extraRoots = config.folders?.extraRoots ?? (config.taskFolder ? [config.taskFolder] : undefined);
  const noPlan = !!config.role && config.role !== "solo";
  const deniedMcpServers = Object.entries(config.mcpChoices ?? {})
    .filter(([name, enabled]) => !enabled && !config.toolServers?.some(server => server.name === name))
    .map(([serverName]) => ({ serverName }));
  const launch = noPlan ? undefined : launchFor(config.options?.launch);
  const nativeRules = extra.resume ? undefined : config.teamInstructions;
  const nativeSolo = extra.resume ? undefined : config.soloInstructions?.();
  const append = joinInstructions(config.instructions, launch?.appendSystemPrompt, nativeSolo, ...nativeRules ?? []);
  const options: Options = {
    ...(!team && (deniedMcpServers.length || launch?.advisorModel) && { settings: {
      ...(deniedMcpServers.length && { deniedMcpServers }), ...(launch?.advisorModel && { advisorModel: launch.advisorModel }),
    } }),
    cwd,
    ...cli,
    // Claude Code skips its generated title when terminal titles are off.
    ...(config.autoTitle?.() === false && { env: { ...process.env, CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1" } }),
    // The SDK needs explicit sources to load file-based instructions for solo sessions.
    ...(!noPlan && !cli.executableArgs?.some(arg => arg === "--setting-sources" || arg.startsWith("--setting-sources=")) &&
      { settingSources: ["user", "project", "local"] }),
    ...(current.model ? { model: current.model } : {}),
    ...(current.effort ? { effort: current.effort as Options["effort"] } : {}),
    ...((noPlan || current.planMode || !current.inheritPermissionMode) && { permissionMode: sdkModeFor(current.mode, current.planMode) }),
    // Lets the user switch to bypass mode later without restarting.
    allowDangerouslySkipPermissions: true,
    systemPrompt: { type: "preset", preset: "claude_code", ...(append && { append }) },
    ...(launch?.tools && { tools: launch.tools }),
    ...(launch?.allowedTools && { allowedTools: launch.allowedTools }),
    ...(launch?.settingSources && { settingSources: launch.settingSources }),
    ...(launch?.fallbackModel && { fallbackModel: launch.fallbackModel }),
    ...(launch?.agent && { agent: launch.agent }),
    ...(extraRoots && { additionalDirectories: extraRoots }),
    includePartialMessages: true,
    includeHookEvents: !team,
    ...(!team && { hooks: { InstructionsLoaded: [{ hooks: [async notice => {
      if (notice.hook_event_name === "InstructionsLoaded") run.loadedInstructions.set(notice.file_path, {
        path: notice.file_path, scope: notice.memory_type, reason: notice.load_reason,
        globs: notice.globs, importedBy: notice.parent_file_path,
      });
      return {};
    }] }],
      Stop: [{ hooks: [async notice => {
        if (!run.signal.aborted && notice.hook_event_name === "Stop" && Array.isArray(notice.session_crons)) {
          run.schedules = notice.session_crons.flatMap(value => {
            const parsed = NativeSchedule.safeParse(value);
            return parsed.success ? [parsed.data] : [];
          });
        }
        return {};
      }] }],
    } }),
    forwardSubagentText: true,
    perTaskStopAffordance: !team,
    enableFileCheckpointing: !config.chat,
    ...((config.chat || launch?.disallowedTools) && { disallowedTools: [...launch?.disallowedTools ?? [], ...(config.chat ? ["EnterWorktree"] : [])] }),
    ...callbacks,
    ...extra,
  };
  for (const server of config.toolServers ?? []) {
    if (server.kind === "sdk") options.mcpServers = { ...options.mcpServers, [server.name]: server.instance as McpSdkServerConfigWithInstance };
  }
  if (noPlan) {
    options.disallowedTools = [...new Set([...(options.disallowedTools ?? []), "EnterPlanMode", "ExitPlanMode", ...(team ? ["EnterWorktree"] : [])])];
  }
  return { options, nativeSolo, rulebookAppend: !!(nativeRules || nativeSolo) };
}
