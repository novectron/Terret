import type { TurnRecord } from "@terret/acf-core";
import type { SessionEvent, TurnKind } from "@terret/protocol";
import type { Repos } from "@terret/store";
import type { LiveTeam } from "./live-team.ts";

type TurnEvent = Extract<SessionEvent, { type: "turn.started" | "turn.completed" | "turn.kind" }>;

// The adapter's TurnLedger already classified the native receipts.
export function isTeamTurn(kind: TurnKind | undefined): boolean {
  return kind === "fabric" || kind === "mixed";
}

export type ToolCallOptions = { turnId?: string; key?: string; turnThreads?: readonly string[]; threadlessStart?: boolean };

export class TeamTurns {
  private readonly repos: Repos;

  constructor(repos: Repos) {
    this.repos = repos;
  }

  source(team: LiveTeam, id: string, dispatchId: string | null): TurnRecord | undefined {
    let source: TurnRecord | undefined;
    while (dispatchId) {
      const resumeOf = this.repos.queue.getQueueItem(dispatchId)?.resumeOf;
      if (!resumeOf) break;
      source = team.kernel.turn(id, resumeOf);
      dispatchId = source?.dispatchId ?? null;
    }
    return source;
  }

  options(team: LiveTeam, id: string, invocationId?: string): ToolCallOptions {
    const turn = team.kernel.turn(id);
    const key = invocationId ? `call/${invocationId}` : undefined;
    if (!turn) return key ? { key } : {};
    const dispatch = turn.dispatchId ?? this.repos.queue.activeQueueItemForTurn(id, turn.turnId)?.id ?? null;
    const source = this.source(team, id, dispatch);
    const kind = source?.kind ?? turn.kind;
    const starts = isTeamTurn(kind) ? this.repos.teamDeliveries.starts(id, source?.dispatchId ?? dispatch) : [];
    return { turnId: turn.turnId, ...(key && { key }), turnThreads: starts.flatMap(i => i.thread ? [i.thread] : []),
      threadlessStart: starts.some(i => i.thread === null) };
  }

  event(id: string, team: LiveTeam, event: TurnEvent, currentGoal: string | null, recovery?: "limit"): void {
    const { host, kernel } = team;
    const { turnId } = event;
    const dispatch = event.dispatchId ? this.repos.queue.queueItemForMessage(id, event.dispatchId) : undefined;
    const dispatchId = dispatch?.id ?? null;
    const source = this.source(team, id, dispatchId);
    const dispatchGoal = dispatch && this.repos.teamDeliveries.goalForDispatch(dispatch.id);
    const goalId = source ? source.goalId : dispatchGoal;
    const items = this.repos.teamDeliveries.starts(id, dispatchId).map(item => item.id);
    if (event.type === "turn.kind") {
      host.turnKind(id, turnId, event.kind, dispatchId, goalId, items);
      return;
    }
    const kind = event.kind ?? "other";
    const active = kernel.turn(id);
    if (event.type === "turn.started" && active && active.turnId !== turnId) this.interruptOrphan(id, team);

    if (event.type === "turn.started" || kernel.turn(id, turnId) === undefined) {
      this.repos.checkpoints.recordTeamTurn(id, turnId);
      host.turnStarted(id, turnId, dispatchId, kind, goalId === undefined ? currentGoal : goalId, items);
    }
    if (event.type === "turn.completed") {
      host.turnEnded(id, turnId, event.outcome, kind, isTeamTurn(kind) ? items : [], recovery, dispatchId, goalId);
    }
  }

  interruptOrphan(id: string, team: LiveTeam, recovery?: "restart"): void {
    const turn = team.kernel.turn(id);
    if (!turn) return;
    const starts = isTeamTurn(turn.kind) ? this.repos.teamDeliveries.starts(id, turn.dispatchId) : [];
    team.host.turnEnded(id, turn.turnId, "interrupted", turn.kind, starts.map(i => i.id), recovery);
  }

  discard(id: string, team: LiveTeam, turns: readonly string[] | "all"): void {
    if (turns !== "all" && !turns.length) return;
    this.repos.checkpoints.discardTeamTurns(id, turns);
    team.host.turnDiscarded(id, turns);
  }
}
