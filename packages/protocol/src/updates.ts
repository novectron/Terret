import { z } from "zod";
import { HarnessId } from "./harness.ts";

export const UpdatePolicy = z.enum(["notify", "off"]);
export type UpdatePolicy = z.infer<typeof UpdatePolicy>;

export const HarnessUpdateTarget = z.strictObject({
  kind: z.literal("harness"),
  id: HarnessId,
  policy: UpdatePolicy,
  /** Null until the first inspection, including targets with automatic checks off. */
  installed: z.boolean().nullable(),
  current: z.string().nullable(),
  testedVersion: z.string().optional(),
  comparison: z.enum(["older", "equal", "newer"]).optional(),
  latestBeyondTested: z.boolean().optional(),
  hint: z.string().optional(),
  latest: z.string().regex(/^\d+\.\d+\.\d+$/).optional(),
  status: z.enum(["unknown", "checking", "current", "available", "error"]),
  route: z.enum(["self", "npm", "winget", "manual"]).optional(),
  action: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("open-cli") }),
    z.strictObject({ kind: z.literal("link"), url: z.url({ protocol: /^https$/ }) }),
  ]).optional(),
  restartNote: z.string().optional(),
  checkedAt: z.int().nonnegative().optional(),
});
export type HarnessUpdateTarget = z.infer<typeof HarnessUpdateTarget>;

export const UpdatePreflight = z.strictObject({
  target: HarnessId,
  path: z.string().min(1),
  version: z.string().nullable(),
  selection: z.string().min(1),
  work: z.array(z.strictObject({
    sessionId: z.string(), title: z.string(),
    team: z.strictObject({ id: z.string(), name: z.string(), displayName: z.string() }).optional(),
  })),
});
export type UpdatePreflight = z.infer<typeof UpdatePreflight>;

export const UpdateSnapshot = z.array(HarnessUpdateTarget);
export const UpdateMethods = {
  "updates.list": { params: z.strictObject({ inspect: z.boolean().optional() }).optional(), result: UpdateSnapshot },
  "updates.check": { params: z.strictObject({ target: HarnessId.optional() }).optional(), result: UpdateSnapshot },
  "updates.preflight": { params: z.strictObject({ target: HarnessId }), result: UpdatePreflight },
};
