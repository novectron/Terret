import { z } from "zod";
import { PermissionMode } from "./harness.ts";
import { NativePermission } from "./workspace-permissions.ts";

const name = z.string().trim().min(1);
const requestId = name.max(200);
const taskId = name.max(200);

export const DelegateTask = z.strictObject({
  requestId: requestId.describe("Stable ID for this launch. Reuse it only when retrying the same request."),
  task: name.describe("Self-contained brief. The child starts with an empty conversation."),
  title: name.max(160),
  cli: z.string().min(1).optional(),
  model: name.optional(),
  effort: name.optional(),
  isolation: z.enum(["shared", "worktree"]).optional(),
  mode: PermissionMode.optional(),
  planMode: z.boolean().optional(),
  nativePermission: NativePermission.optional(),
});
export type DelegateTask = z.infer<typeof DelegateTask>;

export const TaskStatus = z.strictObject({ taskId });
export const TaskSend = z.strictObject({
  taskId, requestId, message: name,
  delivery: z.enum(["queue", "steer", "interrupt"]).optional(),
});
export type TaskSend = z.infer<typeof TaskSend>;
export const TaskCancel = z.strictObject({ taskId, requestId });
export type TaskCancel = z.infer<typeof TaskCancel>;
