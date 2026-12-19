import { z } from "zod";
import { Presence } from "./fabric.ts";
import { HarnessId, Item, PermissionMode, TeamPermission, defaultTeamPermission, SessionSettings, TurnOutcome } from "./harness.ts";
import { TaskWorkspace, TeamTask, UnmergedTask, WorkApproval, WorkMethods } from "./work.ts";
import { TeamSuggestionGoal, TeamSuggestionRef } from "./team-suggestion.ts";

export const TeamAgent = z.object({
  harness: HarnessId, displayName: z.string().trim().min(1),
  autoResume: z.boolean().default(true),
  model: z.string().nullable().default(null), effort: z.string().nullable().default(null),
  suspendedControls: SessionSettings.shape.suspendedControls.unwrap().pick({ effort: true }).optional(),
  mode: TeamPermission.default(defaultTeamPermission),
});
export type TeamAgent = z.output<typeof TeamAgent>;
export const TeamRole = z.enum(["Contributor", "Implementor", "Reviewer", "Administrator", "Supervisor"]);
export type TeamRole = z.output<typeof TeamRole>;

export const TeamSummary = z.object({
  id: z.string(), projectId: z.string(), name: z.string(), createdAt: z.number(), state: z.enum(["active", "done"]),
});
const requestLabel = z.object({ id: z.string(), title: z.string() });
// allowDeny: the request accepts both a one-time allow and a plain deny, the only answers given inline.
const requestDetail = requestLabel.extend({ defaultToNo: z.boolean(), outsideFolders: z.boolean(), allowDeny: z.boolean().default(false),
  // The agent's own words for why, and whether approving also widens its access.
  reason: z.string().nullable().default(null), asksAccess: z.boolean().default(false),
  // A task-folder agent changing the main project, which the person should look at in full.
  mainCopy: z.boolean().default(false) });
export const TeamRequest = z.discriminatedUnion("kind", [
  requestLabel.extend({ kind: z.literal("summary") }),
  requestDetail.extend({ kind: z.literal("command"), command: z.string() }),
  requestDetail.extend({ kind: z.literal("file_change"), changes: z.array(z.discriminatedUnion("kind", [
    z.object({ kind: z.enum(["add", "modify", "delete"]), path: z.string() }),
    z.object({ kind: z.literal("move"), path: z.string(), movePath: z.string() }),
  ])) }),
  requestDetail.extend({ kind: z.literal("tool"), name: z.string(), hasDetails: z.boolean() }),
  requestDetail.extend({ kind: z.enum(["permissions", "question", "mcp_elicitation", "plan_approval"]) }),
]);
export type TeamRequest = z.output<typeof TeamRequest>;

const TeamMember = TeamAgent.extend({
  mode: PermissionMode.default(defaultTeamPermission),
  role: TeamRole.optional(),
  permissions: z.array(z.enum(["implement", "review", "supervise"])).default(["implement", "review"]),
  sessionId: z.string(), presence: Presence, held: z.boolean(), activity: z.string().optional(),
  workFolder: z.string().optional(),
  requests: z.array(TeamRequest).default([]),
});
export const TeamThread = z.object({
  name: z.string(), source: z.enum(["user", "agent", "decision", "task"]), creatorId: z.string().nullable(),
  dm: z.boolean(), closed: z.boolean(), planning: z.boolean(), members: z.array(z.string()),
  unreadCount: z.number().int().nonnegative(),
});
export const TeamDetail = TeamSummary.extend({
  defaultWorkspace: TaskWorkspace,
  teamMode: z.enum(["normal", "planning"]),
  planStatus: z.enum(["missing", "open", "approved"]).nullable().default(null), planDecisionId: z.string().optional(),
  unconfirmed: z.array(z.object({ sessionId: z.string(), dispatchId: z.string(), thread: z.string().nullable(), number: z.number().nullable() })).optional(),
  members: z.array(TeamMember), formerNames: z.record(z.string(), z.string()).default({}), goal: z.object({ text: z.string(), state: TeamSummary.shape.state,
    decisionId: z.string().nullable().optional() }), threads: z.array(TeamThread),
  tasks: z.array(TeamTask).default([]),
});
const AgentSender = z.object({ kind: z.literal("agent"), id: z.string() });
const Sender = z.discriminatedUnion("kind", [z.object({ kind: z.literal("user") }), AgentSender]);
export const TeamMessage = z.object({
  thread: z.string(), number: z.number(), text: z.string(), sender: Sender, refs: z.array(z.string()),
  needsReply: z.boolean(), tagged: z.array(z.string()), createdAt: z.number(), kind: z.literal("notice").optional(),
});
export const TeamDecision = z.object({
  id: z.string(), kind: z.string(), body: z.json(), raiser: Sender, state: z.enum(["open", "approved", "rejected", "stale"]),
  decidedBy: z.union([z.literal("user"), AgentSender]).nullable(), reason: z.string().nullable(), escalated: z.boolean(),
  canDecide: z.array(z.string()), thread: z.string().optional(), arbitrator: z.string().nullable().optional(),
  statements: z.object({ finding: z.number().optional(), challenge: z.number().optional() }).optional(),
  tasks: z.array(z.string()).optional(), chunks: z.array(z.string()).optional(),
  deliverTaskId: z.string().optional(), readyForApproval: z.boolean().optional(),
  unmergedTasks: z.array(UnmergedTask).optional(),
  vote: z.object({
    state: z.enum(["open", "passed", "failed", "canceled"]), electorate: z.array(z.string()),
    answers: z.array(z.object({ agent: z.string(), answer: z.enum(["yes", "no", "abstain"]), reason: z.string().nullable() })),
    tally: z.object({ yes: z.number(), no: z.number(), abstain: z.number() }),
  }).nullable().optional(),
});
export type TeamDetail = z.output<typeof TeamDetail>;
export type TeamThread = z.output<typeof TeamThread>;
export type TeamMessage = z.output<typeof TeamMessage>;
export type TeamDecision = z.output<typeof TeamDecision>;
/** Paths are relative to the session folder. Edit receipts identify the member's known edits in a shared diff. */
export const PlanningChanges = z.object({
  periodId: z.string(), files: z.array(z.string()), concurrent: z.boolean(),
  turns: z.array(z.object({
    turnId: z.string(), files: z.array(z.string()), concurrent: z.boolean(),
  })),
});
const need = z.object({
  unmergedTasks: z.array(UnmergedTask).optional(),
  taskId: z.string().optional(), paths: z.array(z.string()).optional(), prerequisites: z.array(UnmergedTask).optional(),
  id: z.string(), decisionId: z.string().nullable(), teamId: z.string(), sessionId: z.string().nullable(),
  kind: z.string(), summary: z.string(), createdAt: z.number(), resolvedAt: z.number().nullable(),
});
export const PlanningFlag = need.extend({
  kind: z.literal("planning_changes"), decisionId: z.null(), sessionId: z.string(), planning: PlanningChanges, work: z.never().optional(),
});
export type PlanningFlag = z.output<typeof PlanningFlag>;
export const NeedsYouItem = z.union([PlanningFlag, need.extend({
  kind: z.string().refine(kind => kind !== "planning_changes"), work: WorkApproval.optional(), planning: z.never().optional(),
})]);
export type NeedsYouItem = z.output<typeof NeedsYouItem>;

const team = z.object({ teamId: z.string() });
const thread = team.extend({ thread: z.string() });
const ruling = { approve: z.boolean(), reason: z.string().optional(), goalText: z.string().trim().min(1).optional() };
export const TeamMethods = {
  ...WorkMethods,
  "team.create": {
    params: z.object({ projectId: z.string(), name: z.string().trim().min(1).optional(), goal: z.string().trim().min(1), agents: z.array(TeamAgent).min(1), defaultWorkspace: TaskWorkspace.optional() }),
    result: TeamDetail,
  },
  "team.list": { params: z.object({ projectId: z.string().optional() }).optional(), result: z.array(TeamSummary) },
  "team.fromSession": {
    params: z.object({ sessionId: z.string(), displayName: z.string().trim().min(1), agents: z.array(TeamAgent).min(1),
      defaultWorkspace: TaskWorkspace.optional(), autoResume: z.boolean().optional(),
      suggestion: z.object({ id: z.string(), goal: TeamSuggestionGoal }).optional() }),
    result: TeamDetail,
  },
  "team.acceptSuggestion": { params: TeamSuggestionRef, result: z.object({ ok: z.literal(true) }) },
  "team.dismissSuggestion": {
    params: TeamSuggestionRef,
    result: z.object({ ok: z.literal(true) }),
  },
  "team.resend": { params: team.extend({ sessionId: z.string(), dispatchId: z.string() }), result: z.object({ ok: z.literal(true) }) },
  "team.get": { params: team, result: TeamDetail },
  "team.stop": { params: team, result: z.object({ ok: z.literal(true) }) },
  "team.removeMember": { params: team.extend({ sessionId: z.string() }), result: z.object({ ok: z.literal(true) }) },
  "team.createThread": { params: team.extend({ name: z.string().trim().min(1) }), result: TeamThread },
  "team.closeThread": { params: thread, result: z.object({ ok: z.literal(true) }) },
  "team.readThread": {
    params: thread.extend({ after: z.number().int().nonnegative().optional(), before: z.number().int().positive().optional(), limit: z.number().int().positive().optional() }),
    result: z.array(TeamMessage),
  },
  "team.turns": {
    params: team.extend({ before: z.number().int().positive().optional() }),
    result: z.object({ turns: z.array(z.object({ sessionId: z.string(), turnId: z.string(), cursor: z.number(), outcome: TurnOutcome })), nextBefore: z.number().nullable() }),
  },
  "team.readTurn": { params: team.extend({ sessionId: z.string(), turnId: z.string() }), result: z.array(Item) },
  "team.readFileRef": {
    params: thread.extend({ number: z.number().int().positive(), path: z.string() }),
    result: z.object({ text: z.string().nullable(), truncated: z.boolean() }),
  },
  "team.post": {
    params: thread.extend({ text: z.string().min(1), refs: z.array(z.string()).optional(), needsReply: z.boolean().optional() }).strict(),
    result: TeamMessage,
  },
  "team.setPlanning": {
    params: z.discriminatedUnion("scope", [
      team.extend({ scope: z.literal("team"), on: z.boolean() }).strict(),
      thread.extend({ scope: z.literal("thread"), on: z.boolean() }).strict(),
    ]),
    result: TeamDecision,
  },
  "team.decisions": { params: team, result: z.array(TeamDecision) },
  "team.setRole": { params: team.extend({ sessionId: z.string(), role: TeamRole }).strict(), result: TeamDecision },
  "team.escalate": { params: team.extend({ decisionId: z.string() }), result: TeamDecision },
  "team.rule": { params: team.extend({ decisionId: z.string(), ...ruling }), result: TeamDecision },
  "needsYou.list": { params: z.object({ teamId: z.string().optional() }).optional(), result: z.array(NeedsYouItem) },
  "needsYou.resolve": {
    params: z.object({ id: z.string(), action: z.literal("dismiss") }).strict(),
    result: z.object({ ok: z.literal(true) }),
  },
} as const;
