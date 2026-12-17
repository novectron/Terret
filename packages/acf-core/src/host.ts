import type { DecisionKind } from "@terret/acf-agent";
import type { Presence } from "./presence.ts";
import type { ChecksState, Criterion, WorkKind } from "./work-records.ts";
import { refuse, type JsonValue, type Kernel, type Result, type TurnKind, type TurnOutcome } from "./types.ts";

export type UserAction =
  | { type: "post"; thread: string; text: string; refs?: readonly string[]; needsReply?: boolean }
  | { type: "raise"; kind: DecisionKind; body: JsonValue }
  | { type: "rule"; id: string; approve: boolean; reason?: string; goalText?: string }
  | { type: "assign"; kind: WorkKind; id: string; agent: string | null; expectedOwner: string | null }
  | { type: "reopen"; id: string }
  | { type: "dismiss"; id: string; reason: string }
  | { type: "acceptAnyway"; id: string; submissionId: string; tree: string }
  | { type: "claimReview" | "releaseReview"; id: string }
  | { type: "waitForAgent"; id: string; submissionId: string }
  | { type: "submitReview"; id: string; criteria: Criterion[]; checksState?: ChecksState };

/** A host binds identities and reports observations. */
export function createHost(kernel: Pick<Kernel, "dispatch">) {
  const report = (op: string, args: object, key?: string) => kernel.dispatch({ actor: { kind: "host" }, op, args, key });
  const asUser = (op: string, args: object) => kernel.dispatch({ actor: { kind: "user" }, op, args });
  /** Background work is the member's subagents still running after its turn. */
  const setPresence = (agent: string, state: Presence, background = false) => report("host.setPresence", { agent, state, background });

  return {
    setPresence,
    acceptanceChecked(taskId: string, requestId: string, snapshot: { revisionId: string; reviewedTree: string; tree: string }) {
      return report("host.acceptanceChecked", { taskId, requestId, ...snapshot });
    },
    turnStarted(agent: string, turnId: string, dispatchId: string | null, kind: TurnKind, goalId?: string | null, items?: readonly string[]) {
      return report("host.turnStarted", { agent, turnId, dispatchId, kind, goalId, items });
    },
    turnKind(agent: string, turnId: string, kind: TurnKind, dispatchId: string | null, goalId?: string | null, items?: readonly string[]) {
      return report("host.turnKind", { agent, turnId, kind, dispatchId, goalId, items });
    },
    turnEnded(agent: string, turnId: string, outcome: TurnOutcome, kind: TurnKind, startedWith: readonly string[], recovery?: "restart" | "limit", dispatchId?: string | null, goalId?: string | null) {
      return report("host.turnEnded", { agent, turnId, outcome, kind, startedWith, recovery, dispatchId, goalId });
    },
    turnDiscarded(agent: string, turnIds: readonly string[] | "all") {
      return report("host.turnDiscarded", { agent, turnIds });
    },
    advance(ms: number, key?: string) {
      return report("host.advance", { ms }, key);
    },
    userAction(action: UserAction): Result {
      const { type, ...args } = action;
      switch (type) {
        case "post": return asUser("messages.send", args);
        case "raise": return asUser("raise", args);
        case "rule": return asUser("decisions.rule", args);
        case "assign": return asUser("raise", { kind: "assign", body: args });
        case "reopen": return asUser("tasks.reopen", args);
        case "dismiss": return asUser("raise", { kind: "dismiss_task", body: { task: action.id, reason: action.reason } });
        case "acceptAnyway": return asUser("work.acceptAnyway", args);
        case "claimReview": return asUser("claim", { kind: "review", ...args });
        case "waitForAgent": return asUser("work.waitForAgent", args);
        case "releaseReview": return asUser("release", { kind: "review", ...args });
        case "submitReview": return asUser("submit", { kind: "review", ...args });
        default: return refuse("invalid_args", "Choose a supported user action.");
      }
    },
  };
}

export type Host = ReturnType<typeof createHost>;
