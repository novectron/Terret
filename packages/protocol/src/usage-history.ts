import { z } from "zod";

export const ContextReading = z.object({
  used: z.number().nullable(), window: z.number().nullable(), recordedAt: z.number().nullable(),
  percentage: z.number().optional(),
  categories: z.array(z.object({ name: z.string(), tokens: z.number(), deferred: z.boolean() })).optional(),
});
export type ContextReading = z.infer<typeof ContextReading>;

/** Missing counters stay absent, including cost for CLIs that only report tokens. */
export const UsageAmounts = z.object({
  inputTokens: z.number().nullish(),
  cachedInputTokens: z.number().nullish(),
  cacheWriteTokens: z.number().nullish(),
  outputTokens: z.number().nullish(),
  reasoningTokens: z.number().nullish(),
  totalTokens: z.number().nullish(),
  costUsd: z.number().nullish(),
});
export type UsageAmounts = z.infer<typeof UsageAmounts>;

export const TurnUsage = UsageAmounts.extend({ turnId: z.string() });
export type TurnUsage = z.infer<typeof TurnUsage>;
export const RecordedTurn = TurnUsage.extend({ recordedAt: z.number() });
export type RecordedTurn = z.infer<typeof RecordedTurn>;
export const UsageGroup = UsageAmounts.extend({
  key: z.string(), label: z.string(), turns: z.number(), pricedTurns: z.number(),
});
export type UsageGroup = z.infer<typeof UsageGroup>;
export const DailyUsage = z.object({ day: z.string(), harness: z.string(), totalTokens: z.number().nullable() });
export type DailyUsage = z.infer<typeof DailyUsage>;
/** The same turns, grouped in different ways. Days are local calendar days, as YYYY-MM-DD. */
export const UsageHistory = z.object({
  days: z.array(UsageGroup), sessions: z.array(UsageGroup), projects: z.array(UsageGroup), harnesses: z.array(UsageGroup),
  daily: z.array(DailyUsage),
});
export type UsageHistory = z.infer<typeof UsageHistory>;
