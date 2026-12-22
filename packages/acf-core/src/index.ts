import { acknowledgeOwnChanges, activityPosition, checkAcknowledgments, checksSharedWork, sharedWorkScope } from "./acknowledgments.ts";
import { attentionOps } from "./attention.ts";
import { refreshClaimTimers } from "./claims.ts";
import { refreshFinish, refreshWorkDecisions, decisionOps } from "./decisions.ts";
import { flushDeliveries, resumeDeliveries } from "./deliveries.ts";
import { refreshIdle } from "./idle-team.ts";
import { participantOps } from "./membership.ts";
import { messagingOps } from "./messages.ts";
import { findParticipant } from "./participants.ts";
import { Store } from "./store.ts";
import { activeTurn, recordAction, turnOps, turnRecord } from "./turns.ts";
import { refuse, type Envelope, type Kernel, type KernelOptions, type Operation, type Result } from "./types.ts";
import { workOps } from "./work.ts";

export { createHost, type Host, type UserAction } from "./host.ts";
export type { Presence } from "./presence.ts";
export type { WorkspaceRequest } from "./task-workspaces.ts";
export type { ChecksState, Criterion, WorkCard, WorkKind, WorkSnapshot } from "./work-records.ts";
export type { Actor, Delivery, DeliveryItem, DeliveryMode, Envelope, JsonValue, Kernel, KernelOptions, OutboxEffect,
  Participant, Permission, Result, Role, TeamMode, TurnKind, TurnOutcome, TurnRecord } from "./types.ts";

export { checkTeamData } from "./store.ts";
export { migrations as teamMigrations } from "./migrations.ts";

/** Upgrade dormant teams without resuming delivery or starting the host. */
export function migrateTeam(file: string): void {
  new Store({ file }).db.close();
}

const operations = new Map<string, Operation>(Object.entries({
  ...participantOps, ...messagingOps, ...attentionOps, ...turnOps, ...decisionOps, ...workOps,
}));

function isArgs(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function run(store: Store, { actor, op, args }: Envelope, operation: Operation): Result {
  if (!isArgs(args)) return refuse("invalid_args", "Supply operation arguments as an object.");
  if (actor.kind === "agent") {
    const member = findParticipant(store, actor.id);
    if (!member || member.removed) return refuse("not_member", "This agent is not an active participant.");
    const active = { kind: "agent", id: actor.id, role: member.role } as const;
    if (operation.readOnly) return operation(store, active, args);
    const turn = activeTurn(store, actor.id);
    const changes = turn && store.db.prepare("SELECT total_changes() AS count");
    const before = changes?.get()?.count;
    const shared = checksSharedWork(op);
    const scope = shared && sharedWorkScope(store, op, args);
    const unread = scope && checkAcknowledgments(store, active, scope);
    if (unread) return unread;
    const beforeActivity = activityPosition(store);
    const result = operation(store, active, args);
    if (turn && result.ok && changes?.get()?.count !== before) recordAction(store, turn.id, op, result.value);
    if (result.ok) {
      acknowledgeOwnChanges(store, actor.id, beforeActivity);
      if (shared || op === "vote" || op === "messages.send") {
        store.db.prepare("DELETE FROM refused_writers WHERE agent = ?").run(actor.id);
      }
    }
    return result;
  }
  return operation(store, actor, args);
}

/** A team owns one database. Its records, effects and replayable result commit together. */
export function createKernel(options: KernelOptions): Kernel {
  const store = new Store(options, resumeDeliveries);
  return {
    turn: (agent, turnId) => turnRecord(store, agent, turnId),
    dispatch(envelope) {
      const { actor, op, key } = envelope;
      const operation = operations.get(op);
      if (!operation) return refuse("unknown_op", `Unknown operation "${op}".`);
      if (operation.readOnly) return run(store, envelope, operation);
      const result = store.transaction(() => {
        const owner = actor.kind === "agent" ? `agent:${actor.id}` : actor.kind;
        if (key !== undefined) {
          const cached = store.db.prepare("SELECT result FROM dispatch_results WHERE actor = ? AND key = ?")
            .get(owner, key) as { result: string } | undefined;
          if (cached) return JSON.parse(cached.result) as Result;
        }
        const result = run(store, envelope, operation);
        if (result.ok) {
          if (store.workChanged || store.membershipChanged) {
            refreshWorkDecisions(store);
            refreshFinish(store, store.membershipChanged);
          }
          if (store.workChanged || store.membershipChanged || store.presenceChanged) refreshClaimTimers(store);
          if (store.progressed || store.presenceChanged) refreshIdle(store, store.progressed);
          flushDeliveries(store);
        }
        if (result.ok && key !== undefined) {
          store.db.prepare("INSERT INTO dispatch_results (actor, key, result) VALUES (?, ?, ?)")
            .run(owner, key, JSON.stringify(result));
        }
        return result;
      });
      if (store.changed || store.workChanged || store.membershipChanged) {
        options.onChanged?.({ work: store.workChanged, membership: store.membershipChanged });
      }
      return result;
    },
    drainOutbox: () => store.drainOutbox(),
    ackOutbox: ids => store.ackOutbox(ids),
    close: () => store.db.close(),
  };
}
