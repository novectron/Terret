import { acpMcp } from "./mcp.ts";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { cleanTitle, initialProbe, TITLE_PROMPT } from "@terret/harness-api";
import type { CapabilityFlags, CliOverrides, Harness, PersistenceHandle, ResumeContext, SessionConfig } from "@terret/harness-api";
import { executableCandidates, folderKey } from "@terret/platform";
import { AcpAgent, type CommandOption, type HarnessCatalog, type HarnessProbe } from "@terret/protocol";
import { Catalog } from "./catalog.ts";
import { AcpError, Connection, diagnose, SignInRequired, type Client, type Launch } from "./connection.ts";
import { fileChange, type Tool } from "./events.ts";
import { AcpSession, type SessionHooks } from "./session.ts";

export function createAcpHarness(id: string, agent: AcpAgent) {
  return new AcpHarness(id, AcpAgent.parse(agent));
}

export class AcpHarness implements Harness {
  readonly id: string;
  readonly displayName: string;
  readonly defaultPermission = "default";
  readonly teamPermissions = { default: "ask" } as const;
  readonly toolTransport = "http";
  // ACP has no steer receipt, so team messages wait for the next turn.
  readonly teamContract = {} as const;
  readonly terminalCommands: Harness["terminalCommands"] = { login: [], interactive: [] };
  readonly capabilities: CapabilityFlags = {
    toolImages: "none",
    nativeImport: false, dynamicConfiguration: true, steer: false, fork: false, rewindConversation: false,
    rewindFiles: false, compact: false, planMode: false, attachmentTypes: [],
    presentation: { autoTitleHelp: "ACP agents that name conversations themselves keep their own title. Others use one small extra request when the agent can delete it afterwards." },
  };

  configuration?: Harness["configuration"];
  private readonly definition: AcpAgent;
  private readonly sessions = new Set<AcpSession>();
  private readonly connections = new Set<Connection>();
  private readonly catalogs = new Map<string, Promise<HarnessCatalog>>();
  private cachedProbe?: { result: HarnessProbe; promise: Promise<HarnessProbe> };
  private authChanged?: () => void;
  private login?: acp.AuthMethodTerminal;
  private overrides: CliOverrides = {};
  private disposed = false;
  /** Set once any conversation receives the agent's own title, so Terret stops asking this agent. */
  private namesConversations = false;

  constructor(id: string, definition: AcpAgent) {
    this.id = id;
    this.displayName = definition.displayName;
    this.definition = definition;
    const file = definition.mcpConfigFile;
    if (file) {
      this.configuration = acpMcp(() => [{ scope: "user", file, required: true }]);
      this.capabilities.presentation!.mcp = { transports: ["http", "stdio"] };
    }
  }

  configureCli(overrides: CliOverrides) {
    this.overrides = overrides;
    this.login = undefined;
    this.invalidate();
  }

  terminalLogin() {
    const file = this.cliExecutable();
    if (!this.login || !file) return;
    return { command: [file, ...this.definition.args, ...this.overrides.extraArgs ?? [], ...this.login.args ?? []],
      env: { ...this.definition.env, ...this.login.env } };
  }

  cliExecutable() {
    const command = this.definition.command;
    const override = this.overrides.executable || (isAbsolute(command) ? command : null);
    return executableCandidates(command, override, process.env)
      .find(path => process.platform !== "win32" || /\.exe$/i.test(path));
  }

  protected launch(config: SessionConfig): Launch {
    const executable = this.cliExecutable();
    if (!executable) throw new AcpError("Choose the full path to an installed executable (.exe).");
    return { executable, args: [...this.definition.args, ...this.overrides.extraArgs ?? [], ...config.extraArgs ?? []],
      env: { ...process.env, ...this.definition.env, ...config.env } };
  }

  protected diagnose(error: unknown): Error { return diagnose(error); }

  protected async inspectInstallation(probe: HarnessProbe): Promise<void> {}

  protected async readiness(connection: Connection, probe: HarnessProbe): Promise<HarnessProbe> {
    return probe;
  }

  protected normalizeTool(call: acp.ToolCallUpdate, item: Tool): Tool | undefined { return item; }
  protected normalizeDiff(diff: acp.Diff, call: acp.ToolCallUpdate) { return fileChange(diff, call); }
  protected normalizeOptions(response: acp.SessionOptionsResponse) { return response.configOptions ?? []; }
  protected normalizeCommand(command: acp.AvailableCommand): CommandOption {
    return { kind: "command", name: command.name, description: command.description, argumentHint: command.input?.hint };
  }

  protected nativeInstructions(init: acp.InitializeResponse, text: string): Pick<acp.NewSessionRequest, "systemPrompt" | "_meta"> | undefined {
    if (init.agentCapabilities?.sessionCapabilities?.systemPrompt)
      return { systemPrompt: { mode: "append", content: [{ type: "text", text }] } };
  }

  protected get replayQuietMs() { return 0; }
  /** How long a first reply waits for the agent's own title before Terret asks for one. */
  protected get titleWaitMs() { return 3000; }
  protected get titleTimeoutMs() { return 30_000; }
  protected deferCompletion(calls: readonly acp.ToolCallUpdate[]): number { return 0; }
  protected completionError(response: acp.PromptResponse, lastMessage: string): string | undefined { return undefined; }

  private callbacks(): SessionHooks {
    return {
      id: this.id, steer: this.capabilities.steer, connect: (config, client) => this.connect(config, client),
      release: session => this.sessions.delete(session),
      invalidate: cwd => this.catalogs.delete(folderKey(cwd)),
      diagnose: error => this.liveError(error),
      instructions: (init, text) => this.nativeInstructions(init, text),
      command: command => this.normalizeCommand(command),
      options: response => this.normalizeOptions(response),
      tool: (call, item) => this.normalizeTool(call, item),
      diff: (diff, call) => this.normalizeDiff(diff, call),
      replayQuietMs: this.replayQuietMs,
      deferCompletion: calls => this.deferCompletion(calls),
      completionError: (response, message) => this.completionError(response, message),
      titleWaitMs: this.titleWaitMs,
      namesConversations: () => this.namesConversations,
      nativeTitle: () => { this.namesConversations = true; },
      suggestTitle: (cwd, prompt, reply) => this.suggestTitle(cwd, prompt, reply),
    };
  }

  private async connect(config: SessionConfig, client?: Client) {
    if (this.disposed) throw new AcpError("This agent has been removed.");
    if (!isAbsolute(config.cwd)) throw new AcpError("Choose an absolute working directory.");
    const connection = new Connection(this.launch(config), config, client);
    this.connections.add(connection);
    void connection.closed.then(() => this.connections.delete(connection));
    try {
      await connection.initialize();
      if (!this.terminalCommands.login.length)
        this.login = connection.init.authMethods?.find(method => "type" in method && method.type === "terminal");
      if (connection.auth?.state === "unauthenticated") throw new SignInRequired();
      return connection;
    } catch (error) {
      connection.close();
      throw error;
    }
  }

  private async inspect<T>(cwd: string, callback: (connection: Connection) => Promise<T>, client?: Client) {
    let connection: Connection | undefined;
    try {
      connection = await this.connect({ cwd, mode: this.defaultPermission }, client);
      return await callback(connection);
    } catch (error) { throw this.liveError(error); }
    finally { connection?.close(); }
  }

  onAuthChanged(notify: () => void) { this.authChanged = notify; }

  private liveError(error: unknown) {
    const failure = this.diagnose(error);
    if (failure instanceof SignInRequired && this.cachedProbe?.result.auth.state !== "signed-out") {
      this.catalogs.clear();
      const result: HarnessProbe = {
        ...(this.cachedProbe?.result ?? this.initialProbe()), ready: false, error: failure.message, terminalLogin: !!this.login,
        auth: { state: "signed-out", account: null, detail: null },
      };
      this.cachedProbe = { result, promise: Promise.resolve(result) };
      this.authChanged?.();
    }
    return failure;
  }

  probe(): Promise<HarnessProbe> {
    if (!this.cachedProbe) {
      const result = this.initialProbe();
      this.cachedProbe = { result, promise: this.checkReadiness(result) };
    }
    return this.cachedProbe.promise;
  }

  private initialProbe(): HarnessProbe {
    return { ...initialProbe(this.cliExecutable() ?? null), ready: false };
  }

  private teamSupport(init: acp.InitializeResponse): HarnessProbe["team"] {
    const caps = init.agentCapabilities;
    const missing = [
      ...(caps?.mcpCapabilities?.http ? [] : ["HTTP tools"]),
      ...(this.nativeInstructions(init, "Team rules") ? [] : ["native instructions"]),
      ...(caps?.loadSession || caps?.sessionCapabilities?.resume ? [] : ["resuming conversations"]),
    ];
    return missing.length ? { capable: false, reason: `${this.displayName} can't join teams. Missing support: ${missing.join(", ")}.` }
      : { capable: true };
  }

  private async checkReadiness(probe: HarnessProbe): Promise<HarnessProbe> {
    let connection: Connection | undefined;
    try {
      await this.inspectInstallation(probe);
      connection = await this.connect({ cwd: homedir(), mode: this.defaultPermission });
      probe.version ??= connection.init.agentInfo?.version ?? null;
      probe.ready = true;
      if (connection.auth?.state === "authenticated") {
        probe.auth.state = "signed-in";
        probe.auth.account = connection.auth.accounts?.find(a => a.active)?.label ?? null;
      }
      probe.team = this.teamSupport(connection.init);
      return await this.readiness(connection, probe);
    } catch (cause) {
      const error = this.diagnose(cause);
      probe.ready = false;
      if (error instanceof SignInRequired) probe.auth.state = "signed-out";
      probe.error = error.message;
      probe.team = { capable: false, reason: error.message };
      return probe;
    } finally {
      if (this.login) probe.terminalLogin = true;
      connection?.close();
    }
  }

  /** Names a chat in a throwaway conversation on a separate connection, so the live one is never disturbed.
   * Agents that cannot delete it are skipped, so nothing stray stays in their history. */
  private suggestTitle(cwd: string, prompt: string, reply: string) {
    let sessionId: string | undefined;
    let answer = "";
    const text = `${TITLE_PROMPT}\n\n<user_prompt>\n${prompt.slice(0, 4000)}\n</user_prompt>\n\n<agent_reply>\n${reply.slice(0, 2000)}\n</agent_reply>`;
    return this.inspect(cwd, async connection => {
      const caps = connection.capabilities.sessionCapabilities;
      if (!caps?.delete) return;
      sessionId = (await connection.request("session/new", { cwd, mcpServers: [] })).sessionId;
      const timeout = new AbortController();
      try {
        const result = await Promise.race([
          connection.prompt({ sessionId, prompt: [{ type: "text", text }] }),
          delay(this.titleTimeoutMs, undefined, { signal: timeout.signal }).then(() => undefined, () => undefined),
        ]);
        if (result?.stopReason === "end_turn") return cleanTitle(answer);
        void connection.cancel(sessionId).catch(() => {});
      } finally {
        timeout.abort();
        if (caps.close) await connection.request("session/close", { sessionId }, 1000).catch(() => {});
        await connection.request("session/delete", { sessionId }, 1000).catch(() => {});
      }
    }, {
      update: n => {
        const update = n.update;
        if (n.sessionId === sessionId && update.sessionUpdate === "agent_message_chunk" && update.content.type === "text")
          answer += update.content.text;
      },
      permission: async () => ({ outcome: { outcome: "cancelled" } }),
    });
  }

  supportsHttpTools(cwd: string) {
    return this.inspect(cwd, async connection => connection.capabilities.mcpCapabilities?.http === true);
  }

  invalidateProbe() { this.cachedProbe = undefined; }

  invalidate(cwd?: string) {
    this.invalidateProbe();
    if (cwd) this.catalogs.delete(folderKey(cwd));
    else this.catalogs.clear();
  }

  catalog(cwd: string): Promise<HarnessCatalog> {
    const key = folderKey(cwd);
    const saved = this.catalogs.get(key);
    if (saved) return saved;
    const request = this.discover(cwd).catch(error => {
      if (this.catalogs.get(key) === request) this.catalogs.delete(key);
      throw error;
    });
    this.catalogs.set(key, request);
    return request;
  }

  private discover(cwd: string) {
    const pending: acp.SessionNotification[] = [];
    return this.inspect(cwd, async connection => {
      const catalog = new Catalog(connection.capabilities, this.callbacks());
      const caps = connection.capabilities.sessionCapabilities;
      if (caps?.options) {
        catalog.replace(await connection.request("session/options", { cwd }));
      } else {
        const response = await connection.request("session/new", { cwd, mcpServers: [] });
        const sessionId = response.sessionId;
        try {
          catalog.replace(response);
          // Agents without session/options can announce commands shortly after session/new returns.
          if (!pending.some(n => n.sessionId === sessionId && n.update.sessionUpdate === "available_commands_update"))
            await delay(350);
          for (const n of pending) if (n.sessionId === sessionId) catalog.update(n.update);
        } finally {
          if (caps?.close) await connection.request("session/close", { sessionId }, 1000).catch(() => {});
          if (caps?.delete) await connection.request("session/delete", { sessionId }, 1000).catch(() => {});
        }
      }
      return catalog.value;
    }, {
      update: n => pending.push(n),
      permission: async () => ({ outcome: { outcome: "cancelled" } }),
    });
  }

  createSession(config: SessionConfig) { return this.open(config); }
  prepareResume(_config: SessionConfig, { previousItems, costBaseline }: ResumeContext) {
    const tail = previousItems.findLast(item => item.turnId);
    return { previousCostUsd: tail?.turnId === costBaseline?.turnId ? costBaseline?.totalUsd : undefined };
  }
  resumeSession(handle: PersistenceHandle, config: SessionConfig) { return this.open(config, handle.nativeId); }

  private async open(config: SessionConfig, nativeId?: string) {
    const session = new AcpSession(this.callbacks(), config, nativeId);
    this.sessions.add(session);
    try {
      await session.activate();
      this.catalogs.delete(folderKey(config.cwd));
      if (this.cachedProbe?.result.auth.state === "signed-out") {
        this.invalidateProbe();
        this.authChanged?.();
      }
      return session;
    } catch (error) {
      await session.close();
      throw error;
    }
  }

  async dispose() {
    this.disposed = true;
    await Promise.all([...this.sessions].map(s => s.close()));
    for (const connection of this.connections) connection.close();
    await Promise.all([...this.connections].map(c => c.closed));
    this.invalidate();
  }
}
