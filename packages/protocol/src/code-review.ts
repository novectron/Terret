import { z } from "zod";

export const PullRequestRepository = z.string().regex(/^https:\/\/[a-z\d.-]+(?::\d+)?\/[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i);

export const ReviewEffort = z.enum(["low", "medium", "high", "xhigh", "max"]);
const branch = z.string().regex(/^refs\/(heads|remotes)\/[^\s"\\\x00-\x1f]+$/, "Choose a branch from the list.");
// Keep filesystem review targets local and free of command arguments.
const path = z.string().trim().min(1).refine(value =>
  !/["\x00-\x1f]|(?:^|\s)--|^[a-z][a-z\d+.-]*:\/\//i.test(value), "Enter a local path without command options.");

export const ReviewTarget = z.discriminatedUnion("type", [
  z.object({ type: z.literal("uncommittedChanges") }),
  z.object({ type: z.literal("baseBranch"), branch }),
  z.object({ type: z.literal("commit"), sha: z.string().trim().regex(/^[\da-f]{4,64}$/i, "Enter a commit SHA.") }),
  z.object({ type: z.literal("custom"), instructions: z.string().trim().min(1) }),
  z.object({ type: z.literal("currentDiff") }),
  z.object({ type: z.literal("path"), path }),
  z.object({ type: z.literal("pullRequest"), repository: PullRequestRepository,
    number: z.number().int().positive().max(999999999), fix: z.boolean(), comment: z.boolean() }),
]);
export const ReviewTargetType = z.enum(ReviewTarget.options.map(option => option.shape.type.value));

export const CodeReview = z.object({ harness: z.string().min(1), target: ReviewTarget, effort: ReviewEffort.optional() });
export type CodeReview = z.infer<typeof CodeReview>;
