import { z } from "zod";
import { SessionSummary, WorkingDiffTarget } from "./sessions.ts";
import { HarnessId } from "./harness.ts";

export const ReviewSelection = z.union([WorkingDiffTarget, z.object({ kind: z.literal("uncommitted") }),
  z.object({ kind: z.literal("turn"), turnId: z.string().min(1) }),
  z.object({ kind: z.literal("commit"), commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/) })]);
export type ReviewSelection = z.infer<typeof ReviewSelection>;

const note = z.string().trim().min(1).max(4000);
const Finding = z.object({
  title: z.string().trim().min(1).max(200), severity: z.enum(["high", "medium", "low"]), explanation: note,
  suggestion: note.optional(), path: z.string().max(512).optional(), side: z.enum(["old", "new"]).optional(),
  line: z.number().int().positive().optional(), endLine: z.number().int().positive().optional(),
});
export const SubmitReview = z.object({ summary: note, findings: z.array(Finding).max(40) });
const Fix = z.object({ id: z.uuid(), outcome: z.enum(["fixed", "skipped", "disputed"]), explanation: note });
export const ReportFixes = z.object({ fixes: z.array(Fix).min(1).max(40) });
const Decision = z.enum(["pending", "accepted", "dismissed", "handled"]);
export const ReviewSnapshot = z.object({
  digest: z.string(), patch: z.string(), paths: z.array(z.string()), omissions: z.array(z.string()),
});
export const ReviewRecord = z.object({
  source: z.string().nullable(), reviewer: z.string(), dispatch: z.uuid(), selection: ReviewSelection, snapshot: ReviewSnapshot,
  summary: note.optional(), findings: z.array(Finding.extend({ id: z.uuid(), decision: Decision, fix: Fix.optional() })),
});
export type ReviewRecord = z.infer<typeof ReviewRecord>;
const Preview = z.object({ sessionId: z.string(), selection: ReviewSelection });
export const ReviewMethods = {
  "review.preview": { params: Preview, result: ReviewSnapshot },
  "review.start": { params: Preview.extend({
    digest: z.string(), harness: HarnessId, model: z.string().nullish(), effort: z.string().nullish(),
    instructions: z.string().max(12000), allowWrites: z.boolean(), scope: z.string(),
  }), result: SessionSummary },
  "review.list": { params: z.object({ sessionId: z.string() }), result: z.array(ReviewRecord) },
  "review.decide": { params: z.object({ sessionId: z.string(), reviewer: z.string(), id: z.uuid(), decision: Decision }), result: ReviewRecord },
} as const;
