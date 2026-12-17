import { z } from "zod";
import { ProposeTeamParams, TeamSuggestionState } from "./team-suggestion.ts";
import { NativePermission, LaunchCatalog, PermissionReport, SessionLaunch } from "./workspace-permissions.ts";
import { PullRequestRepository, ReviewTargetType } from "./code-review.ts";
import { DocumentInput } from "./documents.ts";
import { SessionGoal } from "./goals.ts";
import { ElicitationContent } from "./elicitation.ts";
import { TurnUsage } from "./usage-history.ts";

/**
 * The normalized session model. Every harness adapter (Claude Code, Codex, ...)
 * translates its native protocol into these shapes, so the server and clients
 * never deal with harness-specific events.
 */

export const HarnessId = z.string().min(1);
export type HarnessId = z.infer<typeof HarnessId>;

// ── Modes ──────────────────────────────────────────────────────────────

export const PermissionMode = z.string().min(1);
export type PermissionMode = z.infer<typeof PermissionMode>;

export const TeamPermission = z.enum(["read-only", "ask", "auto-edit", "auto", "full-access"]);
export type TeamPermission = z.infer<typeof TeamPermission>;
export const defaultTeamPermission: TeamPermission = "ask";

export function toTeamPermission(mode: PermissionMode, mapping?: Readonly<Record<string, TeamPermission>>) {
  return mapping && Object.hasOwn(mapping, mode) ? mapping[mode] : TeamPermission.safeParse(mode).data;
}

export const WindowsSandboxReadiness = z.enum(["ready", "notConfigured", "updateRequired"]);
export type WindowsSandboxReadiness = z.infer<typeof WindowsSandboxReadiness>;
export function needsSandboxSetup(state: WindowsSandboxReadiness | undefined): state is "notConfigured" | "updateRequired" {
  return state === "notConfigured" || state === "updateRequired";
}

export const ModeOption = z.object({
  id: PermissionMode,
  label: z.string(),
  description: z.string(),
  /** Shown with a warning treatment (e.g. full access). */
  dangerous: z.boolean().default(false),
  preferred: z.literal(true).optional(),
  defaultUnavailable: z.literal(true).optional(),
  disabledReason: z.string().optional(),
  /** The harness-native setting this maps to, for tooltips. */
  native: z.string(),
});
export type ModeOption = z.infer<typeof ModeOption>;

export const EffortOption = z.object({ id: z.string(), label: z.string(), description: z.string().optional() });
export type EffortOption = z.infer<typeof EffortOption>;

export function defaultEffortLabel(id: string) {
  return id === "xhigh" ? "Extra high" : id.charAt(0).toUpperCase() + id.slice(1);
}

export const InheritedEffort = z.object({
  value: z.string().nullable(),
  source: z.enum(["model", "user", "project", "managed", "launch", "environment", "thread"]).optional(),
});
export type InheritedEffort = z.infer<typeof InheritedEffort>;

export const EffortInfo = z.object({
  environmentLocked: z.literal(true).optional(),
  override: z.string().nullable(),
  effective: z.string().nullable(),
  inherited: InheritedEffort.optional(),
  recommended: z.string().optional(),
});
export type EffortInfo = z.infer<typeof EffortInfo>;

export const DraftEffort = z.object({
  validated: z.boolean(),
  modelUnavailable: z.literal(true).optional(),
  effortInfo: EffortInfo.optional(),
  creditGated: z.literal(true).optional(),
  modelError: z.string().optional(),
});
export type DraftEffort = z.infer<typeof DraftEffort>;

export const ServiceTiers = z.array(z.object({ id: z.string(), standard: z.boolean().optional(), name: z.string(), description: z.string() }));
export const ReasoningSummaryLevel = z.enum(["auto", "concise", "detailed", "none"]).nullable();

export const ModelOption = z.object({
  older: z.boolean().optional(),
  provider: z.string().optional(),
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  isDefault: z.boolean().default(false),
  efforts: z.array(EffortOption).default([]),
  defaultEffort: z.string().nullable().default(null),
  effortInfo: EffortInfo.optional(),
  creditGated: z.literal(true).optional(),
  resolvedModel: z.string().optional(),
  eligibleModes: z.array(PermissionMode).optional(),
  supportsFastMode: z.boolean().optional(),
  serviceTiers: ServiceTiers.optional(),
  defaultServiceTier: z.string().nullable().optional(),
  configuredServiceTier: z.string().nullable().optional(),
});
export type ModelOption = z.infer<typeof ModelOption>;

export function isModeEligibleForModel(modeId: PermissionMode, model?: Pick<ModelOption, "eligibleModes">,
  catalog?: { models: readonly Pick<ModelOption, "eligibleModes">[] }): boolean {
  if (model) return !model.eligibleModes || model.eligibleModes.includes(modeId);
  return !catalog?.models.some(candidate => candidate.eligibleModes && !candidate.eligibleModes.includes(modeId));
}

export const CommandOption = z.object({
  name: z.string(),
  description: z.string().default(""),
  /** "command": built into the harness; "skill" / "prompt": user or project defined. */
  kind: z.enum(["command", "skill", "prompt"]),
  argumentHint: z.string().optional(),
  /** The catalog path of a skill, for CLIs that identify a selected skill by it. */
  path: z.string().optional(),
  /** A saved prompt's body, without the menu metadata, for CLIs that leave expansion to the client. */
  prompt: z.string().optional(),
});
export type CommandOption = z.infer<typeof CommandOption>;

/** Values live in SessionSettings.adapterOptions under the descriptor ID. */
const optionFields = { id: z.string().min(1), label: z.string().min(1), description: z.string().optional() };
export const SessionOptionDescriptor = z.discriminatedUnion("control", [
  z.object({ ...optionFields, control: z.literal("boolean") }),
  z.object({ ...optionFields, control: z.literal("select"),
    choices: z.array(z.object({ id: z.string().min(1), label: z.string().min(1) })).min(1) }),
]);
export type SessionOptionDescriptor = z.infer<typeof SessionOptionDescriptor>;

/** Negotiated fields override the corresponding static capabilities when present. */
export const SessionAvailability = z.object({
  fork: z.boolean(),
  nativeImport: z.boolean(),
  nativeResume: z.boolean(),
  attachmentTypes: z.array(z.enum(["image", "application/pdf", "text/plain", "file"])),
}).partial();
export type SessionAvailability = z.infer<typeof SessionAvailability>;

export const HarnessCatalog = z.object({
  sessionOptions: z.array(SessionOptionDescriptor).optional(),
  availability: SessionAvailability.optional(),
  launch: LaunchCatalog.optional(),
  models: z.array(ModelOption),
  configuredModel: z.string().optional(),
  configuredServiceTier: z.string().nullable().optional(),
  configuredModelEfforts: z.record(z.string(), z.string()).optional(),
  outputStyles: z.array(z.string()).optional(),
  modes: z.array(ModeOption),
  defaultMode: PermissionMode.optional(),
  nativeReview: z.boolean().optional(),
  reviewTargets: z.array(ReviewTargetType).optional(),
  reviewEffort: z.boolean().optional(),
  prReview: z.object({ repository: PullRequestRepository, fix: z.boolean(), comment: z.boolean() }).optional(),
  commands: z.array(CommandOption),
  windowsSandbox: WindowsSandboxReadiness.optional(),
});
export type HarnessCatalog = z.infer<typeof HarnessCatalog>;

export const ReleaseCheck = z.discriminatedUnion("status", [
  z.object({ status: z.literal("unknown") }),
  z.object({ status: z.literal("current") }),
  z.object({ status: z.literal("available"), version: z.string().regex(/^\d+\.\d+\.\d+$/) }),
]);
export type ReleaseCheck = z.infer<typeof ReleaseCheck>;

export const HarnessProbe = z.object({
  terminalLogin: z.boolean().optional(),
  /** A usable CLI can have no account to report. Explicit sign-out still blocks use. */
  ready: z.boolean().optional(),
  testedVersions: z.object({ minimum: z.string(), latest: z.string() }).optional(),
  versionStatus: z.enum(["below-minimum", "tested", "newer-than-tested"]).optional(),
  setup: z.object({
    updateChannel: z.string().optional(),
    updateUrl: z.url({ protocol: /^https$/ }).optional(),
    restartNote: z.string().optional(),
    updateResult: z.enum(["failed", "unchanged", "unconfirmed", "updated"]).optional(),
    gitAvailable: z.boolean().optional(),
    command: z.array(z.string()).min(1).optional(),
    executablePolicy: z.literal("configured-cli").optional(),
    hint: z.string().optional(),
    prerequisite: z.object({ required: z.boolean(), message: z.string(), label: z.string(), url: z.url({ protocol: /^https$/ }) }).optional(),
  }).optional(),
  installed: z.boolean(),
  version: z.string().nullable(),
  team: z.object({ capable: z.boolean(), reason: z.string().optional() }),
  path: z.string().nullable(),
  auth: z.object({
    state: z.enum(["signed-in", "signed-out", "unknown"]),
    account: z.string().nullable().default(null),
    detail: z.string().nullable().default(null),
  }),
  error: z.string().nullable().default(null),
});
export type HarnessProbe = z.infer<typeof HarnessProbe>;

export function isHarnessReady(probe: HarnessProbe): boolean {
  return probe.installed && !probe.setup?.prerequisite?.required && probe.auth.state !== "signed-out" &&
    (probe.ready ?? probe.auth.state === "signed-in");
}

/** A conversation the CLI itself knows about (from its own history), importable into Terret. */
export const NativeSessionRef = z.object({
  nativeId: z.string(),
  title: z.string(),
  /** Kept separately from the display title so only a name chosen by the user is mirrored. */
  customTitle: z.string().nullable().default(null),
  summary: z.string().nullable().default(null),
  firstPrompt: z.string().nullable().default(null),
  cwd: z.string().nullable(),
  createdAt: z.number().nullable(),
  updatedAt: z.number(),
  branch: z.string().nullable().default(null),
  archived: z.boolean().default(false),
  /** Started by Terret itself (it is probably already in the sidebar). */
  createdByTerret: z.boolean().default(false),
});
export type NativeSessionRef = z.infer<typeof NativeSessionRef>;

/** One MCP server as the session sees it. */
export const McpServer = z.object({
  name: z.string(),
  scope: z.string().optional(),
  status: z.enum(["connected", "pending", "needs-auth", "failed", "disabled", "unknown"]),
  detail: z.string().nullable().default(null),
  tools: z.number().nullable().default(null),
  /** The adapter can open this server's native sign-in flow. */
  canSignIn: z.boolean().default(false),
  /** Requested state for this session, when the server can be toggled. */
  enabled: z.boolean().optional(),
  pendingRestart: z.boolean().optional(),
  restartQueued: z.boolean().optional(),
  reconnect: z.enum(["server", "all"]).optional(),
});
export type McpServer = z.infer<typeof McpServer>;

export const AdapterOptions = z.record(z.string().min(1), z.unknown());
export type AdapterOptions = z.infer<typeof AdapterOptions>;

export function mergeAdapterOptions(base?: AdapterOptions, patch?: AdapterOptions): AdapterOptions | undefined {
  if (!base && !patch) return undefined;
  const merged: AdapterOptions = { ...base };
  if (patch) {
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete merged[key];
      else merged[key] = value;
    }
  }
  return Object.keys(merged).length ? merged : undefined;
}

export const SessionChoiceFields = z.object({
  model: z.string().nullable(),
  effort: z.string().nullable(),
  mode: PermissionMode,
  planMode: z.boolean(),
  nativePermission: NativePermission,
  adapterOptions: AdapterOptions,
  /** Pins parked while the selected model cannot use them. */
  suspendedControls: z.object({ effort: z.string().optional(), adapterOptions: AdapterOptions.optional() }),
});

/** User choices accepted by the session settings API. */
export const SessionSettingsPatch = SessionChoiceFields.partial().strict();
export type SessionSettingsPatch = z.infer<typeof SessionSettingsPatch>;

/** Session choices and settings reported by the CLI. */
export const SessionSettings = z.object({
  ...SessionSettingsPatch.shape,
  launch: SessionLaunch.optional(),
  extraRoots: z.array(z.string()).optional(),
  transcriptCwd: z.string().optional(),
  permissionReport: PermissionReport.optional(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  /** The CLI's concrete model, separate from the user's choice to inherit or pin it. */
  appliedModel: z.string().optional(),
  /** The adapter resolves this for the next turn. */
  effortInfo: EffortInfo.optional(),
  mode: PermissionMode,
  planMode: z.boolean(),
  fastModeState: z.enum(["off", "on", "cooldown"]).optional(),
  fastModeDisabledReason: z.string().optional(),
  inheritPermissionMode: z.literal(true).optional(),
  /** Ordered launch choices, used until the running CLI reports its available styles. */
  launchOutputStyles: z.array(z.string()).optional(),
  availableOutputStyles: z.array(z.string().min(1)).optional(),
  appliedServiceTier: z.string().nullable().optional(),
});
export type SessionSettings = z.infer<typeof SessionSettings>;

// ── User input ─────────────────────────────────────────────────────────

export const InputPart = z.discriminatedUnion("type", [
  // Keep the requested collaboration mode with the Markdown, including while queued.
  z.object({ type: z.literal("text"), text: z.string(), planAction: z.enum(["implement", "revise"]).optional(),
    mentions: z.record(z.string(), z.string()).optional(),
    review: z.object({ id: z.string(), paths: z.array(z.string()) }).optional(),
    savedPrompt: z.object({ name: z.string(), arguments: z.string() }).optional(),
    literalSlash: z.literal(true).optional() }),
  z.object({ type: z.literal("image"), path: z.string(), name: z.string().optional(), size: z.number().int().nonnegative().optional() }),
  DocumentInput,
  /** A file the user @-mentioned; harnesses that support mentions get it natively. */
  z.object({ type: z.literal("file"), path: z.string(), name: z.string().optional() }),
  z.object({ type: z.literal("skill"), name: z.string(), path: z.string().optional() }),
]);
export type InputPart = z.infer<typeof InputPart>;
export const UserInput = z.array(InputPart).min(1);
export type UserInput = z.infer<typeof UserInput>;

export const InputOrigin = z.enum(["fabric", "private", "other"]);
export type InputOrigin = z.infer<typeof InputOrigin>;

/** How the host delivers this input. Transcript items keep the original parts. */
export const UserInputOptions = z.object({
  origin: InputOrigin.optional(),
  /** Preassigned by the host so even events preceding the send receipt can be attributed. */
  clientMessageId: z.string().optional(),
  /** A setup receipt for a lost empty thread cannot authorize a prompt on its replacement. */
  expectedNativeId: z.string().optional(),
});
export type UserInputOptions = z.infer<typeof UserInputOptions>;

// ── Timeline items ─────────────────────────────────────────────────────

export const ItemStatus = z.enum(["in_progress", "completed", "failed", "declined", "interrupted"]);
export type ItemStatus = z.infer<typeof ItemStatus>;

export const FileChange = z.object({
  path: z.string(),
  kind: z.enum(["add", "delete", "update"]),
  movePath: z.string().nullable().default(null),
  /** Unified diff (may be empty while the change is still being produced). */
  diff: z.string(),
});
export type FileChange = z.infer<typeof FileChange>;

/** Line counts for one changed file (from git checkpoints). */
export const FileStat = z.object({
  path: z.string(),
  kind: z.enum(["add", "delete", "update"]),
  movePath: z.string().nullable(),
  added: z.number(),
  removed: z.number(),
});
export type FileStat = z.infer<typeof FileStat>;

export const ToolKind = z.enum(["shell", "edit", "read", "search", "list", "fetch", "web_search", "mcp", "subagent", "image", "other"]);
export type ToolKind = z.infer<typeof ToolKind>;

export const TodoEntry = z.object({
  text: z.string(),
  status: z.enum(["pending", "in_progress", "completed"]),
  /** How the CLI says the task while it runs (Claude Code's activeForm, "Running the tests"). */
  active: z.string().optional(),
});
export type TodoEntry = z.infer<typeof TodoEntry>;

export const QuestionSpec = z.object({
  id: z.string(),
  header: z.string(),
  question: z.string(),
  options: z.array(z.object({ label: z.string(), description: z.string().default("") })),
  allowOther: z.boolean(),
  multiSelect: z.boolean().default(false),
  secret: z.boolean().default(false),
});
export type QuestionSpec = z.infer<typeof QuestionSpec>;

export function hasSecretQuestion(questions: readonly QuestionSpec[]): boolean {
  return questions.some(question => question.secret);
}

export const QuestionAnswers = z.record(z.string(), z.array(z.string()));
export type QuestionAnswers = z.infer<typeof QuestionAnswers>;

export function withoutSecretAnswers<T>(item: T): T {
  if (item && typeof item === "object" && "kind" in item && item.kind === "question" &&
      "questions" in item && Array.isArray(item.questions) && hasSecretQuestion(item.questions)) {
    const safe = { ...item } as T & { answers?: unknown; queueId?: unknown };
    delete safe.answers;
    delete safe.queueId;
    return safe;
  }
  return item;
}

const itemBase = {
  id: z.string(),
  turnId: z.string().nullable(),
  status: ItemStatus,
  startedAt: z.number().nullable().default(null),
  completedAt: z.number().nullable().default(null),
};

const tokenCount = z.number().int().nonnegative().optional();

export const Item = z.discriminatedUnion("kind", [
  z.object({
    ...itemBase, kind: z.literal("question"), turnId: z.string(), questions: z.array(QuestionSpec),
    requestId: z.string().optional(), delivery: z.enum(["open", "sending", "queued", "answered", "closed"]),
    answers: QuestionAnswers.optional(), queueId: z.string().optional(), detail: z.string().optional(),
  }),
  z.object({
    ...itemBase, kind: z.literal("user_message"), input: UserInput, dispatchId: z.string().optional(),
    // Native history can contain inline documents without a local attachment path.
    documentUsage: z.object({ bytes: z.number().int().nonnegative(), pages: z.number().int().nonnegative().nullable() }).optional(),
    origin: z.enum(["you", "agent", "fabric"]).optional(),
    sender: z.string().optional(),
    // The wake that hands a delegated child's result to its parent agent. Its notice shows the result instead.
    delegationResult: z.literal(true).optional(),
  }),
  z.object({ ...itemBase, kind: z.literal("assistant_message"), text: z.string(), messageId: z.string().optional(),
    draft: z.literal(true).optional(), finalAnswer: z.boolean().optional(), teamReply: z.literal(true).optional() }),
  ProposeTeamParams.extend({
    ...itemBase, kind: z.literal("team_suggestion"), agent: z.string(), state: TeamSuggestionState,
  }),
  z.object({ ...itemBase, kind: z.literal("reasoning"), text: z.string(), rawContent: z.array(z.string()).optional() }),
  z.object({
    ...itemBase,
    kind: z.literal("tool"), origin: z.literal("composer-shell").optional(),
    tool: ToolKind,
    /** Native tool name, e.g. "Bash", "commandExecution", "github.search". */
    name: z.string(),
    /** One-line summary for the collapsed row: a command, a path, a query. */
    title: z.string(),
    summary: z.string().optional(),
    input: z.unknown().optional(),
    displayParameters: z.record(z.string(), z.unknown()).optional(),
    /** Unfinished JSON is for display only. The tool-use message supplies the actual input. */
    partialInput: z.string().optional(),
    backgrounded: z.literal(true).optional(),
    displayPaths: z.array(z.string()).optional(),
    command: z.object({ text: z.string(), language: z.string() }).optional(),
    output: z.string().nullable().default(null),
    exitCode: z.number().nullable().default(null),
    durationMs: z.number().nullable().default(null),
    changes: z.array(FileChange).default([]),
  }),
  z.object({ ...itemBase, kind: z.literal("plan"), text: z.string() }),
  z.object({ ...itemBase, kind: z.literal("todo"), explanation: z.string().nullable(), entries: z.array(TodoEntry) }),
  z.object({ ...itemBase, kind: z.literal("notice"), level: z.enum(["info", "warning"]), text: z.string(),
    delegatedSessionId: z.string().optional(),
    delegationOutcome: z.enum(["started", "finished", "failed", "stopped", "needs-input"]).optional(),
    reviewFindings: z.literal(true).optional(),
    guardianRetry: z.object({
      actionId: z.string().min(1),
      state: z.enum(["available", "used"]),
      cwd: z.string(),
      command: z.string().optional(),
      files: z.array(z.string()).optional(),
    }).optional(),
    turnDetail: z.literal(true).optional() }),
  z.object({ ...itemBase, kind: z.literal("error"), message: z.string() }),
  z.object({
    ...itemBase, kind: z.literal("compaction"),
    tokensBefore: tokenCount, tokensAfter: tokenCount, contextWindow: tokenCount,
    trigger: z.enum(["manual", "auto"]).optional(),
    error: z.string().optional(),
  }),
]);
export type Item = z.infer<typeof Item>;
export type TeamSuggestionItem = Extract<Item, { kind: "team_suggestion" }>;
export type QuestionItem = Extract<Item, { kind: "question" }>;
export type CompactionItem = Extract<Item, { kind: "compaction" }>;

// ── Requests (approvals, questions) ────────────────────────────────────

export const Decision = z.enum(["allow", "allow_session", "deny", "cancel"]);
export type Decision = z.infer<typeof Decision>;

export const ApprovalChoice = z.object({ id: z.string(), label: z.string() });
export type ApprovalChoice = z.infer<typeof ApprovalChoice>;

const approval = {
  /** The complete menu in provider order. Other ids refer only to this request. */
  choices: z.array(ApprovalChoice),
  rememberedRule: z.string().optional(),
  denialFeedback: z.boolean().optional(),
};

const requestBase = {
  id: z.string(),
  turnId: z.string().nullable(),
  itemId: z.string().nullable(),
  reason: z.string().nullable().default(null),
  /**
   * The harness asks that this not be approvable by a stray keystroke:
   * focus the decline option and offer no one-key approve shortcut.
   */
  defaultToNo: z.boolean().default(false),
};

export const PendingRequest = z.discriminatedUnion("kind", [
  z.object({
    ...requestBase,
    kind: z.literal("command"),
    command: z.string(),
    /** False when the harness sent no command and `command` is a description, never to be approved as code. */
    commandKnown: z.boolean().optional(),
    /** Approving also grants extra sandbox or network access. */
    grantsAccess: z.boolean().optional(),
    cwd: z.string().nullable(),
    ...approval,
  }),
  z.object({
    ...requestBase,
    kind: z.literal("file_change"),
    changes: z.array(FileChange),
    /** Approving also allows writes under this folder for the rest of the session. */
    grantRoot: z.string().nullable().optional(),
    ...approval,
  }),
  z.object({
    ...requestBase,
    kind: z.literal("permissions"),
    /** Harness-specific description of what is being asked for. */
    permissions: z.unknown(),
    ...approval,
  }),
  z.object({ ...requestBase, kind: z.literal("tool"), name: z.string(), title: z.string(), input: z.unknown(), ...approval }),
  z.object({ ...requestBase, kind: z.literal("question"), questions: z.array(QuestionSpec) }),
  z.object({
    ...requestBase,
    kind: z.literal("mcp_elicitation"),
    server: z.string(),
    message: z.string(),
    mode: z.enum(["form", "url"]),
    schema: z.unknown().optional(),
    url: z.string().optional(),
  }),
  /** The CLI's own request to leave planning and implement the plan. */
  z.object({ ...requestBase, kind: z.literal("plan_approval"), plan: z.string() }),
]);
export type PendingRequest = z.infer<typeof PendingRequest>;

export const RequestResponse = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("approval_choice"), id: z.string() }),
  z.object({ kind: z.literal("decision"), decision: Decision, message: z.string().optional() }),
  z.object({ kind: z.literal("answers"), answers: QuestionAnswers }),
  z.object({
    kind: z.literal("elicitation"),
    action: z.enum(["accept", "decline", "cancel"]),
    content: ElicitationContent.optional(),
  }),
]);
export type RequestResponse = z.infer<typeof RequestResponse>;

// ── Usage ──────────────────────────────────────────────────────────────

export const Usage = z.object({
  inputTokens: z.number(),
  cachedInputTokens: z.number(),
  outputTokens: z.number(),
  reasoningTokens: z.number(),
  totalTokens: z.number(),
  cost: z.object({ amount: z.number(), currency: z.string() }).optional(),
  /** A running cost the CLI carries through a native resume. */
  costBaseline: z.object({ turnId: z.string(), totalUsd: z.number() }).optional(),
  /** Tokens currently occupying the context window (last request), when known. */
  contextTokens: z.number().nullable(),
  contextWindow: z.number().nullable(),
  contextReadAt: z.number().optional(),
});
export type Usage = z.infer<typeof Usage>;

export const RateLimitWindow = z.object({
  label: z.string(),
  reportedAt: z.number().optional(),
  usedPercent: z.number(),
  resetsAt: z.number().nullable(),
});
export type RateLimitWindow = z.infer<typeof RateLimitWindow>;

export const LimitReading = z.object({
  readAt: z.number(), windows: z.array(RateLimitWindow),
  status: z.string().optional(), resetsAt: z.number().optional(), label: z.string().optional(),
});
export type LimitReading = z.infer<typeof LimitReading>;

// ── Events ─────────────────────────────────────────────────────────────

export const SessionStatus = z.enum(["starting", "idle", "working", "awaiting-input", "error", "closed"]);
export type SessionStatus = z.infer<typeof SessionStatus>;

export const TurnOutcome = z.enum(["completed", "interrupted", "failed"]);
export type TurnOutcome = z.infer<typeof TurnOutcome>;

export const TurnKind = z.enum(["fabric", "private", "mixed", "other"]);
export type TurnKind = z.infer<typeof TurnKind>;

/** Adapters explicitly distinguish an outstanding dispatch from a confirmed receipt. */
const turnBinding = {
  dispatchPending: z.literal(true).optional(),
  dispatchId: z.string().optional(),
  kind: TurnKind.optional(),
  /** User uuids in the order first echoed, including steers. */
  echoed: z.array(z.string()).optional(),
  /** Dispatches consumed by this turn without starting it. */
  folded: z.array(z.string()).optional(),
};

/** Native child identity is scoped to its session. The parent tool and turn can themselves belong to a child. */
export const ChildWork = z.object({
  id: z.string(), kind: z.enum(["task", "thread", "terminal"]), title: z.string(),
  parentId: z.string(), parentItemId: z.string().optional(), parentTurnId: z.string().nullable(),
  rootTurnId: z.string().nullable(), status: ItemStatus, progress: z.string().optional(), backgrounded: z.boolean().optional(),
  agentRole: z.string().optional(), agentNickname: z.string().optional(), taskId: z.string().optional(), processId: z.string().optional(),
  subagent: z.object({ harness: HarnessId, model: z.string().optional() }).optional(),
  ownerNativeId: z.string().optional(), forkId: z.string().optional(), cwd: z.string().optional(),
  runId: z.string().optional(), lastReportedAt: z.number().optional(),
  detached: z.literal(true).optional(),
  startedAt: z.number().optional(), completedAt: z.number().optional(),
  /** The native task, turn or process addressed by this particular Stop. */
  stopId: z.string().optional(),
});
export type ChildWork = z.infer<typeof ChildWork>;

/** Preserve receipt times across progress updates when the provider omits its clock. */
export function timeChildWork(child: ChildWork, previous?: ChildWork): ChildWork {
  const resumed = child.status === "in_progress" && previous && previous.status !== "in_progress";
  return { ...child, startedAt: child.startedAt ?? (resumed ? undefined : previous?.startedAt) ?? Date.now(),
    completedAt: child.status === "in_progress" ? undefined : child.completedAt ?? previous?.completedAt ?? Date.now() };
}

const itemChanges = [
  z.object({ type: z.literal("item.started"), item: Item }),
  z.object({ type: z.literal("item.updated"), item: Item }),
  z.object({ type: z.literal("item.completed"), item: Item }),
  z.object({ type: z.literal("item.delta"), itemId: z.string(), field: z.enum(["text", "output", "rawContent", "partialInput"]),
    delta: z.string(), contentIndex: z.number().int().nonnegative().optional() }),
] as const;
const ItemEvent = z.discriminatedUnion("type", itemChanges);
export type ItemEvent = z.infer<typeof ItemEvent>;

export const SessionEvent = z.discriminatedUnion("type", [
  /** Full replacement, including empty command and option lists. */
  z.object({ type: z.literal("catalog.updated"), catalog: HarnessCatalog }),
  z.object({ type: z.literal("session.teamUnavailable"), reason: z.string() }),
  z.object({ type: z.literal("session.ready"), nativeId: z.string(), settings: SessionSettings, cwd: z.string() }),
  z.object({ type: z.literal("session.status"), status: SessionStatus, message: z.string().optional() }),
  z.object({ type: z.literal("settings.updated"), settings: SessionSettings }),
  z.object({ type: z.literal("goal.updated"), goal: SessionGoal.nullable().optional() }),
  /** The CLI named the conversation itself (Claude Code's generated title, Codex's thread name). */
  z.object({ type: z.literal("title.updated"), title: z.string() }),
  z.object({ type: z.literal("turn.started"), turnId: z.string(), nativeFollowUp: z.literal(true).optional(), ...turnBinding }),
  /** An input echo can establish the kind after the native start notification. */
  z.object({ type: z.literal("turn.kind"), turnId: z.string(), kind: TurnKind, dispatchId: z.string().optional() }),
  z.object({
    type: z.literal("turn.completed"),
    turnId: z.string(),
    ...turnBinding,
    outcome: TurnOutcome,
    /** The host confirms these assistant items belong to a team delivery. */
    teamReplyIds: z.array(z.string()).optional(),
    /** Some final snapshots put already displayed items in their native order. */
    itemOrder: z.array(z.string()).optional(),
    /** The start receipt confirmed the active root before a start event arrived. */
    activeRoot: z.boolean().optional(),
    stoppedByUser: z.boolean().optional(),
    error: z.string().nullable().default(null),
    /** Structured quota failure. Null means the harness did not supply a reset time. */
    rateLimitResetAt: z.number().nullable().optional(),
    durationMs: z.number().nullable().default(null),
  }),
  ...itemChanges,
  z.object({ type: z.literal("child.updated"), child: ChildWork, snapshot: z.literal(true).optional() }),
  z.object({ type: z.literal("child.item"), childId: z.string(), event: ItemEvent }),
  z.object({ type: z.literal("request.opened"), request: PendingRequest }),
  z.object({ type: z.literal("request.resolved"), requestId: z.string() }),
  z.object({ type: z.literal("usage.updated"), usage: Usage, turn: TurnUsage.optional() }),
  z.object({ type: z.literal("rateLimits.updated"), windows: z.array(RateLimitWindow) }),
  /** Files the turn changed, from git checkpoints taken around it (server-generated). */
  z.object({ type: z.literal("turn.changes"), turnId: z.string(), files: z.array(FileStat) }),
  /** Conversation history was rewritten (rewind/rollback); clients should refetch. */
  z.object({ type: z.literal("history.reset"), reason: z.string() }),
]);
export type SessionEvent = z.infer<typeof SessionEvent>;
