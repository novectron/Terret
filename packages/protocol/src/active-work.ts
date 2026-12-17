import { z } from "zod";

export const ActiveWork = z.object({
  id: z.string(), nativeId: z.string(), selection: z.string(),
  harness: z.string().optional(), ownerId: z.string().optional(), sessionId: z.string().optional(),
  kind: z.enum(["session", "subagent", "task", "terminal"]),
  title: z.string(), cwd: z.string().optional(), status: z.string(),
  working: z.boolean(), detail: z.string().optional(),
  attach: z.boolean().optional(), needsTrust: z.boolean().optional(), logs: z.boolean().optional(), stop: z.boolean().optional(),
});
export type ActiveWork = z.infer<typeof ActiveWork>;
export type NativeActiveWork = Omit<ActiveWork, "id" | "selection" | "harness" | "sessionId" | "needsTrust"> & { actionId?: string };

const ref = ActiveWork.pick({ id: true, selection: true });
export const ActiveWorkMethods = {
  "activeWork.list": { params: z.object({}), result: z.array(ActiveWork) },
  "activeWork.attach": {
    params: ref,
    result: z.union([
      z.object({ sessionId: z.string(), childId: z.string().optional() }),
      z.object({ terminalId: z.string(), key: z.string(), title: z.string(), cwd: z.string(), launchId: z.string().optional() }),
    ]),
  },
  "activeWork.logs": { params: ref, result: z.object({ text: z.string() }) },
  "activeWork.stop": { params: ref, result: z.object({ ok: z.literal(true) }) },
};
