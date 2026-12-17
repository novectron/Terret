import { z } from "zod";
import { Methods, Notifications, TerminalLaunch, TerminalOpenParams } from "./methods.ts";
import { RpcErrorObject } from "./jsonrpc.ts";

/** Private to the local PTY worker and the Terret server. */
export const WorkerEndpoint = z.object({
  pid: z.number().int().positive(), pipe: z.string(), token: z.string().min(1),
});
export type WorkerEndpoint = z.infer<typeof WorkerEndpoint>;

export const WorkerCommand = z.discriminatedUnion("op", [
  z.object({ op: z.literal("open"), path: z.string(), params: TerminalOpenParams.extend({ env: z.record(z.string(), z.string()).optional() }) }),
  z.object({ op: z.literal("write"), params: Methods["terminal.write"].params }),
  z.object({ op: z.literal("resize"), params: Methods["terminal.resize"].params }),
  z.object({ op: z.literal("close"), params: Methods["terminal.close"].params }),
  z.object({ op: z.literal("caughtUp"), params: Methods["terminal.close"].params }),
  z.object({ op: z.literal("owner"), pid: z.number().int().positive() }),
  z.object({ op: z.literal("shutdown"), pid: z.number().int().positive(), active: z.array(z.string()) }),
]);
export type WorkerCommand = z.infer<typeof WorkerCommand>;

export const WorkerTab = Methods["terminal.open"].result.extend({
  launch: TerminalLaunch.optional(),
  key: z.string(), cwd: z.string(), launchId: z.string().optional(),
});
export type WorkerTab = z.infer<typeof WorkerTab>;

export const WorkerEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("tab"), tab: WorkerTab }),
  z.object({ type: z.literal("data"), ...Notifications["terminal.data"].shape }),
  z.object({ type: z.literal("exit"), ...Notifications["terminal.exit"].shape }),
  z.object({ type: z.literal("closed"), terminalId: z.string() }),
]);
export type WorkerEvent = z.infer<typeof WorkerEvent>;

export const WorkerRequest = z.object({ id: z.number().int(), command: WorkerCommand });
export const WorkerMessage = z.union([
  z.object({ event: WorkerEvent }),
  z.object({ ready: z.literal(true) }),
  z.object({ id: z.number(), result: z.string().nullable() }),
  z.object({ id: z.number(), error: RpcErrorObject }),
]);
