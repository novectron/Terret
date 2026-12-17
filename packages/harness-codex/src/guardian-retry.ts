import type { Item } from "@terret/protocol";
import type { CodexRpc } from "./rpc.ts";
import { createHash } from "node:crypto";
import type { JsonValue, ItemGuardianApprovalReviewCompletedNotification } from "./generated/protocol.ts";

/** Convert the server's public event into the core event expected by /approve. */
export function guardianDenial(event: ItemGuardianApprovalReviewCompletedNotification) {
  if (event.review?.status !== "denied" || event.decisionSource !== "agent" || !event.reviewId || !event.action) return;
  const action = event.action;
  let canonical: JsonValue;
  let command: string | undefined;
  let files: string[] | undefined;
  switch (action.type) {
    case "command":
    case "execve":
      if (!action.cwd || (action.type === "command" ? !action.command : !action.program || !Array.isArray(action.argv))) return;
      command = action.type === "command" ? action.command : JSON.stringify([action.program, ...action.argv]);
      canonical = { ...action, source: action.source === "unifiedExec" ? "unified_exec" : action.source };
      break;
    case "applyPatch":
      if (!action.cwd || !action.files?.length) return;
      files = action.files;
      canonical = { ...action, type: "apply_patch" };
      break;
    default:
      // These payloads do not carry the canonical action required to replay them safely.
      return;
  }
  const payload: JsonValue = {
    id: event.reviewId, target_item_id: event.targetItemId, turn_id: event.turnId,
    started_at_ms: event.startedAtMs, completed_at_ms: event.completedAtMs,
    status: "denied", risk_level: event.review.riskLevel, user_authorization: event.review.userAuthorization,
    rationale: event.review.rationale, decision_source: event.decisionSource, action: canonical,
  };
  const actionId = createHash("sha256").update(JSON.stringify([event.threadId, event.reviewId, canonical])).digest("hex");
  return { reviewId: event.reviewId, payload, details: { actionId, state: "available" as const, cwd: action.cwd, command, files } };
}

export class GuardianRetries {
  private readonly denials = new Map<string, ReturnType<typeof guardianDenial> | null>();
  private readonly seenReviews = new Map<string, string>();

  clear() {
    this.denials.clear();
    this.seenReviews.clear();
  }

  decorate(params: Parameters<typeof guardianDenial>[0], notice: Extract<Item, { kind: "notice" }>) {
    const event = guardianDenial(params);
    if (!event) return true;
    const { actionId } = event.details;
    if (this.seenReviews.has(event.reviewId)) return false;
    if (this.denials.size >= 32) {
      const oldest = this.denials.keys().next().value!;
      const old = this.denials.get(oldest);
      this.denials.delete(oldest);
      if (old) this.seenReviews.delete(old.reviewId);
    }
    this.seenReviews.set(event.reviewId, actionId);
    this.denials.set(actionId, event);
    notice.guardianRetry = event.details;
    return true;
  }

  async retry(rpc: CodexRpc, threadId: string, actionId: string, consume?: () => void) {
    const event = this.denials.get(actionId);
    if (!event || rpc.closed)
      throw new Error("This Codex review is no longer available to retry.");
    consume?.();
    this.denials.set(actionId, null);
    await rpc.call("thread/approveGuardianDeniedAction", { threadId, event: event.payload });
  }
}
