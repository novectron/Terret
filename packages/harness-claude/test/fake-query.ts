import { randomUUID } from "node:crypto";
import type { GetSessionMessagesOptions, ListSessionsOptions, Options, RewindFilesResult, SDKControlInterruptResponse, SDKMessage, SDKSessionInfo, SDKUserMessage, SessionMutationOptions } from "@anthropic-ai/claude-agent-sdk";
import { EventChannel } from "@terret/harness-api";
import type { TranscriptMessage } from "../src/history.ts";
import type { QueryFactory, QueryLike } from "../src/query-types.ts";

/** Stand-in for one Agent SDK query (one Claude Code process). */
export class FakeQuery implements QueryLike {
  readonly options: Options;
  readonly inputs: SDKUserMessage[] = [];
  readonly calls: { method: string; args: unknown[] }[] = [];
  interruptReceipt: SDKControlInterruptResponse | Promise<SDKControlInterruptResponse | undefined> | undefined = { still_queued: [] };
  closed = false;
  private readonly out = new EventChannel<SDKMessage>();
  private failure: Error | undefined;
  private readonly history: TranscriptMessage[];

  constructor(prompt: AsyncIterable<SDKUserMessage>, options: Options, history: TranscriptMessage[]) {
    this.options = options;
    this.history = history;
    void (async () => {
      for await (const m of prompt) {
        this.inputs.push(m);
        if (m.uuid) history.push({ ...m, uuid: m.uuid });
      }
    })();
  }

  emit(...msgs: object[]): void {
    for (const message of msgs) {
      const m = message as SDKMessage;
      if ((m.type === "assistant" || m.type === "user") && m.uuid && !this.history.some(entry => entry.uuid === m.uuid)) {
        this.history.push({ ...m, uuid: m.uuid });
      }
      this.out.push(m);
    }
  }

  /** The SDK can yield other frames between the missing-session result and this exception. */
  missingResume(): Error {
    const detail = `No conversation found with session ID: ${this.options.resume}`;
    this.options.stderr?.(detail + "\n");
    this.emit(result({ subtype: "error_during_execution", is_error: true, num_turns: 0, errors: [detail] }));
    return new Error("Claude Code returned an error result: " + detail);
  }

  /** Simulates the CLI exiting (optionally with an error). */
  end(error?: Error): void {
    this.failure = error;
    this.out.close();
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    const it = this.out[Symbol.asyncIterator]();
    return {
      next: async () => {
        const r = await it.next();
        if (r.done && this.failure) throw this.failure;
        return r;
      },
    };
  }

  private record(method: string, ...args: unknown[]) {
    this.calls.push({ method, args });
  }
  commands: Awaited<ReturnType<QueryLike["supportedCommands"]>> = [];
  supportedCommands = async () => {
    this.record("supportedCommands");
    return this.commands;
  };
  initializationResult: QueryLike["initializationResult"] = async () => ({
    commands: this.commands, models: [], agents: [], account: {}, output_style: this.outputStyle,
    available_output_styles: this.styles,
  });
  supportedAgents: QueryLike["supportedAgents"] = async () => [];
  reloadSkills: QueryLike["reloadSkills"] = async () => ({ skills: [] });
  reloadPlugins: QueryLike["reloadPlugins"] = async () => ({ error_count: 0, commands: [], agents: [], plugins: [], mcpServers: [] });
  mcpServerStatus: QueryLike["mcpServerStatus"] = async () => [];
  reconnectMcpServer: QueryLike["reconnectMcpServer"] = async name => this.record("reconnectMcpServer", name);
  getHooksListing: QueryLike["getHooksListing"] = async () => ({ hooks: [], eventCatalog: [], policy: {} });
  getTaskOutput: QueryLike["getTaskOutput"] = async () => ({ output: "" });
  getContextUsage: QueryLike["getContextUsage"] = async opts => {
    this.record("getContextUsage", opts);
    return {
      categories: [
        { name: "Messages", tokens: 125, color: "blue", kind: "used" },
        { name: "Deferred tools", tokens: 32, color: "gray", kind: "deferred" },
        { name: "Free space", tokens: 875, color: "gray", kind: "free" },
      ],
      totalTokens: 125, maxTokens: 900, rawMaxTokens: 1000, percentage: 13,
      gridRows: [], model: "claude-x", memoryFiles: [], mcpTools: [], agents: [], isAutoCompactEnabled: true, apiUsage: null,
    };
  };
  toggleMcpServer = async (name: string, enabled: boolean) => this.record("toggleMcpServer", name, enabled);
  stopTask = async (taskId: string) => this.record("stopTask", taskId);
  interrupt = async () => {
    this.record("interrupt");
    return this.interruptReceipt;
  };
  reportedModeOverride?: string | null;
  private appliedMode?: unknown;
  setPermissionMode = async (m: unknown) => {
    this.appliedMode = m;
    this.record("setPermissionMode", m);
    return undefined;
  };
  setModel = async (m?: string) => this.record("setModel", m);
  reportedSettings: unknown = {};
  getSettings = async () => {
    this.record("getSettings");
    return this.reportedSettings;
  };
  fastState: Pick<Awaited<ReturnType<QueryLike["reinitialize"]>>, "fast_mode_state" | "fast_mode_disabled_reason"> = {
    fast_mode_state: "off", fast_mode_disabled_reason: "sdk_opt_in_required",
  };
  fastBlocked?: typeof this.fastState;
  reinitialize = async () => {
    this.record("reinitialize");
    return { ...this.fastState, current_permission_mode: this.reportedModeOverride === null ? undefined :
      this.reportedModeOverride ?? this.appliedMode ?? this.options.permissionMode ?? "default",
      output_style: this.outputStyle, available_output_styles: [...this.styles] };
  };
  listPermissionRules = async () => ({ state: { originalCwd: this.options.cwd,
    workspaceDirectories: (this.options.additionalDirectories ?? []).map(path => ({ path, source: "cliArg" })), rules: [], managedOnly: false } });
  styles = ["default", "Proactive", "Concise", "Explanatory", "Learning"];
  outputStyle = "Learning";
  reloadOutputStyles = async () => {
    this.record("reloadOutputStyles");
    return { available_output_styles: [...this.styles] };
  };
  updateSettings: QueryLike["updateSettings"] = async (source, settings) => {
    this.record("updateSettings", source, settings);
    if (typeof settings.outputStyle === "string") this.outputStyle = settings.outputStyle;
  };
  applyFlagSettings: QueryLike["applyFlagSettings"] = async s => {
    this.record("applyFlagSettings", s);
    if (typeof s.fastMode === "boolean") this.fastState = s.fastMode && this.fastBlocked || { fast_mode_state: s.fastMode ? "on" : "off" };
  };
  rewindFiles = async (id: string, options?: { dryRun?: boolean }): Promise<RewindFilesResult> => {
    this.record("rewindFiles", id, ...(options ? [options] : []));
    return options?.dryRun ? { canRewind: true, filesChanged: ["a.ts"] } : { canRewind: true, skippedLinks: 0 };
  };
  close = () => {
    this.closed = true;
    this.out.close();
  };
}

export function fakeQueryFactory() {
  const queries: FakeQuery[] = [];
  const transcripts = new Map<string, TranscriptMessage[]>();
  const sessions: (SDKSessionInfo & { programmatic?: boolean })[] = [];
  const worktrees = new Map<string, string[]>();
  function savedSession(id: string, options?: SessionMutationOptions) {
    const session = sessions.find(s => s.sessionId === id && s.cwd === options?.dir);
    if (!session) throw new Error(options?.dir ? `Session ${id} not found in project directory for ${options.dir}` : `Session ${id} not found in any project directory`);
    return session;
  }
  const renameSession = async (id: string, title: string, options?: SessionMutationOptions) => { savedSession(id, options).customTitle = title; };
  const archiveSession = async (id: string, options?: SessionMutationOptions) => { savedSession(id, options).archived = true; };
  const unarchiveSession = async (id: string, options?: SessionMutationOptions) => { savedSession(id, options).archived = false; };
  const deleteSession = async (id: string, options?: SessionMutationOptions) => {
    const session = savedSession(id, options);
    sessions.splice(sessions.indexOf(session), 1);
    transcripts.delete(id);
  };
  let forks = 0;
  const factory: QueryFactory = ({ prompt, options }) => {
    const id = options.resume ?? options.sessionId ?? "temporary";
    const history = transcripts.get(id) ?? [];
    if (options.resumeSessionAt) history.splice(history.findIndex(m => m.uuid === options.resumeSessionAt) + 1);
    transcripts.set(id, history);
    const q = new FakeQuery(prompt, options, history);
    queries.push(q);
    return q;
  };
  const listSessions = async ({ dir, includeWorktrees = true, includeProgrammatic = true, limit, offset = 0 }: ListSessionsOptions = {}) =>
    sessions.filter(s => (includeProgrammatic || !s.programmatic) &&
      (!dir || s.cwd === dir || (includeWorktrees && s.cwd && worktrees.get(dir)?.includes(s.cwd))))
      .sort((a, b) => b.lastModified - a.lastModified)
      .slice(offset, limit === undefined ? undefined : offset + limit);
  const getSessionInfo = async (id: string, { dir }: { dir?: string } = {}) =>
    sessions.find(s => s.sessionId === id && (!dir || !s.cwd || s.cwd === dir));
  const getSessionMessages = async (id: string, options?: GetSessionMessagesOptions | string) => {
    const { limit, offset = 0 } = typeof options === "string" ? {} : options ?? {};
    return (transcripts.get(id) ?? []).slice(offset, limit === undefined ? undefined : offset + limit);
  };
  const forkSession = async (id: string, _cwd: string, upTo?: string) => {
    const history = await getSessionMessages(id);
    const point = upTo ? history.findIndex(m => m.uuid === upTo) + 1 : history.length;
    if (upTo && !point) throw new Error("Unknown fork point");
    const fork = ++forks === 1 ? "forked-id" : `forked-id-${forks}`;
    transcripts.set(fork, history.slice(0, point).map(m => ({ ...m, uuid: randomUUID() })));
    return fork;
  };
  return { factory, queries, sessions, worktrees, transcripts, listSessions, getSessionInfo, getSessionMessages, forkSession,
    renameSession, archiveSession, unarchiveSession, deleteSession, last: () => queries.at(-1)! };
}

// ── Message builders ────────────────────────────────────────────────

let n = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;

export const streamText = (msgId: string, index: number, chunks: string[]) => [
  { type: "stream_event", parent_tool_use_id: null, uuid: uuid(), session_id: "s", event: { type: "message_start", message: { id: msgId } } },
  { type: "stream_event", parent_tool_use_id: null, uuid: uuid(), session_id: "s", event: { type: "content_block_start", index, content_block: { type: "text", text: "" } } },
  ...chunks.map((text) => ({ type: "stream_event", parent_tool_use_id: null, uuid: uuid(), session_id: "s", event: { type: "content_block_delta", index, delta: { type: "text_delta", text } } })),
];

export const assistant = (msgId: string, content: object[], extra: object = {}) => ({
  type: "assistant",
  parent_tool_use_id: null,
  uuid: uuid(),
  session_id: "s",
  message: { id: msgId, content, usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 5 } },
  ...extra,
});

export const toolResult = (toolUseId: string, content: unknown, extra: object = {}) => ({
  type: "user",
  parent_tool_use_id: null,
  uuid: uuid(),
  session_id: "s",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content, is_error: false }] },
  ...extra,
});

export const result = (extra: object = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  duration_ms: 900,
  result: "ok",
  usage: { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 5 },
  modelUsage: { "claude-x": { contextWindow: 1_000_000 } },
  errors: [],
  uuid: uuid(),
  session_id: "s",
  ...extra,
});
