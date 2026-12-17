import type { Item } from "@terret/protocol";
import type { ServerNotification } from "./generated/protocol.ts";

type Notice = Extract<Item, { kind: "notice" }>;

export function approvedGuardianWarning(message: string): boolean {
  return /^Automatic approval review approved \(risk: (?:low|medium|high|critical), authorization: (?:unknown|low|medium|high)\): [\s\S]+$/.test(message);
}

function notice(id: string, turnId: string | null, text: string, level: Notice["level"] = "info"): Notice {
  return { kind: "notice", level, id, turnId, text, status: "completed", startedAt: null, completedAt: Date.now() };
}

export function terminatedNotice(processId: string, turnId: string | null): Notice {
  return notice("terminal-terminated-" + processId, turnId, `Background terminal ${processId} was terminated.`);
}

/** Only a denied review or a hook that actually stopped work needs a transcript row. */
export function runtimeNotice(n: ServerNotification, turnId: string | null): Notice | undefined {
  switch (n.method) {
    case "hook/completed": {
      const { run } = n.params;
      // A denying PreToolUse hook reports `blocked`, with its reason as a `feedback` entry.
      const halted = run.status === "stopped" || run.status === "blocked";
      const reason = run.entries.filter(entry => entry.kind === "stop" || halted && entry.kind === "feedback")
        .map(entry => entry.text.trim()).filter(Boolean).join("\n");
      if (!reason && !halted) return;
      const detail = reason || run.statusMessage?.trim();
      return notice("hook-" + run.id, turnId, detail ? `Hook stopped work: ${detail}` : "Hook stopped work.", "warning");
    }
    case "item/autoApprovalReview/completed": {
      const { reviewId, review } = n.params;
      if (review.status !== "denied") return;
      const reason = review.rationale?.trim();
      return notice("review-" + reviewId, turnId, reason ? `Auto-review blocked the action: ${reason}` : "Auto-review blocked the action.");
    }
    case "item/commandExecution/terminalInteraction": {
      const { itemId, processId, stdin } = n.params;
      // Empty stdin polls a process. Never echo sent input, which can contain secrets.
      let text = `Waiting on background terminal ${processId}.`;
      if (stdin === "\u0003") text = `Sent an interrupt to background terminal ${processId}.`;
      else if (stdin) text = `Sent input to background terminal ${processId}.`;
      return notice(`terminal-interaction-${itemId}-${processId}`, turnId, text);
    }
  }
}
