import { capabilities } from "./presentation.ts";
import { claudeUpdate } from "./updates.ts";
import type { SetupTool, UpdateProvider } from "@terret/harness-api";
import { claudeFields, nativeSettings } from "./setting-fields.ts";
import { launchFor } from "./launch-settings.ts";
import { sdkToolServer } from "./tool-server.ts";
import { moveClaudeFork, moveClaudeTranscripts } from "./transcripts.ts";
import { delegationPolicy } from "./delegation-permissions.ts";
import { instructionFiles } from "./instruction-files.ts";
import { claudeAgentRows, readAgent, saveAgent } from "./agent-files.ts";
import { scopedSkills, setSkillPreference } from "./scoped-skills.ts";
import { writeNativeSetting } from "./native-settings.ts";
import { configWatchRules } from "./config-watch.ts";
import { watchClaudeProjectSettings } from "./effort.ts";
import { readChildHistory } from "./child-history.ts";
import { withQuery, withTimeout } from "./query.ts";
import type { QueryFactory, QueryLike } from "./query-types.ts";
import { claudeResolvedLayers, resolvedClaudeSettings } from "./workspace.ts";
import { claudeLayers } from "./settings-files.ts";
import { execFile } from "node:child_process";
import { archiveSession, deleteSession, forkSession, getSessionInfo, getSessionMessages, getSubagentMessages, listSubagents, listSessions, query, renameSession, unarchiveSession, type GetSessionMessagesOptions, type Query, type SDKControlInitializeResponse, type SettingSource } from "@anthropic-ai/claude-agent-sdk";
import { gitPrerequisite, initialProbe, missingExecutable, teamCapability, type CliOverrides, type Harness, type HarnessContext, type HarnessSession, type NativeSessionLookup, type NativeSessionQuery, type NativeTranscriptIndex, type PersistenceHandle, type SessionConfig, type ResumeContext } from "@terret/harness-api";
import { folderKey } from "@terret/platform";
import { defaultEffortLabel, selectedModel, SessionSettings, type NativeEdit } from "@terret/protocol";
import { retainNativeAttachment } from "./native-attachments.ts";
import type { ChildTranscript, CommandOption, DraftEffort, HarnessCatalog, HarnessProbe, Item, ModelOption, NativeSessionRef } from "@terret/protocol";
import { historyToItems, sideQuestionAnchor, type TranscriptMessage } from "./history.ts";
import type { HistoryPrompt, NativeHistory, NativeHistoryRequest } from "@terret/harness-api";
import { claudeModeOptions, confirmClaudeMode, normalizeClaudePermission, readDefaultMode, claudeMode, claudeTeamPermissions } from "./modes.ts";
import { offsetPages } from "./pages.ts";
import { indexClaudeTranscripts, sessionRef } from "./native-info.ts";
import { deleteClaudeSession } from "./delete.ts";
import { cleanClaudeConversation, copyClaudeConversation, hasClaudeLocationSource } from "./transcripts.ts";
import { resolveClaude } from "./resolve.ts";
import { ClaudeSession } from "./session.ts";
import { pullRequestRepository } from "@terret/git";
import { linkedPr } from "./pr-links.ts";
import { pullRequestOptions, supportsReview, reviewTargets } from "./code-review.ts";
import { goalStatus, supportsGoal } from "./goals.ts";
import { configuredModelEfforts, EffortProbes, readEffort, reportEffort } from "./effort.ts";
import { changePlugin, listPlugins, claudePluginDetails } from "./extensions.ts";
import { claudeCommand, claudeMcpConfig, changeClaudeMcp } from "./configuration.ts";
import type { HookChange, HookReveal, McpChange } from "@terret/protocol";
import type { ExtensionKind, ExtensionList, ExtensionAction } from "@terret/protocol";
import { changeClaudeHook, claudeHooks, revealClaudeHook } from "./hooks.ts";
import { ClaudeActiveWork } from "./active-work.ts";

export type ClaudeHarnessOptions = CliOverrides & {
  /** Test seams. */
  query?: (params: Parameters<QueryFactory>[0]) => QueryLike | Query;
  initialize?: (cwd: string) => Promise<SDKControlInitializeResponse & { supportsReview?: boolean; configuredModel?: string }>;
  forkSession?: (sessionId: string, cwd: string, upToMessageId?: string) => Promise<string>;
  listSessions?: typeof listSessions;
  getSessionInfo?: typeof getSessionInfo;
  renameSession?: typeof renameSession;
  archiveSession?: typeof archiveSession;
  unarchiveSession?: typeof unarchiveSession;
  deleteSession?: typeof deleteSession;
  listSubagents?: typeof listSubagents;
  getSubagentMessages?: typeof getSubagentMessages;
  getSessionMessages?: (sessionId: string, options: GetSessionMessagesOptions) => Promise<TranscriptMessage[]>;
};

const CATALOG_TTL_MS = 60_000;

export class ClaudeHarness implements Harness {
  readonly id = "claude";
  readonly displayName = "Claude Code";
  readonly testedVersions = { minimum: "2.1.332", latest: "2.1.346" };
  readonly capabilities = capabilities;

  readonly conversationExport = "text" as const;
  readonly defaultPermission = "default";
  readonly sessionOptions = {
    ultracode: {
      label: "Ultracode", scope: "unqueued", persistence: "session",
      validate(value: unknown) { if (typeof value !== "boolean") throw new Error("Ultracode must be a boolean."); },
    },
    fastMode: {
      label: "Fast mode", persistence: "session",
      invalidate: ["fastModeState", "fastModeDisabledReason"],
      transient: ["fastModeState", "fastModeDisabledReason"],
      validate(value: unknown) { if (typeof value !== "boolean") throw new Error("Fast mode must be a boolean."); },
      supportsDefault: (_value: unknown, model: ModelOption | undefined) => !!model?.supportsFastMode,
    },
    outputStyle: {
      label: "Output style", scope: "solo", persistence: "native",
      transient: ["availableOutputStyles"],
      validate(value: unknown) { if (typeof value !== "string" || !value.length) throw new Error("Output style must be a non-empty string."); },
      supportsDefault: (value: unknown, _model: ModelOption | undefined, catalog: HarnessCatalog) =>
        typeof value === "string" && !!catalog.outputStyles?.includes(value),
    },
  } as const;
  readonly delegationPolicy = delegationPolicy;
  readonly defaultModes = ["default", "acceptEdits", "auto", "plan", "dontAsk", "bypassPermissions"] as const;
  readonly defaultModeFor = claudeMode;
  readonly normalizePermission = normalizeClaudePermission;
  readonly planPermission = "plan" as const;
  readonly teamPermissions = claudeTeamPermissions;
  readonly goalPolicy = {} as const;
  readonly mcpInvocationIdKey = "claudecode/toolUseId";
  readonly instructionFiles = instructionFiles;
  readonly normalizeLaunch = launchFor;
  readonly configWatchRules = configWatchRules;
  readonly watchProjectSettings = watchClaudeProjectSettings;
  readonly teamContract = { steerReceipts: true } as const;
  readonly toolTransport = sdkToolServer;
  readonly mcpOverrides = "disable" as const;
  readonly workspaceGrant = "launch" as const;
  readonly archiveListing = "combined" as const;
  readonly linkedPr = linkedPr;
  readonly nativeSettings = nativeSettings;
  readonly installInstructionsUrl = "https://code.claude.com/docs/en/setup#install-claude-code";
  readonly terminalCommands = {
    login: ["claude", "auth", "login"], interactive: ["claude"],
    loginExecutablePolicy: "configured-cli" as const,
  };

  private readonly ctx: HarnessContext;
  private readonly sdk: Required<Omit<ClaudeHarnessOptions, keyof CliOverrides | "initialize" | "query">> & { query: QueryFactory };
  private readonly initializeCatalog: NonNullable<ClaudeHarnessOptions["initialize"]>;
  private cli: CliOverrides;
  private executable: string | null | undefined;
  private background?: ClaudeActiveWork;
  private readonly catalogCache = new Map<string, { at: number; value: Promise<HarnessCatalog> }>();
  private readonly creditGates = new Map<string, number>();
  private readonly effortProbes: EffortProbes;

  constructor(ctx: HarnessContext, opts: ClaudeHarnessOptions = {}) {
    this.ctx = ctx;
    this.cli = opts;
    const makeQuery = opts.query ?? query;
    this.sdk = {
      // The pinned SDK implements several control methods omitted from its public Query declaration.
      query: params => makeQuery(params) as QueryLike,
      forkSession: opts.forkSession ?? (async (id, cwd, upToMessageId) => (await forkSession(id, { dir: cwd, upToMessageId })).sessionId),
      listSessions: opts.listSessions ?? listSessions,
      getSessionInfo: opts.getSessionInfo ?? getSessionInfo,
      renameSession: opts.renameSession ?? renameSession,
      archiveSession: opts.archiveSession ?? archiveSession,
      unarchiveSession: opts.unarchiveSession ?? unarchiveSession,
      deleteSession: opts.deleteSession ?? deleteSession,
      listSubagents: opts.listSubagents ?? listSubagents,
      getSubagentMessages: opts.getSubagentMessages ?? getSubagentMessages,
      getSessionMessages: opts.getSessionMessages ?? getSessionMessages,
    };
    this.initializeCatalog = opts.initialize ?? (cwd => this.initialize(cwd));
    this.effortProbes = new EffortProbes(this.sdk.query);
  }

  resolvesShim(file: string) { return !!resolveClaude(file); }

  cliExecutable() { return this.resolve() ?? undefined; }

  readonly updates: UpdateProvider = {
    probe: async tool => {
      const { executable, extraArgs = [] } = this.cli;
      const path = resolveClaude(executable);
      if (!path) return;
      const [version, route] = await Promise.all([
        cliVersion(path, extraArgs), claudeUpdate(path, extraArgs, tool, this.installInstructionsUrl),
      ]);
      return { path, version, ...route };
    },
  };

  async setup(probe: HarnessProbe, tool: SetupTool): Promise<NonNullable<HarnessProbe["setup"]>> {
    if (!probe.installed && this.cli.executable) return { hint: "Change or clear binary path." };
    if (!await tool("git")) return { prerequisite: gitPrerequisite(this.displayName) };
    if (probe.installed) {
      if (!probe.path) return {};
      const route = await claudeUpdate(probe.path, this.cli.extraArgs ?? [], tool, this.installInstructionsUrl);
      return route.action ?? {};
    }
    const winget = await tool("winget");
    return winget ? { command: [winget, "install", "Anthropic.ClaudeCode"] }
      : { hint: "Use the native Windows installer in the Claude Code install instructions." };
  }

  activeWork() {
    const file = this.resolve();
    return file ? this.background ??= new ClaudeActiveWork(file, this.cli.extraArgs ?? []) : undefined;
  }

  configureCli(overrides: CliOverrides): void {
    this.cli = overrides;
    this.executable = undefined;
    this.background = undefined;
    this.invalidate();
  }

  private resolve(refresh = false) {
    if (refresh || this.executable === undefined) this.executable = resolveClaude(this.cli.executable);
    return this.executable;
  }

  private launchOptions() {
    const file = this.resolve();
    if (!file) throw new Error(missingExecutable(this.displayName, this.cli.executable));
    return {
      pathToClaudeCodeExecutable: file,
      // The SDK prepends executableArgs to the native binary's argv, preserving repeated flags.
      executableArgs: this.cli.extraArgs,
    };
  }

  private cliCommand(cwd: string, plugin = false) {
    const launch = this.launchOptions();
    const run = claudeCommand(launch, cwd, plugin);
    return plugin ? (args: string[], input?: string) => run(["plugin", ...args], input) : run;
  }

  private inspectedSettings(): ReturnType<ClaudeHarness["launchOptions"]> & { settingSources?: SettingSource[] } {
    const launch = this.launchOptions();
    return launch.executableArgs?.some(arg => arg === "--setting-sources" || arg.startsWith("--setting-sources=")) ? launch
      : { ...launch, settingSources: ["user", "project", "local"] };
  }

  async probe(): Promise<HarnessProbe> {
    const { executable, extraArgs = [] } = this.cli;
    const exe = this.resolve(true);
    if (!exe) {
      return {
        ...initialProbe(null),
        team: teamCapability(this.displayName, null, this.testedVersions.minimum),
        error: missingExecutable(this.displayName, executable),
      };
    }
    const [version, status] = await Promise.all([cliVersion(exe, extraArgs), run(exe, [...extraArgs, "auth", "status", "--json"])]);
    const probe = initialProbe(exe);
    try {
      const s = JSON.parse(status ?? "") as { loggedIn?: boolean; authMethod?: string; email?: string; subscriptionType?: string };
      probe.auth = {
        state: s.loggedIn ? "signed-in" : "signed-out",
        account: s.email ?? (s.loggedIn ? (s.authMethod ?? null) : null),
        detail: s.subscriptionType ? `Plan: ${s.subscriptionType}` : null,
      };
    } catch {
      // Auth can fail independently of version discovery.
    }
    return { ...probe, version, team: teamCapability(this.displayName, version, this.testedVersions.minimum) };
  }

  async catalog(cwd: string): Promise<HarnessCatalog> {
    const key = folderKey(cwd);
    const hit = this.catalogCache.get(key);
    let value = hit && Date.now() - hit.at < CATALOG_TTL_MS ? hit.value : undefined;
    if (!value) {
      value = this.loadCatalog(cwd);
      this.catalogCache.set(key, { at: Date.now(), value });
      void value.catch(() => { if (this.catalogCache.get(key)?.value === value) this.catalogCache.delete(key); });
    }
    const catalog = await value;
    const models = catalog.models.map(model =>
      this.creditGated(cwd, model.id) || model.resolvedModel && this.creditGated(cwd, model.resolvedModel) ? { ...model, creditGated: true as const } : model);
    return { ...catalog, models, reviewTargets: [...reviewTargets], reviewEffort: true };
  }

  private creditGated(cwd: string, model: string) {
    const key = JSON.stringify([folderKey(cwd), model]);
    const until = this.creditGates.get(key);
    if (until && until > Date.now()) return true;
    this.creditGates.delete(key);
    return false;
  }

  async draftEffort(cwd: string, model: string | null): Promise<DraftEffort> {
    try {
      const scope = { ...this.inspectedSettings(), env: { ...process.env } };
      const [result, baseline] = await Promise.all([
        this.effortProbes.read(cwd, model, scope, true), this.effortProbes.recommended(cwd, model, scope),
      ]);
      const { report } = result;
      // A CLI alias can resolve differently with the session's normal settings enabled.
      const recommendation = report && baseline.report && report.applied.model !== baseline.report.applied.model
        ? await this.effortProbes.recommended(cwd, report.applied.model, scope) : baseline;
      if (!result.validated) {
        if (model && result.creditGated) this.rememberCreditGate(cwd, model);
        return { validated: false, ...(result.modelUnavailable && { modelUnavailable: true }), modelError: result.modelError || "The CLI did not confirm the model.", ...(result.creditGated && { creditGated: true }) };
      }
      return { validated: true, ...(model && this.creditGated(cwd, model) && { creditGated: true as const }), effortInfo: report && reportEffort(report, null, scope, report, recommendation.report) };
    } catch (err) {
      return { validated: false, modelError: err instanceof Error ? err.message : String(err) };
    }
  }

  private rememberCreditGate(cwd: string, model: string) {
    this.creditGates.set(JSON.stringify([folderKey(cwd), model]), Date.now() + CATALOG_TTL_MS);
  }

  private async loadCatalog(cwd: string): Promise<HarnessCatalog> {
    const [init, modelEfforts, modes] = await Promise.all([
      this.initializeCatalog(cwd), configuredModelEfforts(cwd), claudeModeOptions(cwd),
    ]);
    const alias = init.models.find(m => m.value === "default");
    const concrete = init.models.filter(m => m !== alias);
    const defaultId = alias?.resolvedModel;
    // Some backends report a resolved default without offering a separate family alias.
    if (alias && defaultId && !concrete.some(m => m.value === defaultId || m.resolvedModel === defaultId))
      concrete.unshift({ ...alias, value: defaultId, displayName: defaultId });
    const models: ModelOption[] = concrete.map(m => ({
      id: m.value,
      // Alias rows resolve to a newer ID; rows that are their own full ID are older models.
      older: !m.resolvedModel || m.value === m.resolvedModel,
      label: m.description?.startsWith(m.displayName + " ") && /^\d/.test(m.description.slice(m.displayName.length + 1))
        ? m.description.split(" · ")[0]! : m.displayName,
      description: m.description,
      isDefault: defaultId !== undefined && (m.value === defaultId || m.resolvedModel === defaultId),
      efforts: (m.supportedEffortLevels ?? []).map((e) => ({ id: e, label: defaultEffortLabel(e) })),
      defaultEffort: null,
      resolvedModel: m.resolvedModel,
      ...(m.supportsAutoMode !== undefined && {
        eligibleModes: modes.filter(mode => mode.id !== "auto" || m.supportsAutoMode).map(mode => mode.id),
      }),
      supportsFastMode: m.supportsFastMode,
    }));
    // supportedCommands() uses this list at initialization, including project and user commands.
    const commands: CommandOption[] = init.commands.map((c) => ({
      name: c.name,
      description: c.description,
      kind: c.builtin === false ? "skill" : "command",
      ...(c.argumentHint ? { argumentHint: c.argumentHint } : {}),
    }));
    if (init.configuredModel && !models.some(m => m.id === init.configuredModel || m.resolvedModel === init.configuredModel))
      models.push({ id: init.configuredModel, label: init.configuredModel, efforts: [], defaultEffort: null, isDefault: false });
    const prOptions = pullRequestOptions(init.commands.find(c => c.name === "code-review" && c.builtin !== false));
    const repository = prOptions && await pullRequestRepository(cwd);
    const prReview = prOptions && repository ? { ...prOptions, repository } : undefined;
    return { models, prReview, configuredModel: init.configuredModel, configuredModelEfforts: modelEfforts, outputStyles: SessionSettings.shape.availableOutputStyles.safeParse(init.available_output_styles).data, modes, launch: { agents: init.agents?.map(agent => agent.name) }, commands, nativeReview: init.supportsReview };
  }

  /** Read the same tools and settings as a normal launch so its command catalog matches. */
  private initialize(cwd: string) {
    return withQuery(this.sdk.query, { cwd, ...this.inspectedSettings(), tools: undefined, strictMcpConfig: undefined },
      75_000, "Claude Code did not start in time", async q => {
        const init = await withTimeout(q.initializationResult(), 60_000, "Claude Code did not start in time");
        const review = await withTimeout(supportsReview(q), 5000, "Code review discovery timed out").catch(() => false);
        const report = await readEffort(q);
        return { ...init, configuredModel: report?.applied.model, supportsReview: review };
      });
  }

  mcpLoginCommand() {
    return { args: this.cli.extraArgs ?? [], note: "Run /mcp and select the server to sign in." };
  }

  readonly agentFiles = {
    read: readAgent,
    save: saveAgent,
  };

  async extensions(kind: ExtensionKind, project: string | undefined, cwd: string): Promise<ExtensionList> {
    const list = await this.discoverExtensions(kind, project, cwd);
    if (kind === "agents") return { ...list, rows: claudeAgentRows(list.rows, project) };
    if (kind === "skills") return scopedSkills(list, project);
    return list;
  }

  private async discoverExtensions(kind: ExtensionKind, project: string | undefined, cwd: string): Promise<ExtensionList> {
    if (kind === "plugins") return listPlugins(this.cliCommand(cwd, true), project);
    try {
      return await withQuery(this.sdk.query, { ...this.launchOptions(), cwd,
        settingSources: project ? ["user", "project", "local"] : ["user"] },
      60_000, kind === "agents" ? "Claude agent discovery timed out." : "Claude skill discovery timed out.", async q => {
        if (kind === "agents") {
          const agents = await q.supportedAgents();
          // The SDK exposes agent names and descriptions without a source field.
          const builtins = ["claude", "Explore", "Plan", "general-purpose", "statusline-setup"];
          return { rows: agents.map(a => ({ id: a.name, name: a.name, description: a.description,
            scope: a.name.includes(":") ? "Plugin" : builtins.includes(a.name) ? "Built-in" : "CLI-provided",
            source: a.name.includes(":") ? a.name.split(":")[0] : undefined })) };
        }
        const { skills } = await q.reloadSkills();
        return { rows: skills.map(s => ({ id: s.name, name: s.name, description: s.description,
          scope: project ? "local" : "user", enabled: true, toggle: true })) };
      });
    } catch (err) {
      return { rows: [], note: err instanceof Error ? err.message : String(err) };
    }
  }

  inspectExtension(id: string, scope: string, project: string | undefined, cwd: string) {
    return claudePluginDetails(this.cliCommand(cwd, true), id, scope, project);
  }

  extensionReload(action: ExtensionAction, project?: string) {
    if (action.type === "marketUpdate" || action.type === "marketRemove") return;
    return { kind: action.type === "toggle" && action.kind === "skills" ? "skills" as const : "plugins" as const,
      project: action.type === "toggle" && action.scope === "user" ? undefined : project };
  }

  async changeExtension(action: ExtensionAction, project: string | undefined, cwd: string) {
    if (action.type === "toggle" && action.kind === "skills") {
      return setSkillPreference(action, await this.extensions("skills", project, cwd), project);
    }
    return changePlugin(this.cliCommand(cwd, true), action, project);
  }

  readonly configuration = {
    mcpConfig: (cwd: string, project?: string) => {
      return claudeMcpConfig(this.cliCommand(cwd), project);
    },
    changeMcp: (change: McpChange, cwd: string, project?: string) => {
      return changeClaudeMcp(this.cliCommand(cwd), change, project);
    },
    hooks: (cwd: string) => { return claudeHooks(undefined, cwd, []); },
    revealHook: (cwd: string, reveal: HookReveal) => { return revealClaudeHook(undefined, cwd, reveal); },
    changeHook: (cwd: string, change: HookChange) => {
      return changeClaudeHook(undefined, this.cliCommand(cwd), cwd, change);
    },
    layers: async (cwd?: string) => {
      const resolved = await resolvedClaudeSettings(cwd);
      const files = claudeLayers(cwd).map(layer => resolved.managedRulesOnly ? { ...layer,
        editableKeys: claudeFields.filter(key => !nativeSettings[key]?.rules),
        note: "Your organization controls which permission rules Claude Code uses.",
      } : layer);
      return [...claudeResolvedLayers(resolved), ...files];
    },
    write: (cwd: string | undefined, edit: NativeEdit, context: Parameters<NonNullable<NonNullable<Harness["configuration"]>["write"]>>[2]) => {
      return writeNativeSetting(cwd, edit, context, (directory, change) => this.writeDefault(directory, change));
    },
  };

  /** Settings can be opened without a conversation. This query never sends a prompt or persists a session. */
  private async writeDefault(cwd: string, edit: NativeEdit) {
    const effort = edit.scope === "user" && edit.key === "modelEffort" && edit.model;
    const style = edit.scope === "local" && edit.key === "outputStyle";
    if ((!effort && !style) || !edit.value) throw new Error("Choose a supported Claude default.");
    await withQuery(this.sdk.query, { ...this.launchOptions(), cwd, settingSources: ["user", "project", "local"],
      ...(effort && { model: edit.model }) }, 60_000, "Claude Code did not confirm the write in time.",
    q => effort ? q.updateSettings("userSettings", { effortLevel: edit.value })
      : q.updateSettings("localSettings", { outputStyle: edit.value }));
  }

  async supportsPrLookup() {
    const file = this.resolve();
    return !!file && /--from-pr\b/.test(await run(file, [...(this.cli.extraArgs ?? []), "--help"]) ?? "");
  }

  async readNativeGoal(nativeId: string, cwd: string) {
    try {
      return await withQuery(this.sdk.query, { ...this.launchOptions(), cwd, resume: nativeId }, 10_000,
        "Claude Code did not report the goal in time.", async (q, input) => {
        if (!supportsGoal(await q.supportedCommands())) return;
        input.push({ type: "user", session_id: nativeId, parent_tool_use_id: null, message: { role: "user", content: "/goal" } });
        for await (const message of q) {
          if (message.type !== "result") continue;
          if (message.subtype === "success" && message.local_command === "goal" && !message.is_error) return goalStatus(message.result);
          return;
        }
      });
    } catch (err) {
      this.ctx.log("warn", "could not read dormant Claude goal", { err: String(err) });
    }
  }

  async recap({ nativeId, cwd }: PersistenceHandle, model: string | null) {
    return { summary: await this.detachedAnswer(nativeId, cwd, model, "/recap", true) };
  }

  async sideQuestion({ nativeId, cwd }: PersistenceHandle, model: string | null, lastTurnId: string, question: string,
    { prompts, replyItemId }: { prompts: HistoryPrompt[]; replyItemId?: string }) {
    const read = this.sdk.getSessionMessages;
    const messages = (await read(nativeId, { dir: cwd })).filter(m => m.parent_tool_use_id === null);
    const anchor = sideQuestionAnchor(messages, lastTurnId, prompts, replyItemId);
    return this.detachedAnswer(nativeId, cwd, model, question, false, anchor);
  }

  /** Claude's terminal overlay has no SDK command. A tool-free fork uses the native context. */
  private async detachedAnswer(nativeId: string, cwd: string, model: string | null, prompt: string, recap: boolean, resumeSessionAt?: string) {
    return withQuery(this.sdk.query, { ...this.launchOptions(), cwd, resume: nativeId,
      model: model ?? undefined, forkSession: !recap, resumeSessionAt, settingSources: [], permissionMode: "plan" },
    60_000, "Claude Code did not return an answer in time.", async (q, input) => {
      const init = await q.reinitialize().catch(() => undefined);
      const { note } = confirmClaudeMode(init?.current_permission_mode, "plan");
      if (note) throw new Error(note);
      if (recap && !(await q.supportedCommands()).some(command => command.name === "recap" && command.builtin !== false))
        throw new Error("This Claude Code session does not offer /recap.");
      input.push({ type: "user", session_id: nativeId, parent_tool_use_id: null, message: { role: "user", content: prompt },
        ...(!recap && { client_composed: true }) });
      let output = "";
      for await (const message of q) {
        if (message.type === "system" && message.subtype === "local_command_output") output = message.content;
        if (message.type !== "result") continue;
        if (message.subtype === "success" && !message.is_error) {
          const answer = (output || message.result).trim();
          if (answer) return answer;
        }
        break;
      }
      throw new Error("Claude Code did not return an answer.");
    });
  }

  private async *listNativeSessions({ cwd, archived = false, signal }: NativeSessionQuery = {}): AsyncGenerator<NativeSessionRef[]> {
    // Interactive sessions match /resume. The SDK resolves linked worktrees for a scoped list.
    const scope = { ...(cwd !== undefined && { dir: cwd, includeWorktrees: true }), includeProgrammatic: false };
    const pages = offsetPages(page => {
      signal?.throwIfAborted();
      return this.sdk.listSessions({ ...scope, ...page });
    }, s => s.sessionId);
    for await (const page of pages) {
      const refs = page.filter(s => archived === "all" || !!s.archived === archived).map(s => sessionRef(s, cwd));
      if (refs.length) yield refs;
    }
  }

  readonly nativeLocation = {
    relocateTranscripts: moveClaudeTranscripts,
    relocateFork: moveClaudeFork,
    locate: async (handle: PersistenceHandle, cwd: string) => {
      await copyClaudeConversation(handle.cwd, cwd, handle.nativeId);
      const info = await (this.sdk.getSessionInfo)(handle.nativeId, { dir: cwd });
      if (info?.sessionId !== handle.nativeId) throw new Error("Claude could not open the copied conversation");
    },
    finish: (handle: PersistenceHandle, cwd: string) => {
      return cleanClaudeConversation(handle.cwd, cwd, handle.nativeId);
    },
    verify: (handle: PersistenceHandle, preparedCwd: string) => {
      return hasClaudeLocationSource(handle.cwd, preparedCwd, handle.nativeId);
    },
  };

  readonly history = {
    list: this.listNativeSessions.bind(this),
    index: indexClaudeTranscripts,
    lookup: async (id: string, signal: AbortSignal, index?: NativeTranscriptIndex, cwd?: string): Promise<NativeSessionLookup> => {
      try {
        const read = this.sdk.getSessionInfo;
        const info = await (cwd ? read(id, { dir: cwd }) : read(id));
        signal.throwIfAborted();
        if (info && info.sessionId !== id) return { state: "unknown" };
        if (info) return { state: "present", ref: sessionRef(info) };
        const exists = (index ?? await this.history.index(signal))(id);
        signal.throwIfAborted();
        return { state: exists === undefined ? "unknown" : exists ? "present" : "gone" };
      } catch {
        return { state: "unknown" };
      }
    },
    read: async (ref: NativeHistoryRequest) => {
      const read = this.sdk.getSessionMessages;
      const pages = offsetPages<TranscriptMessage>(page => read(ref.nativeId, { dir: ref.cwd, ...page }), m => m.uuid);
      const importAttachment = this.ctx.importAttachment;
      const turnCompletions = ref.includeCompletions
        ? Object.create(null) as NonNullable<NativeHistory["turnCompletions"]> : undefined;
      const clientMessageTurns = new Map<string, string>();
      const items = await historyToItems(pages, ref.resumeFrom, importAttachment ? block => retainNativeAttachment(importAttachment, block) : undefined,
        turnCompletions && { prompts: clientMessageTurns, pending: ref.pendingPrompts, turns: ref.pendingTurnIds,
          settled: (turn, outcome) => { turnCompletions[turn] = { outcome, durationMs: null }; } });
      let confirmedEmpty = false;
      if (!items.length) {
        const info = await this.sdk.getSessionInfo(ref.nativeId, { dir: ref.cwd }).catch(() => undefined);
        confirmedEmpty = info?.sessionId === ref.nativeId;
      }
      if (!turnCompletions) return { items, ...(confirmedEmpty && { confirmedEmpty }) };
      // Claude writes the UUID passed in the SDK user message into its transcript.
      return { items, ...(confirmedEmpty && { confirmedEmpty }), turnCompletions, clientMessageTurns };
    },
    readChildren: (handle: PersistenceHandle, parents: readonly Item[], prior: readonly ChildTranscript[] = []) => {
      return readChildHistory(handle, parents, prior, this.sdk.listSubagents, this.sdk.getSubagentMessages);
    },
    rename: ({ nativeId, cwd }: PersistenceHandle, title: string): Promise<void> => {
      return (this.sdk.renameSession)(nativeId, title, { dir: cwd });
    },
    archive: ({ nativeId, cwd }: PersistenceHandle, archived: boolean): Promise<void> => {
      const mutate = archived ? this.sdk.archiveSession : this.sdk.unarchiveSession;
      return mutate(nativeId, { dir: cwd });
    },
    delete: ({ nativeId, cwd }: PersistenceHandle): Promise<void> => {
      return deleteClaudeSession(nativeId, cwd, this.sdk.deleteSession);
    },
  };

  readDefaultMode(cwd: string) { return readDefaultMode(cwd, this.cli.extraArgs); }

  needsLaunchCatalog(settings: Partial<SessionSettings>) { return settings.adapterOptions?.fastMode !== undefined || settings.mode === "auto"; }

  launchDefaults(layers: readonly Partial<SessionSettings>[]): Partial<SessionSettings> {
    const styles = layers.flatMap(layer => typeof layer.adapterOptions?.outputStyle === "string" && layer.adapterOptions.outputStyle
      ? [layer.adapterOptions.outputStyle] : []);
    return styles.length ? { launchOutputStyles: [...new Set(styles)] } : {};
  }

  leavePlan(settings: SessionSettings, permission?: SessionSettings["permissionReport"]): SessionSettings {
    return { ...settings, inheritPermissionMode: undefined,
      mode: permission?.mode === "plan" ? settings.mode : permission?.mode ?? settings.mode };
  }

  validatePermission({ mode, nativePermission }: Partial<SessionSettings>, team: boolean) {
    if (mode === "custom" || nativePermission) throw new Error("Choose a Claude Code permission mode.");
    if (!team && mode === "read-only") throw new Error("Claude Code does not have a Read only permission mode.");
    if (mode !== undefined) claudeMode(mode);
  }

  resumeCommand(nativeId: string, settings: SessionSettings, context: { chat: boolean; mcpChoices: Record<string, boolean> }) {
    const launch = launchFor(settings.launch);
    const denied = [...new Set([...(launch?.disallowedTools ?? []), ...(context.chat ? ["EnterWorktree"] : [])])];
    const deniedMcpServers = Object.entries(context.mcpChoices).filter(([, enabled]) => !enabled).map(([serverName]) => ({ serverName }));
    const mode = settings.planMode ? "plan" : claudeMode(settings.mode);
    const active = settings.permissionReport?.mode;
    const flag = { ...(deniedMcpServers.length && { deniedMcpServers }), ...(launch?.advisorModel && { advisorModel: launch.advisorModel }) };
    return { executable: this.cliExecutable(),
      argv: [this.id, "--resume", nativeId, "--permission-mode", settings.permissionReport?.note ? mode : active ?? mode,
      ...(settings.extraRoots?.length ? ["--add-dir", ...settings.extraRoots] : []),
      ...(launch?.tools ? ["--tools", ...(launch.tools.length ? launch.tools : [""])] : []),
      ...(launch?.allowedTools?.length ? ["--allowedTools", ...launch.allowedTools] : []),
      ...(denied.length ? ["--disallowedTools", ...denied] : []),
      ...(launch?.settingSources ? ["--setting-sources", launch.settingSources.join(",")] : []),
      ...(launch?.appendSystemPrompt ? ["--append-system-prompt", launch.appendSystemPrompt] : []),
      ...(launch?.fallbackModel ? ["--fallback-model", launch.fallbackModel] : []),
      ...(launch?.agent ? ["--agent", launch.agent] : []),
      ...(Object.keys(flag).length ? ["--settings", JSON.stringify(flag)] : []),
    ], differences: [
      ...(!active ? ["Claude Code did not report the chat's active mode. The terminal will request " + mode + "."] : []),
      ...(active && settings.permissionReport?.note ? ["Claude Code reports " + active + ". The terminal will request " + mode + "."] : []),
    ] };
  }

  async createSession(config: SessionConfig): Promise<HarnessSession> {
    return ClaudeSession.start(this.sessionDeps(), config);
  }

  prepareResume(config: SessionConfig, { previousCwd, workspaceChanged, previousItems, history, costBaseline }: ResumeContext): Partial<SessionConfig> {
    const tail = history?.items.at(-1);
    const previousCostUsd = costBaseline && tail && previousItems.some(item => item.id === tail.id && item.turnId === costBaseline.turnId)
      ? costBaseline.totalUsd : undefined;
    const transcriptCwd = workspaceChanged
      ? config.mayStartFresh ? undefined : config.transcriptCwd ?? (folderKey(config.cwd) !== folderKey(previousCwd) ? previousCwd : undefined)
      : config.transcriptCwd;
    return { previousCostUsd, transcriptCwd };
  }

  childActivity(child: ChildTranscript) {
    return { nativeId: child.taskId ?? child.forkId ?? child.id, ...(child.taskId && { ownerId: child.ownerNativeId }) };
  }

  async resumeSession(handle: PersistenceHandle, config: SessionConfig): Promise<HarnessSession> {
    return ClaudeSession.resume(this.sessionDeps(), handle, config);
  }

  // ── Internals ─────────────────────────────────────────────────────

  private sessionDeps() {
    return {
      query: this.sdk.query,
      launchOptions: () => this.launchOptions(),
      effortProbes: this.effortProbes,
      defaultModel: async (cwd: string) => {
        const model = selectedModel(await this.catalog(cwd));
        if (!model) throw new Error("Claude Code could not resolve its default model.");
        return model.id;
      },
      log: this.ctx.log,
      rememberCreditGate: (cwd: string, model: string) => {
        this.rememberCreditGate(cwd, model);
        // A live rejection supersedes any successful draft validation cached before it.
        this.effortProbes.invalidate();
      },
      launchToolId: async (id: string, agent: string, cwd: string) => {
        const read = this.sdk.getSubagentMessages;
        const messages = await read(id, agent, { dir: cwd, limit: 1 });
        return messages[0]?.parent_tool_use_id ?? undefined;
      },
      getSessionMessages: (id: string, cwd: string) => (this.sdk.getSessionMessages)(id, { dir: cwd }),
      sessionTitle: async (id: string, cwd: string) => (await (this.sdk.getSessionInfo)(id, { dir: cwd }))?.customTitle,
      forkSession: this.sdk.forkSession,
    };
  }

  invalidate(cwd?: string): void {
    if (cwd !== undefined) {
      this.catalogCache.delete(folderKey(cwd));
      return;
    }
    this.catalogCache.clear();
    this.creditGates.clear();
    this.effortProbes.invalidate();
  }

  async dispose(): Promise<void> {
    this.invalidate();
  }
}

async function cliVersion(file: string, args: string[]) {
  const output = await run(file, [...args, "--version"]);
  return output?.trim().split(/\s+/)[0] || null;
}

function run(file: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 15_000 }, (err, stdout) => resolve(err && !stdout ? null : stdout));
  });
}
