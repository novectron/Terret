import type { TerretClient } from "@terret/client-sdk";
import { ErrorCode, RpcError, type TeamRequest } from "@terret/protocol";

export const inlineFileLimit = 6;

/** About 42 monospace columns fit the panel. Count wrapping so a long one-liner also opens in chat. */
export function fitsInlineCommand(command: string): boolean {
  const lines = command.split(/\r\n|[\r\n\u2028\u2029]/);
  return !!command.trim() && lines.reduce((count, line) => count + Math.max(1, Math.ceil(line.length / 42)), 0) <= 6;
}

export function canDenyInline(request: TeamRequest): boolean {
  if (request.kind === "summary" || !request.allowDeny || request.defaultToNo || request.outsideFolders || request.asksAccess || request.mainCopy) return false;
  switch (request.kind) {
    case "command": return fitsInlineCommand(request.command);
    // As with commands, more than a screenful of files belongs in the chat's full view.
    case "file_change": return request.changes.length > 0 && request.changes.length <= inlineFileLimit;
    case "tool": return !request.hasDetails;
    default: return false;
  }
}

export function canAnswerInline(request: TeamRequest): boolean {
  // The team summary lists paths. Only the member's chat has the proposed diff.
  return request.kind !== "file_change" && canDenyInline(request);
}

/** Why a request has to be answered in chat, in a few words the person can act on. */
export function chatReason(request: TeamRequest): string | null {
  if (request.kind === "summary" || canAnswerInline(request)) return null;
  if (request.outsideFolders) return "Touches files outside the project.";
  if (request.defaultToNo) return "Flagged as risky by the agent's tool.";
  if (request.asksAccess) return "Asks for more access.";
  if (request.mainCopy) return "Changes the main copy, outside its task folder.";
  switch (request.kind) {
    case "command": return !request.allowDeny ? "Needs more than Allow or Deny." : request.command.trim() ? "Long command: read it in full in chat." : "No command to show here.";
    case "permissions": return "Asks for more access.";
    case "question": return "Asks you a question.";
    case "mcp_elicitation": return "Asks you to fill in a form.";
    case "plan_approval": return "Asks you to approve a plan.";
    case "file_change": return request.changes.length > inlineFileLimit ? "Many files: review them in chat." : null;
    case "tool": return request.allowDeny ? "Review the tool details in chat." : "Needs more than Allow or Deny.";
    default: return null;
  }
}

export async function answerRequest(client: Pick<TerretClient, "request">, sessionId: string, requestId: string, decision: "allow" | "deny") {
  try {
    await client.request("session.respond", { sessionId, requestId, response: { kind: "approval_choice", id: decision } });
    return decision === "allow" ? "Allowed once" : "Denied";
  } catch (err) {
    if (err instanceof RpcError && err.code === ErrorCode.RequestNotPending) return "Already answered";
    throw err;
  }
}
