import type { DelegationChoice, DelegationPolicy } from "./delegation.ts";
import type { SetupTool, UpdateProvider } from "./updates.ts";
import type {
  EffectiveWorkspace,
  ModelOption,
  NativeSettingDescriptor,
  SessionFolders,
  HookChange, HookDisclosure, HookInventory, HookReveal, McpChange, McpChangeResult, McpDetails, McpInventory, PresetChange, PresetInventory,
  PluginDetails,
  ExtensionList,
  ExtensionKind,
  ExtensionAction,
  NativeEdit,
  NativeLayer,
  ChildTranscript,
  DraftEffort,
  ContextReading,
  CodeReview,
  DocumentUsage,
  FileChange,
  FileRewindOutcome,
  ForkPoint,
  GoalPatch,
  MemoryAction,
  MemoryControls,
  SessionGoal,
  HarnessInfo,
  AgentScope, InstructionFile, InstructionSource,
  HarnessCatalog,
  Item,
  LimitReading,
  RateLimitWindow,
  NativeSessionRef,
  HarnessId,
  HarnessProbe,
  McpServer,
  PermissionMode,
  QuestionItem,
  QuestionAnswers,
  RequestResponse,
  SessionEvent,
  SessionSettings, SessionSettingsPatch,
  TeamPermission,
  TurnCompletion,
  UserInput,
  UserInputOptions,
} from "@terret/protocol";

/** History readers project native item and turn IDs onto the supplied saved transcript before returning. */
export type NativeHistory = { items: Item[]; confirmedEmpty?: boolean; turnCompletions?: Record<string, TurnCompletion>; turnIds?: ReadonlySet<string>;
  clientMessageTurns?: ReadonlyMap<string, string> };

export type NativeHistoryRequest = { nativeId: string; cwd: string; resumeFrom?: readonly Item[]; includeCompletions?: boolean;
  pendingTurnIds?: ReadonlySet<string>;
  pendingPrompts?: ReadonlyMap<string, { turnId: string | null; steer: boolean }> };

/**
 * Everything needed to bring a harness session back after a restart.
 * `nativeId` is the harness's own id (Codex thread id, Claude session id).
 */
export type PersistenceHandle = {
  harness: HarnessId;
  nativeId: string;
  cwd: string;
};

/** IDs absent from the mapping remain stable in the fork. */
export type ForkHandle = PersistenceHandle & {
  sourceItems?: ReadonlyMap<string, string>;
  sourceTurns?: ReadonlyMap<string, string>;
  omittedItems?: ReadonlySet<string>;
  omittedTurns?: ReadonlySet<string>;
};
export type HistoryPrompt = Pick<Item, "id" | "turnId">;

/** Terret supplies these only to the process that owns this session. */
export type ToolServer =
  | { kind: "sdk"; name: string; instance: unknown; preapprovedTools?: string[] }
  | {
      kind: "http";
      name: string;
      url: string;
      tokenEnvVar: string;
      token: string;
      preapprovedTools?: string[];
      /** Release this launch's credential when its process exits or fails to start. */
      revoke?: () => void;
    };

export type ToolInvocationContext = { invocationId?: string };
export type ToolResponse = {
  content: ({ type: "text"; text: string } | { type: "image"; mimeType: "image/jpeg"; data: string })[];
  isError?: boolean;
};
export type ToolDefinition = {
  name: string; description: string; schema: import("zod").ZodObject;
  invoke(args: unknown, context?: ToolInvocationContext): Promise<ToolResponse> | ToolResponse;
  eager?: boolean;
  strict?: boolean;
};
type ToolTransport = "http" | ((name: string, tools: ToolDefinition[]) => unknown);

export type ResumeContext = {
  previousCwd: string;
  workspaceChanged?: boolean;
  previousItems: readonly Item[];
  history?: NativeHistory | null;
  costBaseline?: { turnId: string; totalUsd: number };
};

export type SessionRole = "solo" | "teamMember" | "inactiveTeamMember";

export type SessionConfig = {
  role?: SessionRole;
  options?: Partial<SessionSettings>;
  /** Whether native automatic titles are enabled. */
  autoTitle?: () => boolean;
  savedChildren?: readonly ChildTranscript[];
  cwd: string;
  folders?: SessionFolders;
  /** The native transcript can live under a different checkout. */
  transcriptCwd?: string;
  /** Last reported total when the resumed transcript still ends at that turn. */
  previousCostUsd?: number;
  documents?: {
    /** Host-owned workspace copy lifecycle for adapters whose CLI needs a file inside the session folder. */
    copies?: {
      copy(source: string, name: string, cwd: string): { path: string; release: () => void };
      retain(path: string): (() => void) | undefined;
    };
    /** Revision-bound aggregate of saved prompt document usage for budget checks without rescanning history. */
    usage?: () => { revision: number; usage: DocumentUsage; hasPrompt(id: string): boolean };
  };
  /** The Terret has no stored agent reply, even after reading the native history. */
  mayStartFresh?: boolean;
  /** A private chat has no project checkout or file checkpoints. */
  chat?: boolean;
  model?: string | null;
  taskFolder?: string;
  /** Read the current task grant just before dispatch. */
  taskWorkspace?: {
    current: () => string[] | undefined;
    applied: (roots: string[]) => void;
  };
  effort?: string | null;
  effortState?: { read(): unknown; save(state: unknown, settings?: SessionSettings): void };
  mode: PermissionMode;
  planMode?: boolean;
  /** Extra system/developer instructions appended to the harness defaults. */
  instructions?: string;
  /** App instructions for a solo integration, separate from team dispatch. */
  soloInstructions?: () => string;
  instructionState?: {
    enabled: boolean;
    core(): string | undefined;
    rules(): string;
    source(): string | null;
    saveSource(turnId: string | null): void;
    read(nativeId: string): { version: string; turnId: string | null; viaPrompt: number } | undefined;
    save(nativeId: string, version: string, turnId: string | null, viaPrompt: boolean): void;
    invalidate(nativeId: string, dropped?: readonly string[]): void;
  };
  /** Process overrides are read again whenever the adapter reconnects. */
  extraArgs?: string[];
  env?: Record<string, string>;
  mcpChoices?: Record<string, boolean>;
  /** Reconcile saved choices with the native config used for this thread launch. */
  onMcpConfigRead?(defaults: ReadonlyMap<string, boolean> | undefined): void;
  toolServers?: ToolServer[];
  /** A reconnect also catches up the resumed id before issuing fresh launch credentials. */
  onRestart?: (resumeId?: string) => SessionConfig | Promise<SessionConfig>;
  /** Team-capable adapters deliver these instructions outside the user prompt. */
  teamInstructions?: readonly string[];
  /** Team-only edit evidence from tools that have no item in the parent transcript. */
  recordSubagentEdit?: (turnId: string, itemId: string, changes: FileChange[], at?: number) => void;
};

/** The host can retry the dispatch when the harness is ready for another turn. */
export class BusyError extends Error {
  constructor() {
    super("The session is busy");
    this.name = "BusyError";
  }
}

/** The native action is stale and can be retried after refreshing. */
export class ConflictError extends Error {}

/** A different responder or the harness itself has already closed this prompt. */
export class RequestNotPendingError extends Error {
  constructor(requestId: string) {
    super(`No pending request ${requestId}`);
  }
}

export type ConfigWatchRule = {
  dir: string;
  recursive: boolean;
  match(relativePath: string): boolean;
  fingerprint?(): string;
};

type HarnessCapabilities = HarnessInfo["capabilities"];

export type CapabilityFlags = Omit<HarnessCapabilities, "presentation" | "instructionFiles" | "editAgentFiles" | "presets" |
  "resumeInTerminal" | "extensions" | "recap" | "sideQuestion" | "plainTextExport" | "updates"> & {
  presentation?: Omit<NonNullable<HarnessCapabilities["presentation"]>, "defaultPermission" | "planPermission" | "teamPermissions">;
} & Required<Pick<HarnessCapabilities,
  "steer" | "fork" | "rewindConversation" | "rewindFiles" | "compact" | "planMode"
>>;

export type HarnessContext = {
  /** Persist decoded native attachment bytes in host-managed storage and return its managed path. */
  importAttachment?: (bytes: Uint8Array, media: { extension: string; mediaType: string }) => string;
  log: (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;
};

export type NativeSessionQuery = {
  /** Omit to enumerate conversations across every folder. */
  cwd?: string;
  /** The picker reads active conversations. `"all"` asks for both archive states in one call, where the CLI can list them together. */
  archived?: boolean | "all";
  signal?: AbortSignal;
};

/** A transcript may exist even when the CLI cannot extract its list metadata. */
export type NativeSessionLookup =
  | { state: "gone" }
  | { state: "unknown" }
  | { state: "present"; ref?: Omit<NativeSessionRef, "archived"> & { archived: boolean | null } };

/** A pass can prove a transcript exists even if another directory was unreadable. */
export type NativeTranscriptIndex = (nativeId: string) => boolean | undefined;

export type CliOverrides = { executable?: string | null; extraArgs?: string[] };

export interface ActiveWorkProvider {
  list(cwd: string): Promise<import("@terret/protocol").NativeActiveWork[]>;
  attach?(work: import("@terret/protocol").NativeActiveWork):
    { executable: string; args: string[] } | undefined | Promise<{ executable: string; args: string[] } | undefined>;
  logs?(work: import("@terret/protocol").NativeActiveWork, cwd: string): Promise<string>;
  stop?(work: import("@terret/protocol").NativeActiveWork, cwd: string): Promise<void>;
}

/** One harness (one CLI). Stateless apart from caches; sessions hold the processes. */
export interface Harness {
  activeWork?(): ActiveWorkProvider | undefined | Promise<ActiveWorkProvider | undefined>;
  readonly id: HarnessId;
  readonly displayName: string;
  /** The last CLI release tested with Terret. Informational only. */
  readonly testedVersion?: string;
  readonly capabilities: CapabilityFlags;
  normalizeLaunch?(launch: NonNullable<SessionSettings["launch"]>): Record<string, unknown> | undefined;
  /** Delivery receipt and native instruction guarantees required for team membership. */
  readonly teamContract?: {
    readonly steerReceipts?: true | "session";
    checkSteer?(nativeId: string, dispatchId: string, turnId: string): Promise<"delivered" | "pending" | "unknown" | "other">;
  };
  readonly toolTransport?: ToolTransport;
  /** For negotiated HTTP transport, check before issuing bindings or instructions.
   * Recheck at launch before passing tools to the agent. */
  supportsHttpTools?(cwd: string): Promise<boolean>;
  readonly developerInstructionsMaxBytes?: number;
  readonly mcpOverrides?: "disable" | "toggle";
  readonly workspaceGrant?: "launch" | "turn";
  readonly archiveListing?: "combined";
  readonly activeSettingsAuthoritative?: true;
  prepareResume?(config: SessionConfig, context: ResumeContext): Partial<SessionConfig>;
  recoverResumeSettings?(settings: SessionSettings, previousRoots: string[]): SessionSettings;
  childActivity?(child: ChildTranscript): { nativeId: string; ownerId?: string };
  readonly autoCompactionFollowsTurn?: true;
  leavePlan?(settings: SessionSettings, permission?: SessionSettings["permissionReport"]): SessionSettings;
  validatePermission?(patch: Partial<SessionSettings>, team: boolean): void;
  resolvesShim?(file: string): boolean;
  cliExecutable?(): string | undefined;
  mcpLoginCommand?(name: string): { args: string[]; note?: string };
  /** Optional MCP request `_meta` key carrying the CLI's native tool-call ID. */
  readonly mcpInvocationIdKey?: string;
  configureCli?(overrides: CliOverrides): void;
  probe(): Promise<HarnessProbe>;
  /** Notify the host when live work changes the cached account state. */
  onAuthChanged?(notify: () => void): void;
  /** Explicit user request to retry a cached readiness check. */
  invalidateProbe?(): void;
  catalog(cwd: string): Promise<HarnessCatalog>;
  supportsPrLookup?(): Promise<boolean>;
  linkedPr?(cwd: string, nativeId: string, signal?: AbortSignal): Promise<{ number: number; url: string } | undefined>;
  configWatchRules?(): ConfigWatchRule[];
  watchProjectSettings?(cwd: string, changed: () => void): () => void;
  instructionFiles?(cwd: string, home?: string, loaded?: InstructionSource[]): Promise<InstructionFile[]> | InstructionFile[];
  readonly agentFiles?: {
    read(scope: AgentScope, project: string | undefined, filename: string): Promise<{ text: string; version: string }> | { text: string; version: string };
    save(scope: AgentScope, project: string | undefined, filename: string, version: string, text: string | null): Promise<void> | void;
  };
  extensionReload?(action: ExtensionAction, project?: string): { kind: "plugins" | "skills"; project?: string } | undefined;
  readonly delegationPolicy?: DelegationPolicy;
  delegatedLaunch?(launch: NonNullable<SessionSettings["launch"]>, model: string): NonNullable<SessionSettings["launch"]>;
  readonly defaultModes?: readonly PermissionMode[];
  defaultModeFor?(mode: PermissionMode): PermissionMode;
  needsLaunchCatalog?(settings: Partial<SessionSettings>): boolean;
  launchDefaults?(layers: readonly Partial<SessionSettings>[]): Partial<SessionSettings>;
  readonly defaultPermission: SessionSettings["mode"];
  readonly planPermission?: PermissionMode;
  readonly teamPermissions?: Readonly<Record<PermissionMode, TeamPermission>>;
  validateLaunchChoice?(catalog: HarnessCatalog, choice: { permission: DelegationChoice }): void;
  readonly sessionOptions?: Readonly<Record<string, {
    label: string;
    scope?: "solo" | "unqueued";
    persistence: "session" | "native";
    invalidate?: readonly (keyof SessionSettings)[];
    transient?: readonly (keyof SessionSettings)[];
    validate?(value: unknown): void;
    supportsDefault?(value: unknown, model: ModelOption | undefined, catalog: HarnessCatalog): boolean;
  }>>;
  readDefaultMode?(cwd: string): Promise<SessionSettings["mode"] | undefined>;
  draftEffort?(cwd: string, model: string | null): Promise<DraftEffort>;
  updateDormantEffort?(previous: unknown, settings: SessionSettings, patch: Partial<SessionSettings>): unknown;
  normalizePermission?(settings: SessionSettings, patch?: Partial<SessionSettings>, team?: boolean): SessionSettings;
  extensions?(kind: ExtensionKind, project: string | undefined, cwd: string): Promise<ExtensionList>;
  inspectExtension?(id: string, scope: string, project: string | undefined, cwd: string): Promise<PluginDetails>;
  changeExtension?(action: ExtensionAction, project: string | undefined, cwd: string): Promise<string>;
  readonly configuration?: {
    layers?(cwd?: string): Promise<NativeLayer[]>;
    write?(cwd: string | undefined, edit: NativeEdit, context: {
      chatDirectory: string;
      readLayers(): Promise<NativeLayer[]>;
      applyLive(edit: NativeEdit): Promise<boolean>;
    }): Promise<string>;
    presets?(cwd?: string): Promise<PresetInventory>;
    changePreset?(change: PresetChange, cwd?: string): Promise<string>;
    mcpConfig?(cwd: string, project?: string): Promise<McpInventory>;
    changeMcp?(change: McpChange, cwd: string, project?: string): Promise<McpChangeResult>;
    hooks?(cwd: string): Promise<HookInventory>;
    revealHook?(cwd: string, reveal: HookReveal): Promise<HookDisclosure>;
    changeHook?(cwd: string, change: HookChange): Promise<string>;
  };
  readRateLimits?(): Promise<RateLimitWindow[]>;
  includeReasoningInExport?(settings: SessionSettings): boolean;
  readonly conversationExport?: "markdown" | "text";
  recap?(source: PersistenceHandle, model: string | null, context: { lastTurnId: string; attribution: string }): Promise<{ summary: string; next?: string }>;
  sideQuestion?(source: PersistenceHandle, model: string | null, lastTurnId: string, question: string,
    context: { prompts: HistoryPrompt[]; mcpChoices: Record<string, boolean>; replyItemId?: string }): Promise<string>;
  createSession(config: SessionConfig): Promise<HarnessSession>;
  resumeSession(handle: PersistenceHandle, config: SessionConfig): Promise<HarnessSession>;
  /** Reading a dormant conversation must not take ownership of its thread. */
  readNativeGoal?(nativeId: string, cwd: string): Promise<SessionGoal | null | undefined>;
  readonly goalPolicy?: { readonly stageFirstPrompt?: boolean };
  homeMemory?(action: Exclude<MemoryAction, { kind: "setMode" }>): Promise<MemoryControls | null>;
  readonly nativeLocation?: {
    relocateTranscripts?(from: string, to: string, nativeIds: ReadonlySet<string>): Promise<void>;
    relocateFork?(from: string, to: string, nativeId: string): Promise<void>;
    /** Prepare the destination before Terret commits the association. Must be safe to retry. */
    locate?(handle: PersistenceHandle, cwd: string): Promise<void>;
    /** Confirm that abandoning a prepared destination cannot lose native history. */
    verify?(handle: PersistenceHandle, preparedCwd: string): Promise<boolean>;
    /** Discard the previous native location after the association is durable. */
    finish?(handle: PersistenceHandle, cwd: string): Promise<void>;
  };
  /** The native archive can be authoritative even before the first stored reply. */
  readonly archiveOwner?: "native";
  readonly history?: {
    /** Newest-first pages within each archive partition. Callers can stop early. */
    list?(query?: NativeSessionQuery): AsyncIterable<NativeSessionRef[]>;
    /** Null selects the browser's title and first-prompt fallback. */
    search?(query: string, includeArchived: boolean | "only"): Promise<string[] | null>;
    index?(signal: AbortSignal): Promise<NativeTranscriptIndex>;
    lookup?(nativeId: string, signal: AbortSignal, index?: NativeTranscriptIndex, cwd?: string): Promise<NativeSessionLookup>;
    /** On resume, existing items can identify live blocks that the native transcript numbers differently. */
    read?(ref: NativeHistoryRequest): Promise<NativeHistory>;
    /** Recover descendants of saved delegation rows without resuming their writer. */
    readChildren?(handle: PersistenceHandle, parents: readonly Item[], saved?: readonly ChildTranscript[]): Promise<ChildTranscript[]>;
    rename?(handle: PersistenceHandle, title: string): Promise<void>;
    archive?(handle: PersistenceHandle, archived: boolean): Promise<void>;
    /** Reject even a partial delete so the caller can keep its saved conversation. */
    delete?(handle: PersistenceHandle): Promise<void>;
  };
  /** Commands that open the harness's own interactive screens in a terminal. */
  resumeCommand?(nativeId: string, settings: SessionSettings, context: {
    chat: boolean; mcpChoices: Record<string, boolean>;
  }): { argv: string[]; differences: string[]; executable?: string };
  terminalLogin?(): { command: string[]; env: Record<string, string> } | undefined;
  readonly terminalCommands: HarnessInfo["terminalCommands"];
  readonly installInstructionsUrl?: string;
  readonly updates?: UpdateProvider;
  setup?(probe: HarnessProbe, tool: SetupTool): Promise<NonNullable<HarnessProbe["setup"]>> | NonNullable<HarnessProbe["setup"]>;
  readonly nativeSettings?: Readonly<Record<string, NativeSettingDescriptor>>;
  /** Drops cached config (models, skills, MCP) after it changed on disk. */
  invalidate?(cwd?: string): void;
  dispose(): Promise<void>;
}

/** The adapter can echo host-only metadata without changing the wire SessionEvent shape. */
export type HarnessEvent =
  | (Exclude<SessionEvent, { type: "rateLimits.updated" }> & { clientMessageId?: string; failedTurnId?: string; failure?: "exit" | "auth" })
  | { type: "rateLimits.updated"; windows: RateLimitWindow[]; reading?: LimitReading; preserveWindows?: true };

export type DispatchOptions = UserInputOptions & {
  /** Validate after any internal resume, then check cancellation synchronously before sending. */
  beforeDispatch?: () => Promise<() => void>;
};

export type SteerOptions = DispatchOptions & { expectedTurnId?: string };

/**
 * One live conversation. Emits normalized events; `events()` may be iterated by
 * exactly one consumer.
 */
export interface HarnessSession {
  readonly harness: HarnessId;
  /** A send to a disconnected session will launch a new process. */
  readonly needsRestart?: boolean;
  events(): AsyncIterable<HarnessEvent>;
  handle(): PersistenceHandle;
  settings(): SessionSettings;
  /** Current choices and negotiated availability, including nativeResume.
   * Publish a full catalog.updated event whenever they change. */
  catalog?(): Promise<HarnessCatalog>;
  /** Starts a turn, or throws BusyError so the host can keep the input queued.
   * A local ID can correlate solo events. Team delivery requires a native receipt. */
  send(input: UserInput, options?: DispatchOptions): Promise<{ turnId: string | null }>;
  /** Adds input to the running turn and returns its user item id when available. */
  readonly steerReceipts?: boolean;
  steer?(input: UserInput, options?: SteerOptions): Promise<string | void>;
  /** Notify on CLI acknowledgment before cleanup. Return queued survivors when reported, and reject if a required receipt is missing. */
  interrupt(byUser?: boolean, expectedTurnId?: string, onAcknowledged?: () => void): Promise<{ stillQueued: string[] } | void>;
  /** False when the originating turn ended and the host should queue a follow-up. */
  answerQuestion?(item: QuestionItem, answers: QuestionAnswers, input: UserInput, beforeDispatch?: () => void): Promise<boolean>;
  respond(requestId: string, response: RequestResponse): Promise<void | { followUp: UserInput }>;
  updateSettings(patch: SessionSettingsPatch): Promise<SessionSettings>;
  readWorkspace?(): Promise<EffectiveWorkspace>;
  readPermission?(): Promise<SessionSettings["permissionReport"]>;
  readSettingsLayers?(): Promise<NativeLayer[]>;
  retryGuardianDenial?(actionId: string, consume?: () => void): Promise<void>;
  refreshEffort?(): Promise<void>;
  reloadExtensions?(kind: "plugins" | "skills"): Promise<boolean>;
  readContextUsage?(): Promise<ContextReading>;
  reloadOutputStyles?(): Promise<SessionSettings>;
  applyNativeConfig?(edit: NativeEdit): Promise<boolean>;
  stopChild?(childId: string, stopId: string): Promise<void>;
  /** The host resumes the fork with the new session's configuration. */
  fork?(point?: ForkPoint, sourceItems?: Item[], childId?: string): Promise<ForkHandle>;
  /** Drops the given turn and everything after it from the conversation. */
  rewind?(turnId: string, prompts?: HistoryPrompt[], droppedTurns?: string[]): Promise<void>;
  rewindFiles?(turnId: string, dryRun?: boolean): Promise<NativeFileRewind>;
  suggestTitle?(turnId: string): Promise<string | undefined>;
  setSuggestedTitle?(title: string): Promise<void>;
  compact?(options?: DispatchOptions & { instructions?: string }): Promise<void>;
  review?(review: CodeReview, options?: DispatchOptions): Promise<{ turnId: string }>;
  refreshGoal?(): Promise<void>;
  readonly firstPromptGoal?: {
    /** Recover an interrupted first send from the native user-message echo. */
    findTurn(clientMessageId: string): Promise<string | undefined>;
    read(): Promise<{ objective: string; status: SessionGoal["status"]; tokenBudget?: number | null } | null>;
    write(patch: GoalPatch): Promise<{ objective: string; status: SessionGoal["status"]; tokenBudget?: number | null } | null>;
  };
  updateGoal?(patch: GoalPatch | null, options?: DispatchOptions): Promise<void>;
  nativeSchedules?(): import("@terret/protocol").NativeSchedule[];
  readonly tasks?: {
    list?(): import("@terret/protocol").NativeActiveWork[];
    output?(nativeId: string, actionId?: string): Promise<string>;
    stop?(nativeId: string, actionId?: string): Promise<void>;
  };
  memory?(action: MemoryAction): Promise<MemoryControls | null>;
  instructionHome?(): string | undefined;
  instructionSources?(): Promise<import("@terret/protocol").InstructionSource[] | undefined>;
  readonly configuration?: {
    hooks?(): Promise<HookInventory>;
    revealHook?(reveal: HookReveal): Promise<HookDisclosure>;
    changeHook?(change: HookChange): Promise<string>;
    mcpStatus?(): Promise<McpServer[]>;
    mcpDetails?(name: string): Promise<McpDetails>;
    mcpDefaults?(): Promise<ReadonlyMap<string, boolean> | undefined>;
    mcpReconnect?(name: string): Promise<void>;
  };
  close(reason?: "server-restart"): Promise<void>;
}

export type NativeFileRewind = FileRewindOutcome & { missingCheckpoint?: true };
