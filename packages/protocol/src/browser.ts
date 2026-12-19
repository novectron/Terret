import { z } from "zod";
import { HexColor } from "./palettes.ts";

export const BrowserPointer = z.strictObject({
  name: z.string().min(1).max(80),
  accent: HexColor, contrast: HexColor, outline: HexColor,
  logo: z.array(z.int().min(0).max(255)).length(28 * 28).optional(),
});
export type BrowserPointer = z.infer<typeof BrowserPointer>;

const coordinate = z.int().min(0).max(32768);
export const BrowserBounds = z.strictObject({ x: coordinate, y: coordinate, width: coordinate, height: coordinate });
export type BrowserBounds = z.infer<typeof BrowserBounds>;
export const BrowserAnswer = z.strictObject({ type: z.literal("answer"), requestId: z.uuid(), allow: z.boolean() });
export type BrowserAnswer = z.infer<typeof BrowserAnswer>;
export const BrowserControl = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("appearance"), pointer: BrowserPointer }),
  z.strictObject({ type: z.literal("allow"), tabId: z.uuid(), origin: z.string().max(8192) }),
  z.strictObject({ type: z.enum(["take", "stop"]) }),
  z.strictObject({ type: z.literal("show"), bounds: BrowserBounds.nullable() }),
  z.strictObject({ type: z.literal("navigate"), url: z.string().trim().min(1).max(8192) }),
  z.strictObject({ type: z.enum(["new", "reload", "back", "forward", "external", "clear", "state"]) }),
  z.strictObject({ type: z.enum(["select", "close"]), tabId: z.uuid() }),
]);
export type BrowserControl = z.infer<typeof BrowserControl>;
export const BrowserPrompt = z.strictObject({
  requestId: z.uuid(), label: z.string(), origin: z.string(), site: z.boolean().optional(),
});
export type BrowserPrompt = z.infer<typeof BrowserPrompt>;
export const BrowserState = z.strictObject({
  sessionId: z.string(), active: z.string().nullable(),
  access: z.enum(["off", "allowed", "paused"]), origins: z.array(z.string()),
  pending: BrowserPrompt.optional(),
  tabs: z.array(z.strictObject({ id: z.uuid(), title: z.string(), url: z.string(), loading: z.boolean(),
    back: z.boolean(), forward: z.boolean(), local: z.boolean(), error: z.string().optional() })),
});
export type BrowserState = z.infer<typeof BrowserState>;

const tab = z.uuid();
const ref = z.string().min(1).max(60);
const url = z.string().min(1).max(8192);
const term = z.string().trim().min(1).max(240).optional();
const position = {
  tabId: tab, ref: ref.optional(), x: coordinate.optional(), y: coordinate.optional(), screenshotId: z.uuid().optional(),
};
function singleTarget(args: { ref?: string; x?: number; y?: number; screenshotId?: string }) {
  return args.ref !== undefined ? args.x === undefined && args.y === undefined && !args.screenshotId
    : args.x !== undefined && args.y !== undefined;
}
const target = z.strictObject(position).refine(singleTarget, "Supply either ref or x and y.");
export const BrowserActions = {
  tabs: z.strictObject({ action: z.enum(["list", "new", "close", "select"]), tabId: tab.optional(), url: url.optional() }),
  navigate: z.strictObject({ tabId: tab, url }),
  snapshot: z.strictObject({ tabId: tab }),
  find: z.strictObject({ tabId: tab, query: term, label: term, role: term, exact: z.boolean().optional() })
    .refine(args => !!(args.query || args.role || args.label), "Enter a query, label or role."),
  click: target,
  type: z.strictObject({ tabId: tab, ref, text: z.string().max(4000) }),
  press_key: z.strictObject({ tabId: tab, ref, key: z.enum(["Enter", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Space"]) }),
  hover: target,
  drag: z.strictObject({ ...position, to: ref.optional(), toX: coordinate.optional(), toY: coordinate.optional() })
    .refine(args => singleTarget(args) && (args.ref !== undefined
      ? !!args.to && args.toX === undefined && args.toY === undefined
      : args.to === undefined && args.toX !== undefined && args.toY !== undefined), "Supply ref and to or x, y, toX and toY."),
  scroll: z.strictObject({ tabId: tab, delta: z.int().min(-2400).max(2400) }),
  screenshot: z.strictObject({ tabId: tab }),
  console: z.strictObject({ tabId: tab }),
  network: z.strictObject({ tabId: tab }),
  viewport: z.strictObject({ tabId: tab, width: z.int().min(240).max(1920).optional(), height: z.int().min(240).max(1600).optional() }),
};
const command = <K extends keyof typeof BrowserActions>(op: K) => z.strictObject({ op: z.literal(op), args: BrowserActions[op] });
export const BrowserOperation = z.discriminatedUnion("op", [
  command("tabs"), command("navigate"), command("snapshot"), command("find"), command("click"), command("type"), command("press_key"),
  command("hover"), command("drag"), command("scroll"), command("screenshot"), command("console"), command("network"), command("viewport"),
]);
export type BrowserOperation = z.infer<typeof BrowserOperation>;
const binding = z.strictObject({ sessionId: z.string().min(1), grant: z.uuid() });
const request = binding.extend({ requestId: z.uuid() });
export const BrowserRequest = request.extend({ operation: BrowserOperation, expires: z.int().positive(), initial: z.literal(true).optional() });
export type BrowserRequest = z.infer<typeof BrowserRequest>;
export const BrowserResult = z.strictObject({
  text: z.string().max(32000), error: z.boolean().optional(),
  jpeg: z.string().max(1_400_000).startsWith("/9j/").base64().optional(),
});
export type BrowserResult = z.infer<typeof BrowserResult>;
const accepted = z.strictObject({ accepted: z.boolean() });
export const BrowserMethods = {
  "browser.host": { params: z.strictObject({}), result: accepted },
  "browser.bind": { params: binding.extend({ enable: z.boolean() }), result: accepted },
  "browser.reply": { params: request.extend({ result: BrowserResult }), result: accepted },
};
export const BrowserEvents = {
  "browser.request": BrowserRequest,
  "browser.cancel": request,
};
