import { z } from "zod";
import { FileChange } from "./harness.ts";

const id = z.string().min(1);
const paths = z.array(z.string());
export const TaskWorkspace = z.enum(["shared", "worktree"]);
export const UnmergedTask = z.object({ id, title: id, revision: id });
export const WorktreeInfo = z.object({
  folder: id, branch: id, generation: z.number().int(), base: id, baseTaskId: id.nullable(),
  state: z.enum(["creating", "ready", "removing", "removed"]), finalCheckpoint: id.nullable(),
});
export const PlanBody = z.object({ text: z.string().optional(), tasks: z.array(z.object({ title: id, key: id.optional(),
  acceptanceCriteria: paths, dependencies: paths.optional() })) });
export const FindingDispute = z.object({ finding: id });
export const DismissTaskBody = z.object({ task: id, reason: z.string().trim().min(1) });
export const WorkKind = z.enum(["task", "chunk", "review"]);
export const ReviewCriterion = z.object({
  criterion: id, passed: z.boolean(), evidence: z.string().trim().min(1), findings: paths.optional(),
});
export const TeamSubmission = z.object({
  id, task: id, chunk: id.nullable(), author: id, text: z.string(), declared: paths,
  revisionId: id.nullable(), tree: id.nullable(), files: paths, undeclared: paths, suggestions: paths.default([]),
  overlaps: z.array(z.object({ agent: id, path: id, certainty: z.enum(["certain", "possible"]) })),
  unknownOverlaps: z.array(z.object({ sessionId: id, turnId: id })).default([]), beforeClaim: paths.default([]),
  createdAt: z.number().default(0), turnId: id.nullable().default(null),
});
export type TeamSubmission = z.output<typeof TeamSubmission>;
export const TeamReview = z.object({
  id, task: id, reviewer: id.nullable(), state: z.enum(["claimed", "released", "submitted"]), submissionId: id,
  checkoutFolder: id.optional(),
  stale: z.boolean(), effectivePassed: z.boolean().nullable(), criteria: z.array(ReviewCriterion.extend({ findingIds: paths })).nullable(),
  checksState: z.object({ tree: id, otherChangedFiles: paths }).nullable(),
});
export const TeamTask = z.object({
  id, title: id, acceptanceCriteria: paths, expectedPaths: paths, requiredReviews: z.number(),
  deliver: z.literal(true).optional(), requiredReviewers: paths.optional(),
  workspace: TaskWorkspace, workspaceOverride: TaskWorkspace.nullable(), workspaceTaskId: id,
  workspaceLocked: z.boolean(),
  awaitingAcceptance: z.boolean().optional(),
  acceptedRevision: id.nullable().optional(), mergedRevision: id.nullable().optional(), worktree: WorktreeInfo.optional(),
  state: z.enum(["open", "in_progress", "in_review", "complete", "dismissed"]),
  parent: id.nullable(), thread: id.nullable(), implementors: paths, implementedBy: paths,
  dependencies: paths, flaggedDependencies: paths, baseline: id.nullable(), baselineSubmission: id.nullable(),
  defaultReviewer: id.nullable(), submission: TeamSubmission.nullable(),
  reviewCriteria: z.array(z.object({ criterion: id, passed: z.boolean() })),
  chunks: z.array(z.object({ id, title: id, owner: id.nullable(), expectedPaths: paths, submissionId: id.nullable(), dismissed: z.boolean() })),
  reviews: z.array(TeamReview), findings: z.array(z.object({
    id, task: id, criterion: id, description: id, review: id, author: id.nullable(), evidence: id, child: id,
    state: z.enum(["open", "resolved", "dismissed"]),
  })),
});
export type TeamTask = z.output<typeof TeamTask>;
export const WorkApproval = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("idle_team"), waitingOn: z.string() }),
  z.object({ kind: z.literal("all_declined"), taskId: id }),
  z.object({ kind: z.literal("review_needed"), taskId: id, missing: z.number(), submissionId: id, canWait: z.boolean() }),
  z.object({ kind: z.literal("stuck_claim"), taskId: id, target: WorkKind, id, agent: id }),
  z.object({ kind: z.literal("changed_since_review"), taskId: id, submissionId: id, reviewedTree: id, tree: id }),
]);
export type WorkApproval = z.output<typeof WorkApproval>;

const team = z.object({ teamId: id });
const accepted = team.extend({ taskId: id, revision: id });
const mergeTarget = z.object({ head: id, branch: id.nullable() });
export const WorkMethods = {
  "team.setWorkspace": { params: z.union([
    team.extend({ workspace: TaskWorkspace }).strict(),
    team.extend({ taskId: id, workspace: TaskWorkspace.nullable() }).strict(),
  ]), result: z.object({ ok: z.literal(true) }) },
  "team.estimateWorktree": { params: team.extend({ taskId: id }), result: z.object({
    folder: id, base: id.nullable(), prerequisites: z.array(UnmergedTask), trackedBytes: z.number().nullable(),
    diskNote: z.literal("plus dependencies"), longestPath: id.nullable(), pathLength: z.number().nullable(),
    allowed: z.boolean(), reason: z.string().optional(),
  }) },
  "team.checkoutReview": { params: team.extend({ reviewId: id }), result: z.object({ folder: id, revision: id }) },
  "team.previewMerge": { params: accepted, result: z.object({ target: mergeTarget, fileCount: z.number().int().nonnegative() }) },
  "team.mergeAcceptedRevision": { params: accepted.extend({ target: mergeTarget }), result: z.object({ revision: id }) },
  "team.removeWorktree": { params: team.extend({ taskId: id }), result: z.object({
    state: z.enum(["removing", "removed"]), message: z.string().optional(), finalCheckpoint: id.nullable(),
  }) },
  "team.submission": { params: team.extend({ id }), result: TeamSubmission },
  "team.revisionDiff": { params: team.extend({ id, file: id.optional(), acceptance: z.object({ taskId: id, tree: id }).optional() }), result: z.object({
    files: z.array(FileChange.omit({ diff: true })), change: FileChange.optional(),
  }) },
  "team.workAction": { params: team.extend({ action: z.discriminatedUnion("type", [
    z.object({ type: z.literal("assign"), kind: WorkKind, id, agent: id.nullable(), expectedOwner: id.nullable() }),
    z.object({ type: z.literal("reopen"), id }),
    z.object({ type: z.literal("dismiss"), id, reason: DismissTaskBody.shape.reason }),
    z.object({ type: z.literal("acceptAnyway"), id, submissionId: id, tree: id }),
    z.object({ type: z.literal("claimReview"), id, submissionId: id }),
    z.object({ type: z.literal("waitForAgent"), id, submissionId: id }),
    z.object({ type: z.literal("releaseReview"), id }),
    z.object({ type: z.literal("submitReview"), id, criteria: z.array(ReviewCriterion) }),
  ]) }), result: z.object({ ok: z.literal(true) }) },
} as const;
