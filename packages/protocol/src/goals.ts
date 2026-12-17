import { z } from "zod";

export const ThreadGoal = z.object({
  threadId: z.string(),
  objective: z.string(),
  status: z.enum(["active", "paused", "blocked", "usageLimited", "budgetLimited", "complete"]),
  tokenBudget: z.number().nullable(),
  tokensUsed: z.number(),
  timeUsedSeconds: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type ThreadGoal = z.infer<typeof ThreadGoal>;

export const ConditionGoal = z.object({
  source: z.literal("condition"),
  objective: z.string(),
  status: z.enum(["active", "complete"]),
  checks: z.number().int().nonnegative(),
  lastReason: z.string().optional(),
  detail: z.string().optional(),
});
export type ConditionGoal = z.infer<typeof ConditionGoal>;

export const SessionGoal = z.union([ThreadGoal, ConditionGoal]);
export type SessionGoal = z.infer<typeof SessionGoal>;

/** Omitted fields keep their native values, including status when editing the text. */
export const GoalBudget = z.number().int().positive();

export const GoalPatch = z.object({
  objective: z.string().trim().min(1).optional(),
  status: z.enum(["active", "paused"]).optional(),
  tokenBudget: GoalBudget.nullable().optional(),
}).refine(p => p.objective !== undefined || p.status !== undefined || p.tokenBudget !== undefined);
export type GoalPatch = z.infer<typeof GoalPatch>;
