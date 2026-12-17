import { z } from "zod";
import { ErrorCode, RpcError } from "./jsonrpc.ts";

const id = z.object({ sessionId: z.string() });
export const RewindFileSource = z.enum(["native", "checkpoint"]);
export type RewindFileSource = z.infer<typeof RewindFileSource>;
export const DeliveryFailure = z.object({
  operation: z.enum(["worktree.preview", "worktree.create", "worktree.setup", "worktree.handoff", "worktree.discard"]),
  category: z.enum(["unavailable", "conflict", "timeout", "exit", "launch", "io"]),
  exitCode: z.number().int().nullable(),
  output: z.string().optional(),
});
export type DeliveryFailure = z.infer<typeof DeliveryFailure>;
export class DeliveryError extends RpcError {
  readonly failure: DeliveryFailure;
  constructor(message: string, failure: DeliveryFailure) {
    super(ErrorCode.Conflict, message, failure);
    this.failure = failure;
  }
}
export const PullRequestLookup = z.string().trim().regex(/^(?:[1-9]\d{0,8}|https:\/\/[^\s?#]+\/pull\/[1-9]\d{0,8}\/?(?:[?#][^\s]*)?)$/i, "Enter a pull request number or URL.");
export const HandoffBackup = z.object({ id: z.uuid(), path: z.string() });
export type HandoffBackup = z.infer<typeof HandoffBackup>;
export const DeliveryMethods = {
  "session.handoffPreview": { params: id, result: z.object({ root: z.string(), head: z.string(), sourceBranch: z.string().nullable().optional(), count: z.number(), ignoredCount: z.number(),
    changed: z.array(z.string()), ignored: z.array(z.string()), fingerprint: z.string(), cleanupBlock: z.enum(["different-volume", "other-conversation"]).nullable() }) },
  "session.handoff": { params: id.extend({ fingerprint: z.string().length(64), branch: z.string().trim().min(1), clean: z.boolean(), setup: z.string().trim().max(4096).optional() }),
    result: z.object({ cwd: z.string(), warning: z.string().optional(),
      backup: HandoffBackup.optional() }) },
  "session.handoffBackupPath": { params: id.extend({ backupId: z.uuid() }), result: z.object({ path: z.string() }) },
  "session.handoffBackupDiscard": { params: id.extend({ backupId: z.uuid() }), result: z.object({ ok: z.literal(true) }) },
  "session.rewindFilesAvailability": { params: id.extend({ turnId: z.string() }),
    result: RewindFileSource.nullable() },
  "nativeSessions.prLookup": { params: z.object({}), result: z.boolean() },
  "nativeSessions.byPr": { params: z.object({ projectId: z.string().optional(), pr: PullRequestLookup }),
    result: z.object({ matches: z.array(z.object({ harness: z.string(), ids: z.array(z.string()) })), unreadable: z.number().int().nonnegative() }) },
};
