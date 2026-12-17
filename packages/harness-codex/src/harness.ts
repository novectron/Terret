import { sandboxNotice } from "./sandbox-notice.ts";
import { npmRelease } from "./npm-release.ts";
import { nativeSettings } from "./setting-fields.ts";
import { launchFor } from "./launch-settings.ts";
import { reviewTargets } from "./code-review.ts";
import { delegationPolicy } from "./delegation-permissions.ts";
import { dirname } from "node:path";
import { instructionFiles } from "./instruction-files.ts";
import { readAgent, saveAgent } from "./agent-files.ts";
import type { AgentScope } from "@terret/protocol";
import { configWatchRules } from "./config-watch.ts";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { type NativeHistory } from "@terret/harness-api";
import { insideFolder } from "@terret/platform";
import { toolServerBinding, gitPrerequisite, initialProbe, missingExecutable, teamCapability, type CapabilityFlags, type CliOverrides, type DelegationChoice, type Harness, type HarnessContext, type HarnessSession, type NativeSessionLookup, type NativeSessionQuery, type PersistenceHandle, type SessionConfig } from "@terret/harness-api";
import type { ChildTranscript, CommandOption, HarnessCatalog, HarnessProbe, Item, NativeSessionRef } from "@terret/protocol";
import { defaultEffortLabel, permissionDetails, ReasoningSummaryLevel, type SessionSettings, ModelOption, ServiceTiers, type NativeEdit } from "@terret/protocol";
import { executionKey, writeExecutionRule } from "./execution-rules.ts";
import { configLayers, writeConfigValue } from "./native-settings.ts";
import type { ExtensionAction, ExtensionKind } from "@terret/protocol";
import { extensions, changeExtension, codexPluginDetails } from "./extensions.ts";
import { changeCodexMcp, codexMcpConfig, codexPresets, changeCodexPreset } from "./configuration.ts";
import type { HookChange, HookReveal, McpChange, PresetChange } from "@terret/protocol";
import { changeCodexHook, codexHooks, revealCodexHook } from "./hooks.ts";
import { connect, httpMcpServerArgs, processConnector, type CodexConnection, type Connector } from "./connection.ts";
import { setThreadName } from "./thread-title.ts";
import { readCodexConfig, writableUserLayer } from "./codex-config.ts";
import { mapRateLimits } from "./mapping.ts";
import { listModels } from "./models.ts";
import { excludedThread, listThreads, readChildThreads, readThreadHistory, searchThreads, threadRef } from "./history.ts";
import { missingThread, ProcessTransport } from "./rpc.ts";
import { CodexActiveWork } from "./active-work.ts";
import { CodexSandboxMode, codexLaunchCatalog, customPermissionEditor, launchPermission, permissionCliArgs, reportedCodexPolicy } from "./permissions.ts";
import { configuredDefaults, windowsSandbox, codexPolicyFor, defaultCodexMode, presetIds } from "./modes.ts";
import { codexAppliedEffort, codexDefaultEffort, configuredEffort, updateEffortState } from "./effort.ts";
import { resolveCodex, type CodexLaunch } from "./resolve.ts";
import { CodexSession } from "./session.ts";
import { readGoal } from "./goals.ts";
import { codexMemory } from "./memory.ts";
import type { MemoryAction } from "@terret/protocol";
import { savedPrompts } from "./prompts.ts";
import { forkTemporaryThread, recap, temporaryReply } from "./recap.ts";
import { mcpOverrides, readMcpDefaults } from "./mcp.ts";

type CodexHarnessOptions = CliOverrides & {
  connector?: Connector;
};

/** Built-in slash commands the adapter implements itself. */
const BUILTIN_COMMANDS: CommandOption[] = [
  { name: "compact", description: "Summarize the conversation to free up context", kind: "command" },
  { name: "goal", description: "Set a thread goal", kind: "command" },
];

const UTILITY_IDLE_MS = 60_000;

export class CodexHarness implements Harness {
  readonly conversationExport = "markdown" as const;
  includeReasoningInExport(settings: SessionSettings) { return settings.adapterOptions?.reasoningSummary !== "none"; }
  readonly defaultPermission = defaultCodexMode;
  readonly delegationPolicy = delegationPolicy;
  delegatedLaunch(launch: NonNullable<SessionSettings["launch"]>, model: string) { return { ...launch, model }; }
  readonly defaultModes = [defaultCodexMode, ...presetIds.filter(id => id !== defaultCodexMode)];
  needsLaunchCatalog(settings: Partial<SessionSettings>) { return settings.adapterOptions?.serviceTier !== undefined; }
  defaultModeFor(mode: SessionSettings["mode"]) { return mode === "auto-edit" ? this.defaultPermission : mode; }
  readonly goalPolicy = { stageFirstPrompt: true } as const;
  readonly sessionOptions = {
    serviceTier: {
      label: "Service tier", persistence: "session", transient: ["appliedServiceTier"],
      validate(value: unknown) {
        if (value !== null && (typeof value !== "string" || !value.length))
          throw new Error("Service tier must be a non-empty string or null.");
      },
      supportsDefault: (value: unknown, model: ModelOption | undefined) =>
        !!model?.serviceTiers?.length && (value === null || typeof value === "string" && model.serviceTiers.some(t => t.id === value)),
    },
    reasoningSummary: {
      label: "Reasoning summary", scope: "solo", persistence: "session",
      validate(value: unknown) {
        if (!ReasoningSummaryLevel.unwrap().safeParse(value).success)
          throw new Error("Choose a valid reasoning summary.");
      },
    },
  } as const;
  readonly updateDormantEffort = updateEffortState;
  readonly archiveOwner = "native" as const;
  readonly id = "codex";
  readonly displayName = "Codex";
  readonly testedVersions = { minimum: "0.172.0", latest: "0.177.3" };
  readonly instructionFiles = instructionFiles;
  readonly normalizeLaunch = launchFor;
  readonly configWatchRules = configWatchRules;
  readonly teamContract = { steerReceipts: true } as const;
  readonly toolTransport = "http" as const;
  readonly mcpInvocationIdKey = "callId";
  readonly mcpOverrides = "toggle" as const;
  readonly workspaceGrant = "turn" as const;
  readonly developerInstructionsMaxBytes = 4000;
  readonly activeSettingsAuthoritative = true as const;
  readonly autoCompactionFollowsTurn = true as const;

  validateLaunchChoice(catalog: HarnessCatalog, { permission }: { permission: DelegationChoice }) {
    const choice = launchPermission(permission);
    const profileId = permission.nativePermission?.kind === "profile" ? permission.nativePermission.id : undefined;
    if (profileId && !catalog.launch?.permissionProfiles?.some(profile => profile.id === profileId && !profile.disabledReason))
      throw new Error("The required permission profile is unavailable.");
    const choices = catalog.launch?.permissionChoices;
    if (choice.sandbox && choices?.sandbox && !choices.sandbox.includes(choice.sandbox))
      throw new Error("The required sandbox mode is unavailable.");
  }

  validatePermission({ mode, nativePermission }: Partial<SessionSettings>, team: boolean) {
    if ((mode === "custom" || nativePermission) && (team || mode !== "custom" || !nativePermission))
      throw new Error("Choose custom permissions for a solo Codex chat.");
    if (mode !== undefined) launchPermission({ mode, nativePermission });
  }

  readonly capabilities: CapabilityFlags = {
    mcpResourceCatalog: true, guardianRetry: true, pluginUpdatesRequireSource: true,
    presentation: {
      customPermissionEditor,
      permissionIcons: { "read-only": "lock", ask: "lock", auto: "shield", "auto-edit": "edit", "full-access": "unrestricted", custom: "lock" },
      sandbox: { messages: sandboxNotice, exemptMode: "full-access" },
      reasoningSummary: { default: "auto", options: [
        { id: "auto", label: "Auto" }, { id: "concise", label: "Concise" }, { id: "detailed", label: "Detailed" }, { id: "none", label: "None" },
      ] },
      sideAlias: "side",
      compact: { beforeSession: true, instructionsError: "Codex accepts /compact without summary instructions." },
      goal: { editLabel: "Edit", saveLabel: "Save", pause: "The CLI is continuing this goal.", budget: true },
      input: { structuredCommands: true, savedPromptPrefix: "prompts:", prependPlan: true, restoreFileMentions: true },
      configurationCommands: [
        { name: "hooks", section: "hooks", description: "Manage hooks" },
        { name: "mcp", section: "mcp", description: "Manage MCP servers", argument: "verbose" },
        { name: "memories", section: "instructions", description: "Read instructions and manage memory" },
        { name: "plugins", section: "plugins", description: "Manage plugins" },
        { name: "presets", section: "presets", description: "Manage saved prompts and commands" },
      ],
      launchFields: [
        { key: "provider", label: "Model provider", control: "text", suggestions: "providers" },
        { key: "model", label: "Model ID", control: "text" },
        { key: "webSearch", label: "Web search", control: "select", source: "webSearch", choices: ["disabled", "cached", "live"] },
        { key: "features", label: "Feature flags", control: "flags" },
      ],
      agentFile: { placeholder: "my-agent.toml", template: 'name = "my-agent"\ndescription = "Describe when to use this agent"\ndeveloper_instructions = """\n\n"""\n' },
      hookSettings: { lockEventAndMatcher: true, kindLabels: { mcpTool: "MCP tool" } },
      mcp: { transports: ["http", "stdio"] },
      activeWorkStatuses: { waitingOnApproval: "Waiting for approval", waitingOnUserInput: "Waiting for input" },
      autoTitleHelp: "Codex uses one small extra request.",
    },
    workspaceFolders: true, teamSuggestions: true,
    steer: true,
    fork: true,
    rewindConversation: true,
    rewindFiles: false,
    compact: true,
    planMode: true,
    threadMemory: true, planActions: true, forkChild: true, userExtensionPreferences: true,
  };
  resumeCommand(nativeId: string, settings: SessionSettings, context: { mcpChoices: Record<string, boolean> }) {
    const launch = launchFor(settings.launch);
    const report = settings.permissionReport;
    const facts = reportedCodexPolicy(report);
    const sandbox = CodexSandboxMode.safeParse(facts.sandbox).data;
    const choice = report?.profile ? { kind: "profile" as const, id: report.profile, approvalPolicy: facts.approvalPolicy, reviewer: facts.reviewer }
      : sandbox && facts.approvalPolicy && facts.reviewer
        ? { kind: "custom" as const, sandbox, approvalPolicy: facts.approvalPolicy, reviewer: facts.reviewer } : settings.nativePermission;
    const preset = settings.mode === "custom" ? undefined : codexPolicyFor(settings.mode);
    const policy = choice ? permissionCliArgs(choice) : preset && !report
      ? ["--sandbox", preset.sandbox, "--ask-for-approval", preset.approvalPolicy, "-c", "approvals_reviewer=" + preset.approvalsReviewer] : [];
    const config = (key: string, value: unknown) => value === undefined ? [] : ["-c", key + "=" + JSON.stringify(value)];
    return { executable: this.resolve()?.file, argv: [this.id, "resume", nativeId, ...policy,
      ...(settings.extraRoots ?? []).flatMap(path => ["--add-dir", path]),
      ...(sandbox === "workspace-write" && !report?.profile ? [
        ...config("sandbox_workspace_write.network_access", facts.networkAccess),
        ...config("sandbox_workspace_write.writable_roots", facts.writableRoots),
        ...config("sandbox_workspace_write.exclude_tmpdir_env_var", facts.excludeTmpdirEnvVar),
        ...config("sandbox_workspace_write.exclude_slash_tmp", facts.excludeSlashTmp),
      ] : []),
      ...config("model_provider", launch?.provider), ...config("model", launch?.model), ...config("web_search", launch?.webSearch),
      ...Object.entries(launch?.features ?? {}).flatMap(([name, enabled]) => config("features." + name, enabled)),
      ...Object.entries(context.mcpChoices).flatMap(([name, enabled]) => config("mcp_servers." + JSON.stringify(name) + ".enabled", enabled)),
    ], differences: [
      ...(!report || report.note || !choice ? ["The terminal cannot verify the chat's full Codex policy. " +
        (report ? [report.label, ...permissionDetails(report)].join(" · ") : "This chat has no active policy report.")] : []),
      ...(sandbox === "read-only" && facts.networkAccess && !report?.profile ?
        ["The terminal's read-only sandbox restricts the network. This chat allows it."] : []),
      ...(settings.planMode ? ["The Codex terminal opens outside Plan mode."] : []),
    ] };
  }
  resolvesShim(file: string) { return !!resolveCodex(file); }
  mcpLoginCommand(name: string) {
    return { args: [...this.cli.extraArgs ?? [], "mcp", "login", "--", name] };
  }

  cliExecutable() { return this.resolve()?.file; }
  readonly nativeSettings = nativeSettings;
  readonly installInstructionsUrl = "https://developers.openai.com/codex/cli/";
  readonly checkForUpdates = npmRelease;
  readonly terminalCommands = {
    login: ["codex", "login"], interactive: ["codex"],
    loginExecutablePolicy: "configured-cli" as const,
    sandboxSetupNote: "Run /setup-default-sandbox to set up or update the Windows sandbox.",
  };

  async setup(probe: HarnessProbe, tool: (name: string) => Promise<string | undefined>): Promise<NonNullable<HarnessProbe["setup"]>> {
    if (!probe.installed && this.cli.executable) return { hint: "Change or clear binary path." };
    const hint = probe.installed && probe.team && !probe.team.capable ? probe.team.reason : undefined;
    const prerequisite = await tool("git") ? undefined : gitPrerequisite();

    const launch = this.launch;
    if (probe.installed && /[\\/]OpenAI\.Codex_[^\\/]+[\\/]app[\\/]resources[\\/]codex\.exe$/i.test(probe.path ?? ""))
      return { prerequisite, hint: "Update the Codex desktop app to update its bundled CLI.", updateUrl: "https://developers.openai.com/codex/app/windows/" };
    if (probe.installed && launch && !launch.env.CODEX_MANAGED_BY_NPM) {
      const help = await readCli(launch, [...(this.cli.extraArgs ?? []), "--help"]);
      if (/^\s*update\s+\S/m.test(help ?? "")) return { command: ["codex", "update"], executablePolicy: "configured-cli", prerequisite, hint };
      return { hint: hint ?? "Follow the standalone update instructions for this Codex installation.", prerequisite, updateUrl: this.installInstructionsUrl };
    }
    const [node, npm] = await Promise.all([tool("node"), tool("npm")]);
    const npmCommand = node && npm ? [npm, "install", "-g", "@openai/codex"] : undefined;
    if (!probe.installed) {
      if (npmCommand) return { command: npmCommand, prerequisite };
      const powershell = await tool("powershell");
      if (powershell) return { prerequisite, command: [powershell, "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
        "irm https://chatgpt.com/codex/install.ps1 | iex"], hint: "Uses the official Windows standalone installer." };
      return { prerequisite, hint: "Use the Windows standalone installer in the Codex install instructions. It works without npm." };
    }
    const root = launch?.env.CODEX_MANAGED_PACKAGE_ROOT;
    if (root && npmCommand) return { command: [...npmCommand, "--prefix", dirname(dirname(dirname(root)))], updateChannel: "npm", prerequisite, hint };
    return { command: npmCommand, prerequisite, hint: hint ?? (npmCommand ? undefined : "Use the Codex install instructions to restore npm or install the standalone CLI.") };
  }

  private readonly ctx: HarnessContext;
  private readonly makeConnector: (args?: string[], env?: Record<string, string>, proxyCwd?: string) => Promise<Connector>;
  private readonly virtualCli: boolean;
  private cli: CliOverrides;
  private launch: CodexLaunch | null | undefined;
  /** Short-lived connection for probe/catalog calls, closed when idle. */
  private utility: Promise<CodexConnection> | undefined;
  /** The user's shell excludes per folder; reading them starts an app-server, so not on every launch. */
  private readonly shellExcludes = new Map<string, Promise<string[]>>();
  private utilityTimer: NodeJS.Timeout | undefined;
  private utilityRequests = 0;
  private warnedGoals = false;
  private version?: Promise<{ value: string | null; team: HarnessProbe["team"]; error?: string }>;
  private background?: Promise<CodexActiveWork | undefined>;

  activeWork() {
    return this.background ??= this.openActiveWork();
  }

  private async openActiveWork() {
    const launch = this.resolve();
    const args = this.cli.extraArgs ?? [];
    const help = launch && await readCli(launch, [...args, "resume", "--help"]);
    const command = launch && /--remote\b/.test(help ?? "") && /unix:\/\//.test(help ?? "")
      ? { executable: launch.file, args: [...args, "resume", "--remote", "unix://"] } : undefined;
    return new CodexActiveWork(cwd => this.makeConnector(undefined, undefined, cwd), command);
  }

  private warnGoals = (err: unknown) => {
    if (this.warnedGoals) return;
    this.warnedGoals = true;
    this.ctx.log("warn", "Codex thread goals unavailable", { err: String(err) });
  };

  async readNativeGoal(nativeId: string) {
    try {
      return await this.withUtility(async ({ rpc }) => {
        try { return await readGoal(rpc, nativeId); }
        finally {
          // Even a failed goal read may have loaded the thread as a writer.
          await rpc.call("thread/unsubscribe", { threadId: nativeId }, AbortSignal.timeout(5000))
            .catch(() => rpc.close());
        }
      });
    } catch (err) { this.warnGoals(err); return undefined; }
  }

  constructor(ctx: HarnessContext, opts: CodexHarnessOptions = {}) {
    this.ctx = ctx;
    this.cli = opts;
    const connector = opts.connector;
    this.virtualCli = !!connector;
    this.makeConnector = connector ? async () => connector : this.processConnector.bind(this);
  }

  configureCli(overrides: CliOverrides): void {
    this.cli = overrides;
    this.launch = undefined;
    this.version = undefined;
    this.background = undefined;
    this.invalidate();
  }

  async probe(): Promise<HarnessProbe> {
    const launch = this.resolve(true);
    this.version = undefined;
    if (!launch && !this.virtualCli) {
      return {
        ...initialProbe(null),
        team: teamCapability(this.displayName, null, this.testedVersions.minimum),
        error: missingExecutable(this.displayName, this.cli.executable),
      };
    }
    const { value: version, team, error } = await this.cliVersion();
    const probe = { ...initialProbe(launch?.file ?? null), installed: true, version, team };
    if (error) return { ...probe, error };
    try {
      const account = await this.withUtility((c) => c.rpc.call("account/read", {}));
      const a = account.account;
      const signedIn = a !== null || !account.requiresOpenaiAuth;
      return {
        ...probe,
        auth: {
          state: signedIn ? "signed-in" : "signed-out",
          account: a?.type === "chatgpt" ? (a.email ?? "ChatGPT account") : a?.type === "apiKey" ? "API key" : (a?.type ?? null),
          detail: a?.type === "chatgpt" ? `Plan: ${a.planType}` : null,
        },
      };
    } catch (err) {
      return { ...probe, error: String(err) };
    }
  }

  async catalog(cwd: string): Promise<HarnessCatalog> {
    return this.withUtility(async connection => {
      const { rpc } = connection;
      const models: ModelOption[] = [];
      for await (const m of listModels(rpc)) {
        if (m.hidden) continue;
        models.push({
          id: m.model,
          label: m.displayName,
          description: m.description,
          isDefault: m.isDefault,
          older: !!(m.upgrade || m.upgradeInfo || ("deprecated" in m && m.deprecated === true)),
          efforts: m.supportedReasoningEfforts.map((e) => ({ id: e.reasoningEffort, label: defaultEffortLabel(e.reasoningEffort), description: e.description })),
          defaultEffort: m.defaultReasoningEffort,
          serviceTiers: ServiceTiers.safeParse(m.serviceTiers).data?.map(({ id, name, description }) =>
            ({ id, name, description, ...(id === "default" && { standard: true }) })),
          defaultServiceTier: typeof m.defaultServiceTier === "string" && m.defaultServiceTier !== "default" ? m.defaultServiceTier : null,
        });
      }

      const commands = [...BUILTIN_COMMANDS];
      try {
        const skills = await rpc.call("skills/list", { cwds: [cwd] });
        for (const entry of skills.data) {
          for (const s of entry.skills) {
            if (!s.enabled || !s.path) continue;
            commands.push({ name: s.name, description: s.shortDescription ?? s.description, kind: "skill", path: s.path });
          }
        }
      } catch (err) {
        this.ctx.log("warn", "codex skills/list failed", { err: String(err) });
      }

      if (connection.init.codexHome) commands.push(...await savedPrompts(connection.init.codexHome, this.ctx.log));
      const response = await readCodexConfig(rpc, cwd).catch(() => undefined);
      const configured = response && configuredEffort(response);
      const tier = response?.config.service_tier;
      const alias = tier === "fast" ? "priority" : tier === "priority" ? "fast" : undefined;
      const defaults = configuredDefaults(response?.config);
      if (defaults.configuredModel && !models.some(m => m.id === defaults.configuredModel))
        models.push(ModelOption.parse({ id: defaults.configuredModel, label: defaults.configuredModel }));
      for (const model of models) {
        const recommended = model.defaultEffort ?? undefined;
        model.effortInfo = codexAppliedEffort(null, codexDefaultEffort(recommended, configured), recommended);
        if (typeof tier === "string") {
          const tiers = model.serviceTiers ?? [];
          model.configuredServiceTier = tier === "default" || tier === "standard" ? null
            : tiers.find(t => t.id === tier)?.id ?? tiers.find(t => t.id === alias)?.id ?? model.defaultServiceTier ?? null;
        }
      }
      const selected = models.find(m => m.id === defaults.configuredModel) ?? models.find(m => m.isDefault) ?? models[0];
      const [catalog, sandbox] = await Promise.all([codexLaunchCatalog(rpc, cwd), windowsSandbox(connection)]);
      const modes = catalog.modes.map(mode => ({
        ...mode, ...(sandbox && sandbox !== "ready" && !mode.dangerous && { defaultUnavailable: true as const }),
      }));
      return { models, ...defaults,
        configuredServiceTier: selected?.configuredServiceTier,
        ...catalog, modes, commands,
        nativeReview: true, reviewTargets: [...reviewTargets], windowsSandbox: sandbox };
    });
  }

  extensions(kind: ExtensionKind, project?: string) {
    return this.withUtility(c => extensions(c, kind, project));
  }

  inspectExtension(id: string, scope: string, project?: string) {
    return this.withUtility(c => codexPluginDetails(c, id, scope, project));
  }

  changeExtension(action: ExtensionAction, project?: string) {
    return this.withUtility(c => changeExtension(c, action, project));
  }

  private agentHome(scope: AgentScope, cwd?: string) {
    if (scope === "project") return;
    return this.withUtility(async ({ rpc }) => {
      const user = writableUserLayer((await readCodexConfig(rpc, cwd, { layers: true })).layers);
      if (user?.name.type !== "user") throw new Error("Codex did not report its writable user scope.");
      return dirname(user.name.file);
    });
  }

  readonly agentFiles = {
    read: async (scope: AgentScope, cwd: string | undefined, filename: string) => {
      return readAgent(scope, cwd, filename, await this.agentHome(scope, cwd));
    },
    save: async (scope: AgentScope, cwd: string | undefined, filename: string, version: string, text: string | null) => {
      saveAgent(scope, cwd, filename, version, text, await this.agentHome(scope, cwd));
    },
  };

  readonly configuration = {
    presets: (cwd?: string) => { return this.withUtility(({ rpc }) => codexPresets(rpc, cwd)); },
    hooks: (cwd: string) => { return this.withUtility(({ rpc }) => codexHooks(rpc, cwd, [])); },
    revealHook: (cwd: string, reveal: HookReveal) => { return this.withUtility(({ rpc }) => revealCodexHook(rpc, cwd, reveal)); },
    changeHook: (cwd: string, change: HookChange) => { return this.withUtility(({ rpc }) => changeCodexHook(rpc, cwd, change)); },
    changePreset: (change: PresetChange, cwd?: string) => { return this.withUtility(({ rpc }) => changeCodexPreset(rpc, change, cwd)); },
    mcpConfig: (_cwd: string, project?: string) => {
      return this.withUtility(({ rpc }) => codexMcpConfig(rpc, project));
    },
    changeMcp: (change: McpChange, cwd: string) => {
      return this.withUtility(({ rpc }) => changeCodexMcp(rpc, async (args, folder) => {
        const launch = this.resolve();
        if (!launch) throw new Error("Codex was not found.");
        return new Promise<string>((resolve, reject) => {
          execFile(launch.file, [...this.cli.extraArgs ?? [], ...args], {
            cwd: folder, env: { ...process.env, ...launch.env }, windowsHide: true, timeout: 60_000,
          }, (err, stdout) => err ? reject(new Error("Codex could not complete this configuration command.")) : resolve(stdout));
        });
      }, change, cwd));
    },
    layers: (cwd?: string) => {
      return this.withUtility(({ rpc }) => configLayers(rpc, cwd));
    },
    write: (cwd: string | undefined, edit: NativeEdit) => {
      return this.withUtility(async ({ rpc, init }) => {
        if (!executionKey(edit.key)) return writeConfigValue(rpc, cwd, edit);
        const launch = this.resolve();
        if (!launch) throw new Error(missingExecutable(this.displayName, this.cli.executable));
        const { layers } = await readCodexConfig(rpc, cwd, { layers: true });
        return writeExecutionRule(layers, edit, launch, init.codexHome, cwd);
      });
    },
  };

  readRateLimits() {
    return this.withUtility(async ({ rpc }) => {
      const report = await rpc.call("account/rateLimits/read", {}, AbortSignal.timeout(15_000));
      const buckets = Object.entries(report.rateLimitsByLimitId ?? {});
      return buckets.length ? buckets.flatMap(([id, bucket]) => bucket
        ? mapRateLimits({ ...bucket, limitName: bucket.limitName ?? id }) : []) : mapRateLimits(report.rateLimits);
    });
  }

  async recap(source: PersistenceHandle, model: string | null, { lastTurnId, attribution }: { lastTurnId: string; attribution: string }) {
    const { rpc } = await connect(await this.makeConnector(), undefined, AbortSignal.timeout(10_000));
    try { return await recap(rpc, source, model, lastTurnId, attribution); }
    finally { await rpc.close(); }
  }

  async sideQuestion({ nativeId, cwd }: PersistenceHandle, model: string | null, lastTurnId: string, question: string,
    { mcpChoices }: { mcpChoices: Record<string, boolean> }) {
    const { rpc } = await connect(await this.makeConnector(), undefined, AbortSignal.timeout(10_000));
    try {
      const signal = AbortSignal.timeout(60_000);
      const config = Object.keys(mcpChoices).length ? mcpOverrides(mcpChoices, readMcpDefaults(await readCodexConfig(rpc, cwd))) : undefined;
      const threadId = await forkTemporaryThread(rpc, nativeId, { lastTurnId, cwd, model, config,
        developerInstructions: "Answer this side question using the inherited conversation. Do not continue the prior task or use tools.",
      }, signal);
      return await temporaryReply(rpc, threadId, question, signal);
    } finally { await rpc.close(); }
  }

  readonly nativeLocation = {
    locate: async ({ nativeId }: PersistenceHandle) => {
      const { thread } = await this.withUtility(({ rpc }) => rpc.call("thread/read",
        { threadId: nativeId, includeTurns: false }, AbortSignal.timeout(5_000)));
      if (thread.id !== nativeId || excludedThread(thread)) throw new Error("Codex could not find the conversation");
    },
    verify: async (handle: PersistenceHandle) => {
      await this.nativeLocation.locate(handle);
      return true;
    },
  };

  recoverResumeSettings(settings: SessionSettings, previousRoots: string[]) {
    return settings.extraRoots === undefined ? { ...settings, extraRoots: previousRoots } : settings;
  }

  childActivity(child: ChildTranscript) {
    return { nativeId: child.processId ?? child.forkId ?? child.id, ...(child.processId && { ownerId: child.parentId }) };
  }

  readonly history = {
    list: (query: NativeSessionQuery = {}): AsyncIterable<NativeSessionRef[]> => {
      return listThreads(params => this.withUtility(({ rpc }) => rpc.call("thread/list", params, query.signal)), query);
    },
    search: async (query: string, includeArchived: boolean | "only") => {
      try { return await this.withUtility(({ rpc }) => searchThreads(rpc, query, includeArchived)); }
      catch { return null; }
    },
    lookup: async (nativeId: string, signal: AbortSignal): Promise<NativeSessionLookup> => {
      try {
        return await this.withUtility(async ({ rpc, init }) => {
          const { thread } = await rpc.call("thread/read", { threadId: nativeId, includeTurns: false }, signal);
          if (thread.id !== nativeId) return { state: "unknown" };
          if (excludedThread(thread)) return { state: "present" };
          // thread/read has no archive flag. Only the CLI's own rollout roots establish the state.
          let archived: boolean | null = null;
          if (thread.path && insideFolder(join(init.codexHome, "archived_sessions"), thread.path)) archived = true;
          else if (thread.path && insideFolder(join(init.codexHome, "sessions"), thread.path)) archived = false;
          else {
            // path is experimental. Accept positive membership in either partition on servers that omit it.
            for (const partition of [false, true]) {
              const page = await rpc.call("thread/list", {
                includedThreadIds: [nativeId], sourceKinds: ["cli", "vscode", "appServer"], archived: partition,
              }, signal).catch(() => undefined);
              if (page?.data.some(t => t.id === nativeId)) { archived = partition; break; }
            }
          }
          signal.throwIfAborted();
          return { state: "present", ref: { ...threadRef(thread, !!archived), archived } };
        });
      } catch (err) {
        return { state: missingThread(err, "thread/read", nativeId) ? "gone" : "unknown" };
      }
    },
    read: async (ref: { nativeId: string; cwd: string; resumeFrom?: readonly Item[]; includeCompletions?: boolean }): Promise<NativeHistory> => {
      try {
        const history = await this.withUtility(({ rpc }) => readThreadHistory(rpc, ref.nativeId, ref.resumeFrom, ref.includeCompletions));
        return history.items.length ? history : { ...history, confirmedEmpty: true };
      } catch (err) {
        // An unused thread has nothing to import. Its resume decides whether to start a new thread.
        if (!ref.includeCompletions && ref.resumeFrom && missingThread(err, "thread/read", ref.nativeId)) return { items: [] };
        throw err;
      }
    },
    readChildren: (handle: PersistenceHandle, parents: readonly Item[], saved?: readonly ChildTranscript[]) => {
      return this.withUtility(({ rpc }) => readChildThreads(rpc, handle.nativeId, parents, saved));
    },
    rename: async ({ nativeId }: PersistenceHandle, title: string): Promise<void> => {
      await this.withUtility(({ rpc }) => setThreadName(rpc, nativeId, title));
    },
    archive: async ({ nativeId }: PersistenceHandle, archived: boolean): Promise<void> => {
      await this.withUtility(({ rpc }) => rpc.call(archived ? "thread/archive" : "thread/unarchive", { threadId: nativeId }));
    },
    delete: async ({ nativeId }: PersistenceHandle): Promise<void> => {
      try { await this.withUtility(({ rpc }) => rpc.call("thread/delete", { threadId: nativeId })); }
      catch (err) {
        if (!missingThread(err, "thread/delete", nativeId)) throw err;
        const check = await this.history.lookup(nativeId, AbortSignal.timeout(5_000));
        if (check.state !== "gone") throw err;
      }
    },
  };

  createSession(config: SessionConfig): Promise<HarnessSession> {
    return CodexSession.start(this.sessionDeps(), config);
  }

  resumeSession(handle: PersistenceHandle, config: SessionConfig): Promise<HarnessSession> {
    return CodexSession.resume(this.sessionDeps(), handle, config);
  }

  /** The utility app-server read config at startup; a fresh one sees the change. */
  invalidate(): void {
    this.shellExcludes.clear();
    void this.closeUtility();
  }

  dispose() { return this.closeUtility(); }

  private async closeUtility(): Promise<void> {
    if (this.utilityTimer) clearTimeout(this.utilityTimer);
    const u = this.utility;
    this.utility = undefined;
    if (u) await (await u.catch(() => undefined))?.rpc.close();
  }

  // ── Internals ─────────────────────────────────────────────────────

  homeMemory(action: Exclude<MemoryAction, { kind: "setMode" }>) {
    return this.withUtility(({ rpc }) => codexMemory(rpc, undefined, action));
  }

  private sessionDeps() {
    return {
      // The host can rotate the session's credentials between process launches.
      connect: (config: SessionConfig) => this.connectSession(config),
      log: this.ctx.log,
      warnGoals: this.warnGoals,
    };
  }

  private resolve(refresh = false): CodexLaunch | null {
    if (refresh || this.launch === undefined) this.launch = resolveCodex(this.cli.executable);
    return this.launch;
  }

  private cliVersion() {
    return this.version ??= (async () => {
      const launch = this.resolve();
      const output = launch && await readCli(launch, [...(this.cli.extraArgs ?? []), "--version"]);
      const value = output?.trim().replace(/^codex-cli\s+/, "") || null;
      const team = teamCapability(this.displayName, value, this.testedVersions.minimum);
      return { value, team, error: team?.capable === false && (launch || !this.virtualCli) ? team.reason : undefined };
    })();
  }

  private async processConnector(args?: string[], env?: Record<string, string>, proxyCwd?: string): Promise<Connector> {
    const launch = this.resolve();
    if (!launch) throw new Error(missingExecutable(this.displayName, this.cli.executable));
    const cliArgs = this.cli.extraArgs;
    const { error } = await this.cliVersion();
    if (error) throw new Error(error);
    if (proxyCwd) return () => new ProcessTransport(launch.file, [...cliArgs ?? [], "app-server", "proxy"], {
      cwd: proxyCwd, env: { ...process.env, ...launch.env },
    });
    return processConnector(launch, args, env, cliArgs);
  }

  /** Cleared by `invalidate()`, which the config watcher calls when ~/.codex changes. */
  private cachedShellExcludes(base: Connector, cwd: string): Promise<string[]> {
    let read = this.shellExcludes.get(cwd);
    if (!read) {
      read = readShellExcludes(base, cwd);
      read.catch(() => this.shellExcludes.delete(cwd));
      this.shellExcludes.set(cwd, read);
    }
    return read;
  }

  private async connectSession(config: SessionConfig): Promise<CodexConnection> {
    const log = (message: string) => this.ctx.log("warn", message);
    const { servers, revoke } = toolServerBinding(config);
    try {
      const args = config.extraArgs ?? [];
      const base = await this.makeConnector(args, config.env);
      if (!servers.length) return connect(base, log);
      const excluded = await this.cachedShellExcludes(base, config.cwd);
      const sessionArgs = [...args, ...httpMcpServerArgs(servers, excluded)];
      const env = { ...config.env, ...Object.fromEntries(servers.map(s => [s.tokenEnvVar, s.token])) };
      const connection = await connect(await this.makeConnector(sessionArgs, env), log);
      connection.rpc.onClose(revoke);
      return connection;
    } catch (err) {
      revoke();
      throw err;
    }
  }

  private async withUtility<T>(fn: (c: CodexConnection) => Promise<T>): Promise<T> {
    if (this.utilityTimer) clearTimeout(this.utilityTimer);
    this.utilityRequests++;
    try {
      return await fn(await this.utilityConnection());
    } finally {
      // A shorter catalog request can finish while a long history is still being imported.
      if (--this.utilityRequests === 0) {
        this.utilityTimer = setTimeout(() => void this.closeUtility(), UTILITY_IDLE_MS);
        this.utilityTimer.unref();
      }
    }
  }

  private async utilityConnection(): Promise<CodexConnection> {
    while (this.utility) {
      const cached = this.utility;
      const connection = await cached.catch(() => undefined);
      if (this.utility !== cached) continue;
      if (connection && !connection.rpc.closed) return connection;
      this.utility = undefined;
    }
    const opening = this.makeConnector().then(connector =>
      connect(connector, message => this.ctx.log("warn", message), AbortSignal.timeout(10_000)));
    this.utility = opening;
    try { return await opening; }
    catch (error) {
      if (this.utility === opening) this.utility = undefined;
      throw error;
    }
  }
}

/** Read the effective profile and project config before the CLI array override, without the session credential. */
async function readShellExcludes(base: Connector, cwd: string): Promise<string[]> {
  const reader = await connect(base);
  try {
    const { config } = await readCodexConfig(reader.rpc, cwd);
    const policy = config.shell_environment_policy;
    const exclude = policy && typeof policy === "object" && !Array.isArray(policy) ? policy.exclude : undefined;
    if (exclude == null) return [];
    if (!Array.isArray(exclude) || !exclude.every(value => typeof value === "string")) {
      throw new Error("Expected Codex shell_environment_policy.exclude to be a list of strings");
    }
    return exclude;
  } finally {
    await reader.rpc.close();
  }
}

function readCli(launch: CodexLaunch, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(launch.file, args, { env: { ...process.env, ...launch.env }, windowsHide: true, timeout: 10_000 }, (err, stdout) => {
      resolve(err ? null : stdout);
    });
  });
}
