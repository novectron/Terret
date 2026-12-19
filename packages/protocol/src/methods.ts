import { BrowserEvents, BrowserMethods } from "./browser.ts";
import { ReviewMethods } from "./reviews.ts";
import { z } from "zod";
import { EffectiveWorkspace, SessionFolders } from "./workspace-permissions.ts";
import { Continuation, EditorEdit, RecalledPrompt, DraftChange, DraftContent, DraftSave, DraftLaunch, DraftWorktree, SavedDraft } from "./composer-drafts.ts";
import { NativeSettingsMethods } from "./native-settings.ts";
import { DeliveryMethods, RewindFileSource } from "./delivery.ts";
import { ExtensionMethods } from "./extensions.ts";
import { ConfigurationMethods } from "./configuration.ts";
import { GoalPatch } from "./goals.ts";
import { ProjectMemoryMethods } from "./project-memory.ts";
import { MemoryMethods } from "./memory.ts";
import { ContextReading, RecordedTurn, UsageHistory } from "./usage-history.ts";
import { LimitReading } from "./harness.ts";
import { CodeReview } from "./code-review.ts";
import { DraftEffort, HarnessCatalog, HarnessId, HarnessProbe, InputPart, McpServer, QuestionAnswers, RequestResponse, SessionSettings, SessionSettingsPatch, UserInput } from "./harness.ts";
import { BrowserConversation, CommitBase, DiffResult, ForkPoint, HarnessInfo, HistoryUpdate, Project, ProjectGit, RewindChoices, RewindResult, SessionDraft, SessionEventEnvelope, SessionSnapshot, SessionSummary, SessionView, SyncedConversation, TurnCompletion, WorkingDiffTarget } from "./sessions.ts";
import { DefaultsEdit, Workspace } from "./session-defaults.ts";
import { AcpAgent, Settings, SettingsPatch } from "./settings.ts";
import { NeedsYouItem, TeamMethods } from "./teams.ts";
import { ScheduleMethods } from "./schedules.ts";
import { ActiveWorkMethods } from "./active-work.ts";
import { UpdateMethods, UpdateSnapshot } from "./updates.ts";
import { FileLocation, ProjectToolMethods, ScriptName } from "./project-tools.ts";

const OK = z.object({ ok: z.literal(true) });
const CliOwner = z.object({ harness: z.string(), sessionId: z.string().optional() });

const TerminalInfo = z.object({
  script: z.object({ key: z.string(), cwd: z.string() }).optional(),
  terminalId: z.string(),
  /** Recent output, so a reattaching client can repaint. */
  buffer: z.string(),
  exitCode: z.number().nullable(),
  title: z.string(),
});
const SessionRef = z.object({ sessionId: z.string() });
export const TerminalLaunch = z.discriminatedUnion("purpose", [
  z.object({ purpose: z.literal("script"), projectId: z.string(), sessionId: z.string().optional(), name: ScriptName }),
  z.object({ purpose: z.literal("update"), owner: CliOwner, path: z.string().min(1), version: z.string().nullable(),
    selection: z.string().min(1), confirmed: z.array(z.object({ sessionId: z.string(), teamId: z.string().optional() })) }),
  z.object({ purpose: z.enum(["maintenance", "configuration", "interactive", "login"]), owner: CliOwner }),
  z.object({ purpose: z.literal("conversation"), owner: SessionRef, nativeId: z.string(), policyVersion: z.string().min(1) }),
]);
export type TerminalLaunch = z.infer<typeof TerminalLaunch>;
export const TerminalOpenParams = z.object({
  key: z.string().min(1).max(200),
  cwd: z.string(),
  command: z.array(z.string()).optional(),
  attachOnly: z.boolean().optional(),
  launch: TerminalLaunch.optional(),
  /** Reattaching the same launch replays its final screen, even after exit. */
  launchId: z.string().optional(),
  /** A restored tab must never run its command again if its process was lost. */
  attachId: z.string().optional(),
  cols: z.number().int().min(2).max(1000),
  rows: z.number().int().min(2).max(500),
});
export type TerminalOpenParams = z.infer<typeof TerminalOpenParams>;
const HistoryRef = SessionRef.extend({ snapshotSeq: z.number().int().nonnegative() });
const PageTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("older"), before: z.number().int().positive() }),
  z.object({ kind: z.literal("child"), childId: z.string() }),
]);
const WorktreeChanges = z.object({ count: z.number().int().nonnegative(), ignored: z.array(z.string()), fingerprint: z.string() });
const WorktreeRemoval = SessionRef.extend({
  confirmedSubagents: z.number().int().nonnegative().optional(),
  confirmedWorktreeUsers: z.number().int().nonnegative().optional(),
  confirmedChanges: z.string().optional(),
});
const WorktreeResult = OK.extend({ keptFolder: z.string().nullable() });
/** Only the output chips present when the composer submitted this message travel with it. */
const ComposerMessage = SessionRef.extend({ dispatchId: z.uuid().optional(), input: z.array(InputPart), commandOutputIds: z.array(z.string()).optional() })
  .refine(p => p.input.length > 0 || !!p.commandOutputIds?.length, "A message needs input or command output");
const QueueRef = SessionRef.extend({ id: z.string() });
const QueueMiss = z.enum(["alreadySent", "notQueued"]);
const QueueContent = z.object({ input: z.array(InputPart), compact: z.object({ instructions: z.string().nullable() }).optional() });
export const QueuedMessage = QueueContent.extend({ id: z.string(), held: z.boolean().default(false) });
export type QueuedMessage = z.infer<typeof QueuedMessage>;

/** Bumped on any breaking change to methods or notifications. */
export const PROTOCOL_VERSION = 14;

export const ClientKind = z.enum(["desktop", "tray", "cli", "test", "remote"]);
export type ClientKind = z.infer<typeof ClientKind>;

export const ServerInfo = z.object({
  version: z.string(),
  protocolVersion: z.number(),
  pid: z.number(),
  startedAt: z.string(),
  dataDir: z.string(),
  restoreGeneration: z.string().optional(),
});
export type ServerInfo = z.infer<typeof ServerInfo>;

/** Parameter and result schemas for client requests. */
export const Methods = {
  ...BrowserMethods,
  ...ReviewMethods,
  ...ProjectToolMethods,
  ...ScheduleMethods,
  ...ActiveWorkMethods,
  ...UpdateMethods,
  ...NativeSettingsMethods,
  ...ExtensionMethods,
  ...ConfigurationMethods,
  ...TeamMethods,
  ...MemoryMethods,
  ...ProjectMemoryMethods,
  ...DeliveryMethods,
  hello: {
    params: z.object({
      protocolVersion: z.number(),
      token: z.string(),
      client: z.object({ kind: ClientKind, name: z.string(), terretPid: z.number().int().positive().optional() }),
    }),
    result: z.object({ server: ServerInfo, settings: Settings }),
  },
  "desktop.windowClosed": { params: z.object({}).optional(), result: z.object({ ok: z.literal(true) }) },
  "server.shutdown": { params: z.object({}).optional(), result: z.object({ ok: z.literal(true) }) },
  /** Check under the shutdown lock. Only explicit confirmation may interrupt work.
   * After acceptance the desktop must still wait for verified server exit. */
  "server.prepareUpdate": {
    params: z.strictObject({ stopWork: z.boolean() }),
    result: z.discriminatedUnion("accepted", [
      z.object({ accepted: z.literal(true) }),
      z.object({ accepted: z.literal(false), turns: z.int().nonnegative(), teams: z.int().nonnegative(),
        terminals: z.int().nonnegative() }),
    ]),
  },
  "settings.set": { params: SettingsPatch, result: Settings },

  // Harnesses
  "harness.list": { params: z.object({}).optional(), result: z.array(HarnessInfo) },
  /** Probe an unsaved definition without registering or persisting it. */
  "harness.testAcp": { params: z.object({ agent: AcpAgent }), result: HarnessProbe },
  "harness.probe": { params: z.object({ harness: HarnessId, refresh: z.boolean().optional() }), result: HarnessProbe },
  "harness.defaultMode": { params: z.object({ harness: HarnessId, cwd: z.string().optional() }), result: z.object({ mode: SessionSettings.shape.mode.optional() }) },
  /** A session ID selects that harness's live catalog ahead of workspace defaults. */
  "harness.catalog": {
    params: z.object({ harness: HarnessId, cwd: z.string().optional(), sessionId: z.string().min(1).optional() }),
    result: HarnessCatalog,
  },
  "harness.draftEffort": { params: z.object({ harness: HarnessId, cwd: z.string().optional(), model: z.string().min(1).nullable() }), result: DraftEffort },

  "usage.history": { params: z.object({ harness: HarnessId.optional(), since: z.number().optional() }), result: UsageHistory },
  "usage.context": { params: SessionRef, result: z.object({ reading: ContextReading.nullable(), cached: z.boolean(), note: z.string().optional() }) },
  "usage.turns": { params: SessionRef, result: z.array(RecordedTurn) },
  "usage.limits": { params: z.object({ harness: HarnessId }), result: LimitReading.nullable() },

  // Projects (folders)
  "project.list": { params: z.object({}).optional(), result: z.array(Project) },
  "project.sidebarFolders": { params: z.object({}).optional(), result: z.object({
    missing: z.array(z.string()), repositories: z.record(z.string(), z.string()),
  }) },
  "project.add": { params: z.object({ path: z.string().min(1), pin: z.boolean().default(true) }), result: Project },
  "project.folderNeedsTrust": { params: z.object({ path: z.string().min(1) }), result: z.boolean() },
  "project.pin": { params: z.object({ projectId: z.string(), pinned: z.boolean() }), result: Project },
  "project.hide": { params: z.object({ projectId: z.string() }), result: OK },
  "project.delete": { params: z.object({ projectId: z.string(), confirmedTeamIds: z.array(z.string()) }), result: OK },
  "project.git": { params: z.object({ projectId: z.string() }), result: ProjectGit },
  "project.setDefaults": { params: z.object({ projectId: z.string(), edit: DefaultsEdit }), result: Project },
  "project.branches": { params: z.object({ projectId: z.string() }), result: z.array(z.object({ ref: z.string(), current: z.boolean() })) },

  // Sessions
  "promptHistory.list": { params: z.object({ harness: HarnessId }), result: z.array(RecalledPrompt) },
  "promptHistory.record": { params: z.object({ sessionId: z.string(), prompt: RecalledPrompt }), result: z.null() },
  "draft.list": { params: z.object({}).optional(), result: z.array(DraftChange) },
  "session.startWithGoal": {
    params: z.object({ target: z.union([SessionRef, DraftLaunch.extend({ harness: HarnessId })]),
      goal: SavedDraft.shape.goal.unwrap(), input: z.array(InputPart), commandOutputIds: z.array(z.string()).optional(), content: DraftContent })
      .refine(p => p.input.length || "sessionId" in p.target && p.commandOutputIds?.length, "A first prompt needs input"),
    result: z.object({ session: SessionSummary, content: DraftContent }),
  },
  "draft.save": { params: DraftSave, result: DraftChange },
  "session.list": { params: z.object({ includeArchived: z.boolean().optional() }).optional(), result: z.array(SessionSummary) },
  /** Creates a session and, when `input` is given, sends it as the first message. */
  "session.create": {
    params: z.object({
      /** Without a user folder, start a chat in a new private directory. */
      projectId: z.string().nullish(),
      harness: HarnessId,
      draft: SessionDraft.partial({ mode: true }),
      input: UserInput.optional(),
      dispatchId: z.uuid().optional(),
      /** "worktree" runs the session on its own branch in a new git worktree. */
      workspace: Workspace.optional(),
      worktree: DraftWorktree.optional(),
      continuation: Continuation.optional(),
    }),
    result: SessionSummary,
  },
  /** Returns the current snapshot and streams `session.event` notifications to this client. */
  "session.subscribe": { params: SessionRef, result: SessionSnapshot },
  "session.acknowledgeStop": { params: SessionRef, result: OK },
  "session.search": {
    params: z.object({ query: z.string().trim().min(1), projectId: z.string().optional(), archived: z.boolean() }),
    result: z.array(z.object({ sessionId: z.string(), itemId: z.string(), harness: HarnessId, title: z.string(), preview: z.string() })),
  },
  "session.find": { params: HistoryRef.extend({ query: z.string(), itemId: z.string().min(1).optional() }), result: z.array(z.object({
    id: z.string(), position: z.number().int().nonnegative(), preview: z.string(),
  })) },
  "session.copyReply": { params: SessionRef, result: z.string().nullable() },
  "session.export": { params: SessionRef.extend({ markdown: z.boolean().optional() }),
    result: z.object({ format: z.enum(["markdown", "text"]), content: z.string() }) },
  "session.recap": { params: SessionRef, result: z.object({ summary: z.string(), next: z.string().optional() }) },
  "session.sideQuestion": { params: SessionRef.extend({ question: z.string().trim().min(1).max(32_000) }), result: z.string() },
  "session.attachment": { params: SessionRef.extend({ itemId: z.string(), part: z.number().int().nonnegative(), open: z.boolean().optional() }),
    result: z.object({ image: z.string().optional(), text: z.string().optional(), url: z.url({ protocol: /^https?$/ }).optional(),
      openPath: z.string().optional(), truncated: z.boolean().optional() }) },
  "session.loadPage": { params: HistoryRef.extend({ target: PageTarget }), result: OK },
  "session.unsubscribe": { params: SessionRef, result: OK },
  "session.send": {
    params: ComposerMessage.safeExtend({ mode: z.enum(["queue", "interrupt-and-send"]).optional() }),
    result: z.object({ turnId: z.string().nullable() }),
  },
  "session.steer": { params: ComposerMessage, result: OK },
  /** Private messages in delivery order, including all original input parts. */
  "session.queue.list": { params: SessionRef, result: z.array(QueuedMessage) },
  "session.queue.edit": { params: QueueRef, result: z.union([
    QueueContent.extend({ status: z.literal("removed") }), z.object({ status: QueueMiss }),
  ]) },
  "session.queue.cancel": { params: QueueRef, result: z.object({ status: z.union([z.literal("removed"), QueueMiss]) }) },
  "session.queue.sendNow": { params: QueueRef, result: z.object({ status: z.union([z.literal("accepted"), QueueMiss]) }) },
  "session.stopChild": { params: SessionRef.extend({ childId: z.string(), stopId: z.string() }), result: OK },
  "session.stopDelegatedChildren": { params: SessionRef, result: OK },
  "session.interrupt": { params: SessionRef, result: OK },
  "session.setAutoResume": { params: SessionRef.extend({ autoResume: z.boolean() }), result: OK },
  "session.resumeAfterLimit": { params: SessionRef.extend({ resetAt: z.number() }), result: OK },
  "team.hold": { params: SessionRef, result: OK },
  "team.resume": { params: SessionRef, result: OK },
  "session.answerQuestion": { params: SessionRef.extend({ itemId: z.string(), answers: QuestionAnswers }), result: OK },
  "session.respond": { params: SessionRef.extend({ requestId: z.string(), response: RequestResponse }), result: OK },
  "session.workspace": { params: SessionRef.extend({ folders: SessionFolders.extend({ version: z.string() }).optional() }),
    result: EffectiveWorkspace.extend({ version: z.string() }) },
  "session.implementPlan": { params: SessionRef.extend({ plan: z.string().refine(text => !!text.trim()) }),
    result: z.object({ session: SessionSummary, confirmation: z.object({ id: z.string(), differences: z.array(z.string()) }).optional() }) },
  "session.confirmPlanHandoff": { params: SessionRef.extend({ confirmationId: z.string() }), result: OK },
  "session.retryGuardianDenial": { params: SessionRef.extend({ actionId: z.string().min(1) }), result: OK },
  "session.updateSettings": { params: SessionRef.extend({ patch: SessionSettingsPatch }), result: SessionSettings },
  "session.reloadOutputStyles": { params: SessionRef, result: SessionSettings },
  "session.rename": { params: SessionRef.extend({ title: z.string().min(1).max(200) }), result: OK },
  "session.cliResumeCommand": { params: SessionRef.extend({ nativeId: z.string().min(1) }),
    result: z.object({ argv: z.array(z.string()).min(1), cwd: z.string(), differences: z.array(z.string()),
      policyVersion: z.string(), executable: z.string().optional() }) },
  /** Lets a background row offer CLI resume without subscribing to its transcript. */
  "session.hasReply": { params: SessionRef, result: z.boolean() },
  "session.canDeleteNative": { params: SessionRef, result: z.boolean() },
  "session.worktreeRemoval": { params: SessionRef, result: z.object({ users: z.number().int().nonnegative(), changes: WorktreeChanges }).nullable() },
  "session.delete": { params: WorktreeRemoval.extend({ deleteNative: z.boolean().default(false), removeWorktree: z.boolean().default(true),
    confirmedDelegates: z.array(z.string()).optional() }), result: WorktreeResult },
  "session.archive": {
    params: WorktreeRemoval.extend({ archived: z.boolean().default(true), removeWorktree: z.boolean().default(false) }),
    result: WorktreeResult.extend({ warning: z.string().optional() }),
  },
  "session.fork": { params: SessionRef.extend({ point: ForkPoint.optional(), childId: z.string().min(1).optional() }), result: SessionSummary },
  "session.rewind": { params: SessionRef.extend({ turnId: z.string(), promptId: z.string().optional(), choices: RewindChoices,
    fileSource: RewindFileSource.optional() }), result: RewindResult },
  "session.checkpointPaths": { params: SessionRef.extend({ turnId: z.string() }), result: z.array(z.string()) },
  "session.restoreFromCheckpoint": {
    params: SessionRef.extend({ turnId: z.string(), paths: z.array(z.string().min(1)).optional() }),
    result: OK.extend({ filesChanged: z.array(z.string()) }),
  },
  "session.compact": { params: SessionRef.extend({ instructions: z.string().trim().min(1).max(10000).optional() }), result: OK },
  "session.review": { params: SessionRef.extend({ review: CodeReview }), result: OK },
  /** MCP servers of a session (starts the session if it is dormant). */
  "session.mcpStatus": { params: SessionRef, result: z.array(McpServer) },
  "session.updateGoal": { params: SessionRef.extend({ patch: GoalPatch.nullable() }), result: OK },
  /** Open the returned URL when the CLI needs a browser. */
  "session.mcpToggle": { params: SessionRef.extend({ name: z.string().min(1), enabled: z.boolean() }), result: OK },
  "session.restartForSettings": { params: SessionRef, result: OK },
  "session.mcpReconnect": { params: SessionRef.extend({ name: z.string() }), result: OK },

  // Files
  /** Files under `cwd` matching `query` (for @-mentions), best matches first. */
  "files.read": { params: FileLocation, result: z.object({ path: z.string(), lines: z.array(z.string()), first: z.number(), total: z.number(), notice: z.string() }) },
  "files.openInEditor": { params: FileLocation, result: OK },
  "editors.list": { params: z.object({}), result: z.array(z.object({ label: z.string(), path: z.string().nullable() })) },
  "editors.compose": { params: z.object({ id: z.string().min(1), text: z.string(), intent: EditorEdit.shape.intent }), result: EditorEdit.nullable() },
  "editors.composeStatus": { params: z.object({ id: z.string().min(1) }), result: EditorEdit.nullable() },
  "editors.composeResolve": { params: z.object({ id: z.string().min(1), token: z.uuid() }), result: OK },
  "diff.commitFiles": { params: SessionRef.extend({ base: CommitBase, paths: z.array(z.string().min(1)).min(1), message: z.string().trim().min(1) }),
    result: z.object({ commit: z.string(), output: z.string(), paths: z.array(z.string()) }) },
  "diff.commit": { params: SessionRef.extend({ commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/) }), result: DiffResult },
  "files.search": {
    params: z.object({ cwd: z.string(), query: z.string().max(200), limit: z.number().int().min(1).max(200).default(30) }),
    result: z.array(z.object({ path: z.string(), relative: z.string() })),
  },

  // Conversations started in the CLIs themselves
  "nativeSessions.browse": {
    params: z.object({ projectId: z.string().optional() }),
    result: z.object({ rows: z.array(BrowserConversation), unavailable: z.array(z.string()) }),
  },
  "nativeSessions.preview": {
    params: BrowserConversation.pick({ harness: true, nativeId: true, cwd: true }),
    result: SessionView.pick({ items: true, turnCompletions: true }),
  },
  "nativeSessions.find": {
    params: z.object({ query: z.string().trim().min(1), archived: z.boolean() }),
    result: z.array(z.object({ harness: HarnessId, ids: z.array(z.string()) })),
  },
  "nativeSessions.locate": {
    params: z.object({ harness: HarnessId, nativeId: z.string(), cwd: z.string().min(1), previousCwd: z.string().min(1) }),
    result: OK,
  },
  "nativeSessions.reveal": { params: z.object({ projectId: z.string() }), result: OK },
  "nativeSessions.unarchive": {
    params: z.object({ harness: HarnessId, nativeId: z.string(), cwd: z.string().min(1) }), result: OK,
  },
  "nativeSessions.bringBack": { params: z.object({ harness: HarnessId, nativeId: z.string() }), result: OK },
  "nativeSessions.sync": { params: z.object({}).optional(), result: OK },
  "nativeSessions.syncStatus": { params: z.object({}).optional(), result: z.object({ unavailable: z.array(z.string()) }) },
  "nativeSessions.synced": {
    params: z.object({}).optional(),
    result: z.array(SyncedConversation),
  },
  /** A browser row supplies its folder so a conversation outside the sync catalog can be imported. */
  "nativeSessions.open": { params: z.object({ harness: HarnessId, nativeId: z.string(), cwd: z.string().min(1).optional() }), result: SessionSummary },

  // Diffs (git projects)
  /** A Planning flag can open its project changes even after the session rewinds. */
  "diff.turn": { params: SessionRef.extend({ turnId: z.string(), planningOnly: z.boolean().optional() }), result: DiffResult },
  "diff.bases": { params: SessionRef, result: z.object({ refs: z.array(z.string()), checkedOut: z.boolean(), defaultRef: z.string().nullable() }).nullable() },
  "diff.workingTree": { params: SessionRef.extend({ target: z.union([WorkingDiffTarget, z.object({ kind: z.literal("uncommitted") })]) }), result: DiffResult },

  "terminal.command.run": { params: SessionRef.extend({ command: z.string().trim().min(1).max(16_000) }), result: OK },
  "terminal.command.stop": { params: SessionRef.extend({ id: z.string() }), result: OK },
  "terminal.command.discard": { params: SessionRef.extend({ id: z.string() }), result: OK },
  "terminal.command.state": { params: SessionRef, result: z.object({
    running: z.string().nullable(), pending: z.array(z.object({ id: z.string(), command: z.string(), text: z.string() })),
  }) },

  // Interactive terminals
  /**
   * Opens the terminal for `key` (e.g. "session:<id>"), or attaches to it if it
   * already runs. `command` runs a program instead of an interactive shell.
   */
  "cli.openNative": {
    params: z.discriminatedUnion("purpose", [
      z.object({ purpose: z.literal("login"), owner: CliOwner, cwd: z.string(), command: z.array(z.string()).min(1) }),
      z.object({ purpose: z.literal("setup"), owner: CliOwner, cwd: z.string(), command: z.array(z.string()).min(1) }),
      z.object({ purpose: z.literal("mcp-login"), sessionId: z.string(), name: z.string().min(1) }),
    ]),
    result: OK,
  },
  "terminal.open": {
    params: TerminalOpenParams.refine(req => !["conversation", "login", "script", "update"].includes(req.launch?.purpose ?? "") || req.command === undefined,
      { message: "This launch resolves its command on the server.", path: ["command"] }),
    result: TerminalInfo,
  },
  "terminal.write": { params: z.object({ terminalId: z.string(), data: z.string().max(1_000_000) }), result: OK },
  "terminal.resize": { params: z.object({ terminalId: z.string(), cols: z.number().int().min(2).max(1000), rows: z.number().int().min(2).max(500) }), result: OK },
  /** Stops receiving output; the terminal keeps running. */
  "terminal.detach": { params: z.object({ key: z.string() }), result: OK },
  "terminal.closeTab": { params: z.object({ key: z.string() }), result: OK },
  "terminal.close": { params: z.object({ terminalId: z.string() }), result: OK },
} as const;

export type MethodName = keyof typeof Methods;
export type ParamsOf<M extends MethodName> = z.input<(typeof Methods)[M]["params"]>;
export type ResultOf<M extends MethodName> = z.output<(typeof Methods)[M]["result"]>;

/** Server → client notifications. */
export const Notifications = {
  ...BrowserEvents,
  "promptHistory.changed": z.object({ harness: HarnessId, prompt: RecalledPrompt }),
  "editors.composeReady": z.object({ id: z.string() }),
  "draft.changed": DraftChange,
  "team.memberActivity": z.object({ teamId: z.string(), sessionId: z.string(), activity: z.string().nullable() }),
  "team.updated": z.object({ teamId: z.string() }),
  "needsYou.updated": NeedsYouItem,
  "settings.changed": Settings,
  "updates.changed": UpdateSnapshot,
  "server.stopping": z.object({}),
  /** A session's summary changed (status, title, settings...). Sent to every client. */
  "session.updated": SessionSummary,
  /** The active root turn ended. Sent even without a transcript subscriber. */
  "session.subagentFinished": SessionRef.extend({ title: z.string(), status: z.enum(["completed", "failed"]) }),
  "session.turnFinished": SessionRef.extend({ stoppedReason: z.string().optional() }),
  "session.deleted": SessionRef,
  "project.updated": z.object({ projects: z.array(Project) }),
  "review.changed": z.object({ source: z.string().nullable(), reviewer: z.string() }),
  "project.scriptsChanged": z.object({ projectId: z.string() }),
  "nativeSessions.changed": z.object({}),
  "nativeSessions.syncStatusChanged": z.object({}),
  /** A live event for a session this client subscribed to. */
  "session.event": SessionEventEnvelope,
  "session.page": HistoryRef.extend({ target: PageTarget, start: z.number().int().nonnegative(), items: SessionView.shape.items }),
  "session.olderChanged": SessionRef.extend({ seq: z.number(), position: z.number().int(), history: HistoryUpdate.optional(), completion: TurnCompletion.extend({ turnId: z.string() }).optional() }),
  "session.childHasItems": SessionRef.extend({ seq: z.number(), childId: z.string() }),
  /** The session's history was rewritten (rewind, /clear): replace local state. */
  "session.snapshot": SessionSnapshot,
  "session.metadata": SessionRef.extend({ seq: z.number(), cliAttached: z.boolean().optional(),
    turnChanges: SessionView.shape.turnChanges.optional() }),
  "session.queue.changed": SessionRef,
  "terminal.command.changed": SessionRef,
  "terminal.data": z.object({ terminalId: z.string(), data: z.string() }),
  "terminal.exit": z.object({ terminalId: z.string(), exitCode: z.number() }),
  /** A harness's config changed on disk (models, skills, MCP servers): refetch catalogs. */
  "harness.changed": z.object({ harness: HarnessId, cwd: z.string().optional(), cliChanged: z.boolean().optional(), registryChanged: z.boolean().optional() }),
} as const;

export type NotificationName = keyof typeof Notifications;
export type NotificationOf<N extends NotificationName> = z.output<(typeof Notifications)[N]>;
