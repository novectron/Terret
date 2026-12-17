import type { Options, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { EffortProbes, EffortQuery } from "./effort.ts";
import type { TranscriptMessage } from "./history.ts";
import type { ClaudeHookQuery } from "./hooks.ts";
import type { McpQuery } from "./mcp.ts";

/** The subset of the SDK's Query the session uses; tests substitute a fake. */
export type QueryLike = AsyncIterable<SDKMessage> & EffortQuery &
  Pick<Query, "stopTask" | "interrupt" | "setPermissionMode" | "setModel" | "applyFlagSettings" | "rewindFiles" | "close"> &
  { reinitialize(): Promise<Pick<Awaited<ReturnType<Query["reinitialize"]>>,
    "fast_mode_state" | "fast_mode_disabled_reason" | "output_style" | "available_output_styles"> & { current_permission_mode?: unknown; sandbox_enabled?: boolean }> } &
  McpQuery & ClaudeHookQuery & Pick<Query, "updateSettings" | "reloadOutputStyles" | "supportedCommands" | "getContextUsage" |
    "supportedAgents" | "reloadPlugins" | "reloadSkills" | "initializationResult"> & {
    listPermissionRules(): Promise<unknown>;
    getTaskOutput(taskId: string): Promise<{ output: string }>;
  };
export type QueryFactory = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => QueryLike;

export type ClaudeSessionDeps = {
  query: QueryFactory;
  launchOptions(): { pathToClaudeCodeExecutable: string; executableArgs?: string[] };
  effortProbes: EffortProbes;
  defaultModel(cwd: string): Promise<string>;
  log: (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;
  forkSession: (sessionId: string, cwd: string, upToMessageId?: string) => Promise<string>;
  launchToolId(sessionId: string, agent: string, cwd: string): Promise<string | undefined>;
  getSessionMessages: (sessionId: string, cwd: string) => Promise<TranscriptMessage[]>;
  /** The conversation's name in Claude Code's history: a /rename, else the title it generated. */
  sessionTitle(sessionId: string, cwd: string): Promise<string | undefined>;
  rememberCreditGate(cwd: string, model: string): void;
};
