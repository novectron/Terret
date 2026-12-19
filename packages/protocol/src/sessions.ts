import { HarnessCapabilities, NativeSettingDescriptor } from "./harness-presentation.ts";
import { NativeKey } from "./native-settings.ts";
import { z } from "zod";
import { HarnessDefaults } from "./session-defaults.ts";
import { Presence } from "./fabric.ts";
import { SessionGoal } from "./goals.ts";
import { HandoffBackup } from "./delivery.ts";
import {
  ChildWork,
  FileChange,
  FileStat,
  HarnessCatalog,
  HarnessId,
  Item,

  PendingRequest,
  RateLimitWindow,
  SessionEvent,
  SessionSettings,
  SessionSettingsPatch,
  SessionStatus,
  TurnKind,
  TurnOutcome,
  Usage,
  UserInput,
  type SessionEvent as SessionEventT,
} from "./harness.ts";

// ── Projects and sessions ────────────────────────────────────────────

/** A private parent for chats. Each session has its own working directory underneath it. */
export const CHATS_PROJECT_ID = "terret:chats";

export const Project = z.object({
  id: z.string(),
  path: z.string(),
  name: z.string(),
  createdAt: z.number(),
  pinned: z.boolean(),
  hidden: z.boolean().default(false),
  discovered: z.boolean().optional(),
  defaults: HarnessDefaults.optional(),
});
export type Project = z.infer<typeof Project>;

const Worktree = z.object({ path: z.string(), branch: z.string() });

/** What the sidebar shows; broadcast to every client when it changes. */
export const SessionSummary = z.object({
  id: z.string(),
  projectId: z.string(),
  harness: HarnessId,
  title: z.string(),
  /** Only names chosen in Terret or the CLI are eligible for native title sync. */
  titleChosen: z.boolean().default(false),
  cwd: z.string(),
  status: SessionStatus,
  settings: SessionSettings,
  /** The harness's own id (Codex thread, Claude session), once known. */
  nativeId: z.string().nullable(),
  /** The CLI confirmed the saved history is gone. The local transcript remains readable. */
  nativeGone: z.literal(true).optional(),
  pendingRequests: z.number(),
  /** Unexpected stop awaiting acknowledgment in the chat. */
  stopCause: z.enum(["Turn failed", "Usage limit reached", "CLI exited", "Sign-in required"]).optional(),
  continuedFrom: z.string().optional(),
  delegatedBy: z.string().optional(),
  delegationPending: z.literal(true).optional(),
  delegationRequests: z.array(PendingRequest).optional(),
  /** A live turn or child can keep working after its session looks idle. */
  runningSubagents: z.number().int().nonnegative().default(0),
  busy: z.literal(true).optional(),
  autoResume: z.boolean().default(true),
  /** Zero when clear, null for an exhausted window with no known reset. */
  rateLimitResetAt: z.number().nullable().default(0),
  limitResumeAt: z.number().nullable().default(null),
  terretTools: z.boolean().optional(),
  /** Present while Terret integrations apply to a member. */
  team: z.object({ held: z.boolean() }).optional(),
  /** A member's shared checkout still belongs to the team with integrations off. */
  teamMember: z.literal(true).optional(),
  /** An existing team still needs this conversation's checkpoints, even after the member leaves. */
  deleteBlockedByTeam: z.literal(true).optional(),
  presence: Presence.optional(),
  /** Set when the session runs in its own git worktree. */
  worktree: Worktree.nullable().default(null),
  /** Forks display the inherited branch without gaining permission to remove its folder. */
  sharedWorktree: Worktree.nullable().default(null),
  handoffBackups: z.array(HandoffBackup).optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  archived: z.boolean(),
});
export type SessionSummary = z.infer<typeof SessionSummary>;

// ── Live view of one session ─────────────────────────────────────────

export const ChildTranscript = ChildWork.extend({ items: z.array(Item) });
export type ChildTranscript = z.infer<typeof ChildTranscript>;

export const TurnCompletion = z.object({
  kind: TurnKind.optional(),
  outcome: TurnOutcome,
  durationMs: z.number().nullable(),
});
export type TurnCompletion = z.infer<typeof TurnCompletion>;

/**
 * The client-side model of a session: everything a transcript needs.
 * Built by folding SessionEvents with `applySessionEvent`, on the server (as
 * the source of truth) and in clients (from a snapshot plus live events).
 */
export const SessionView = z.object({
  catalog: HarnessCatalog.optional(),
  children: z.array(ChildTranscript),
  items: z.array(Item),
  requests: z.array(PendingRequest),
  status: SessionStatus,
  statusMessage: z.string().nullable(),
  settings: SessionSettings,
  activeTurnId: z.string().nullable(),
  activeTurnKind: TurnKind.optional(),
  /** Absent when unsupported. Null is a supported thread with no goal yet. */
  goal: SessionGoal.nullable().optional(),
  cliAttached: z.literal(true).optional(),
  nativeFollowUp: z.literal(true).optional(),
  usage: Usage.nullable(),
  rateLimits: z.array(RateLimitWindow),
  /** Authoritative completions from live events or native history. */
  turnCompletions: z.record(z.string(), TurnCompletion).optional(),
  /** Per-turn file changes, keyed by turn id (git projects only). */
  turnChanges: z.record(z.string(), z.array(FileStat)),
});
export type SessionView = z.infer<typeof SessionView>;

export const TurnMarker = z.object({
  turnId: z.string(), first: z.number().int().nonnegative(),
  promptId: z.string().optional(), prompt: UserInput.optional(), promptActions: z.boolean(), forkAfter: z.boolean(),
});
export type TurnMarker = z.infer<typeof TurnMarker>;

export const HistoryIndex = z.object({
  turns: z.array(TurnMarker), compacted: z.array(z.string()),
  /** Sent review references by message, including steers. A patch replaces each named message's list. */
  reviews: z.record(z.string(), z.array(z.object({ id: z.string().optional(), paths: z.array(z.string()) }))),
  facts: z.object({ hasReply: z.boolean(), hasModelPrompt: z.boolean(), documentBytes: z.number(), documentPages: z.number().nullable() }),
});
export type HistoryIndex = z.infer<typeof HistoryIndex>;

export const HistoryUpdate = HistoryIndex.partial().extend({ turns: z.array(TurnMarker.partial().required({ turnId: true }).extend({
    promptId: z.string().nullish(), prompt: UserInput.nullish(),
  })).optional(), removedTurn: z.string().optional() });
export type HistoryUpdate = z.infer<typeof HistoryUpdate>;

export const SessionSnapshot = z.object({
  summary: SessionSummary,
  view: SessionView,
  start: z.number().int().nonnegative(),
  history: HistoryIndex,
  childrenWithItems: z.array(z.string()),
  /** Events after this sequence number follow as notifications. */
  seq: z.number(),
});
export type SessionSnapshot = z.infer<typeof SessionSnapshot>;

export function emptyView(settings: SessionSettings, status: SessionView["status"] = "idle"): SessionView {
  return { children: [], items: [], requests: [], status, statusMessage: null, settings, activeTurnId: null, usage: null, rateLimits: [], turnChanges: {} };
}

/** Turn and status events can arrive separately, and an approval keeps the turn open. */
export function hasRunningTurn(view: SessionView): boolean {
  return view.activeTurnId !== null || view.status === "working" || view.status === "awaiting-input";
}

/** Keep the slots of local rows that the native snapshot omits. */
function orderTurnItems(items: Item[], turnId: string, order: readonly string[]): Item[] {
  const byId = new Map(items.filter(item => item.turnId === turnId).map(item => [item.id, item]));
  const ordered = [...new Set(order)].map(id => byId.get(id)).filter(item => item !== undefined);
  const ids = new Set(ordered.map(item => item.id));
  let index = 0;
  const next = items.map(item => item.turnId === turnId && ids.has(item.id) ? ordered[index++]! : item);
  return next.some((item, i) => item !== items[i]) ? next : items;
}

/**
 * Pure reducer. Returns a new view (arrays are copied only where they change),
 * so React can rely on reference equality.
 */
export function applySessionEvent(view: SessionView, event: SessionEventT): SessionView {
  switch (event.type) {
    case "child.updated": {
      const children = [...view.children];
      const index = children.findIndex(c => c.id === event.child.id);
      const child = { ...event.child, items: children[index]?.items ?? [] };
      if (index < 0) children.push(child);
      else children[index] = child;
      return { ...view, children };
    }
    case "child.item":
      return { ...view, children: view.children.map(c => c.id === event.childId
        ? { ...c, items: applySessionEvent({ ...view, items: c.items }, event.event).items } : c) };
    case "catalog.updated":
      return { ...view, catalog: event.catalog };
    case "session.ready":
      return { ...view, settings: event.settings, nativeFollowUp: undefined };
    case "session.teamUnavailable":
    case "title.updated":
      return view;
    case "session.status":
      return { ...view, status: event.status, statusMessage: event.message ?? null };
    case "settings.updated":
      return { ...view, settings: event.settings };
    case "goal.updated":
      return { ...view, goal: event.goal, nativeFollowUp: event.goal === undefined ? undefined : view.nativeFollowUp };
    case "turn.started":
      return { ...view, activeTurnId: event.turnId, activeTurnKind: event.kind, nativeFollowUp: event.nativeFollowUp };
    case "turn.kind":
      return view.activeTurnId === event.turnId ? { ...view, activeTurnKind: event.kind } : view;
    case "turn.completed": {
      let next: SessionView = {
        ...view,
        items: event.itemOrder ? orderTurnItems(view.items, event.turnId, event.itemOrder) : view.items,
        turnCompletions: { ...view.turnCompletions, [event.turnId]: { ...(event.kind && { kind: event.kind }), outcome: event.outcome, durationMs: event.durationMs ?? null } },
      };
      if (event.teamReplyIds?.length) {
        const ids = new Set(event.teamReplyIds);
        next.items = next.items.map(item => item.kind === "assistant_message" && item.turnId === event.turnId && ids.has(item.id)
          ? { ...item, teamReply: true } : item);
      }
      if (view.activeTurnId === event.turnId) next = { ...next, activeTurnId: null, activeTurnKind: undefined, nativeFollowUp: undefined };
      if (event.outcome === "failed" && event.error) {
        next = upsertItem(next, {
          id: `turn-error-${event.turnId}`,
          turnId: event.turnId,
          kind: "error",
          status: "completed",
          startedAt: null,
          completedAt: null,
          message: event.error,
        });
      }
      return next;
    }
    case "item.started":
    case "item.updated":
    case "item.completed":
      return upsertItem(view, event.item);
    case "item.delta": {
      const index = view.items.findIndex((i) => i.id === event.itemId);
      if (index < 0) return view;
      const item = view.items[index]!;
      const updated = applyItemDelta(item, event);
      if (updated === item) return view;
      const items = view.items.slice();
      items[index] = updated;
      return { ...view, items };
    }
    case "request.opened":
      return { ...view, requests: [...view.requests.filter((r) => r.id !== event.request.id), event.request] };
    case "request.resolved":
      return { ...view, requests: view.requests.filter((r) => r.id !== event.requestId) };
    case "usage.updated":
      return { ...view, usage: event.usage };
    case "rateLimits.updated":
      return { ...view, rateLimits: event.windows };
    case "turn.changes":
      return { ...view, turnChanges: { ...view.turnChanges, [event.turnId]: event.files } };
    case "history.reset":
      // Token totals survive a reset, but the old context window belongs to discarded history.
      return view.usage ? { ...view, usage: { ...view.usage, contextTokens: null, contextWindow: null, contextReadAt: undefined } } : view;
  }
}

/** Adapters also keep a live copy for turns that finish without a final item. */
export function applyItemDelta(item: Item, { field, delta, contentIndex = 0 }: Extract<SessionEventT, { type: "item.delta" }>): Item {
  if (field === "text" && "text" in item) return { ...item, text: item.text + delta };
  if (field === "output" && item.kind === "tool") return { ...item, output: (item.output ?? "") + delta };
  if (field === "partialInput" && item.kind === "tool" && item.partialInput !== undefined) return { ...item, partialInput: item.partialInput + delta };
  if (field === "rawContent" && item.kind === "reasoning") {
    const rawContent = [...item.rawContent ?? []];
    while (rawContent.length < contentIndex) rawContent.push("");
    rawContent[contentIndex] = (rawContent[contentIndex] ?? "") + delta;
    return { ...item, rawContent };
  }
  return item;
}

function upsertItem(view: SessionView, item: Item): SessionView {
  const index = view.items.findIndex((i) => i.id === item.id);
  const items = view.items.slice();
  const previous = items[index];
  if (item.kind === "assistant_message" && item.finalAnswer === undefined && previous?.kind === item.kind && previous.finalAnswer !== undefined) {
    item = { ...item, finalAnswer: previous.finalAnswer };
  }
  if (index < 0) items.push(item);
  else items[index] = item;
  return { ...view, items };
}

// ── Wire shapes for session methods ──────────────────────────────────

export const SessionDraft = z.object({
  ...SessionSettingsPatch.shape,
  launch: SessionSettings.shape.launch,
  /** Omitted follows Terret defaults. Null inherits the CLI model. */
  model: SessionSettingsPatch.shape.model,
  effort: z.string().nullable().default(null),
  /** The composer explicitly chose the CLI effort, even if it has a saved level. */
  useCliEffort: z.literal(true).optional(),
});
export type SessionDraft = z.infer<typeof SessionDraft>;

export const ForkPoint = z.object({ turnId: z.string().min(1), position: z.enum(["before", "after"]) });
export type ForkPoint = z.infer<typeof ForkPoint>;

export const COMPACTION_REWIND_LIMIT = "The CLI keeps only a summary of the conversation before its last compaction.";

export function limitsRewindAtCompaction(status: Item["status"]) {
  return status === "in_progress" || status === "completed";
}

export function compactedTurns(rewindStopsAtCompaction: boolean, items: Item[]): Set<string> {
  const turns = new Set<string>();
  if (!rewindStopsAtCompaction) return turns;
  const boundary = items.findLastIndex(i => i.kind === "compaction" && limitsRewindAtCompaction(i.status));
  for (let i = 0; i <= boundary; i++) {
    const turnId = items[i]!.turnId;
    if (turnId) turns.add(turnId);
  }
  return turns;
}

export const RewindChoices = z.object({ conversation: z.boolean(), files: z.boolean() })
  .refine(c => c.conversation || c.files, "Choose the conversation, files, or both");
export type RewindChoices = z.infer<typeof RewindChoices>;

export const FileRewindOutcome = z.object({
  source: z.enum(["native", "checkpoint"]),
  canRewind: z.boolean(),
  /** The CLI lists candidates in the preview and only counts skipped links in the real restore. */
  filesChanged: z.array(z.string()),
  skippedLinks: z.number().optional(),
  error: z.string().optional(),
});
export type FileRewindOutcome = z.infer<typeof FileRewindOutcome>;

export const RewindResult = z.object({
  ok: z.literal(true),
  conversation: z.boolean(),
  conversationError: z.string().optional(),
  files: FileRewindOutcome.optional(),
});
export type RewindResult = z.infer<typeof RewindResult>;

export const HarnessInfo = z.object({
  id: HarnessId,
  displayName: z.string(),
  capabilities: HarnessCapabilities,
  customAgent: z.boolean().optional(),
  installInstructionsUrl: z.url({ protocol: /^https$/ }).optional(),
  sessionOptions: z.array(z.string()).optional(),
  nativeSettings: z.record(NativeKey, NativeSettingDescriptor).optional(),
  goalPolicy: z.object({ stageFirstPrompt: z.boolean().optional() }).optional(),
  terminalCommands: z.object({ login: z.array(z.string()), interactive: z.array(z.string()),
    loginExecutablePolicy: z.enum(["configured-cli", "command"]).optional(),
    sandboxSetupNote: z.string().optional() }),
});
export type HarnessInfo = z.infer<typeof HarnessInfo>;


export const ProjectGit = z.object({ isRepo: z.boolean(), branch: z.string().nullable(), hasCommits: z.boolean() });
export type ProjectGit = z.infer<typeof ProjectGit>;

export const WorkingDiffTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("index") }),
  z.object({ kind: z.literal("base"), ref: z.string().regex(/^refs\/(heads|remotes)\/.+/) }),
]);
export type WorkingDiffTarget = z.infer<typeof WorkingDiffTarget>;

export const CommitBase = z.object({ branch: z.string().min(1), head: z.string().nullable() });
export type CommitBase = z.infer<typeof CommitBase>;
export const DiffResult = z.object({ files: z.array(FileChange), truncated: z.boolean().default(false),
  commitSelection: CommitBase.extend({ paths: z.array(z.string()) }).optional(), concurrent: z.literal(true).optional() });
export type DiffResult = z.infer<typeof DiffResult>;

export const BrowserConversation = z.object({
  harness: HarnessId, nativeId: z.string(), cwd: z.string(), title: z.string(),
  firstPrompt: z.string().nullable(), updatedAt: z.number(), branch: z.string().nullable(),
  action: z.enum(["Import", "Open", "Bring back"]), archived: z.boolean(),
  otherReason: z.enum(["tempFolder", "missingFolder", "removed", "hiddenFolder"]).optional(),
  folderMissing: z.boolean().optional(),
  canLocate: z.boolean().optional(),
  projectToRevealId: z.string().optional(),
  needsTrust: z.boolean().optional(),
});
export type BrowserConversation = z.infer<typeof BrowserConversation>;

/** Catalog metadata only. A session id appears once the transcript has been imported. */
export const SyncedConversation = z.object({
  harness: HarnessId, nativeId: z.string(), projectId: z.string().nullable(), cwd: z.string(),
  title: z.string(), customTitle: z.string().nullable(), createdAt: z.number().nullable(), updatedAt: z.number(),
  archived: z.boolean(), removedAt: z.number().nullable(), hidden: z.boolean(), sessionId: z.string().nullable(),
  needsTrust: z.boolean().optional(),
});
export type SyncedConversation = z.infer<typeof SyncedConversation>;

export const SessionEventEnvelope = z.object({
  sessionId: z.string(), seq: z.number(), event: SessionEvent, position: z.number().int().optional(),
  history: HistoryUpdate.optional(),
});
export type SessionEventEnvelope = z.infer<typeof SessionEventEnvelope>;
