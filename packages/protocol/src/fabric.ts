import { z } from "zod";

export const Presence = z.enum(["offline", "idle", "working", "blocked", "held", "error"]);
export type Presence = z.infer<typeof Presence>;

export const TerretGuideParams = z.object({ topic: z.string().optional() });
export type TerretGuideParams = z.infer<typeof TerretGuideParams>;
