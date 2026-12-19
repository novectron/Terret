import { z } from "zod";

const coordinate = z.int().min(0).max(32768);
export const BrowserBounds = z.strictObject({ x: coordinate, y: coordinate, width: coordinate, height: coordinate });
export type BrowserBounds = z.infer<typeof BrowserBounds>;
export const BrowserControl = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("show"), bounds: BrowserBounds.nullable() }),
  z.strictObject({ type: z.literal("navigate"), url: z.string().trim().min(1).max(8192) }),
  z.strictObject({ type: z.enum(["new", "reload", "back", "forward", "external", "clear", "state"]) }),
  z.strictObject({ type: z.enum(["select", "close"]), tabId: z.uuid() }),
]);
export type BrowserControl = z.infer<typeof BrowserControl>;
export const BrowserState = z.strictObject({
  sessionId: z.string(), active: z.string().nullable(),
  tabs: z.array(z.strictObject({ id: z.uuid(), title: z.string(), url: z.string(), loading: z.boolean(),
    back: z.boolean(), forward: z.boolean(), local: z.boolean(), error: z.string().optional() })),
});
export type BrowserState = z.infer<typeof BrowserState>;
