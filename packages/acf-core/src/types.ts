import type { DecisionKind, VoteAnswer } from "@terret/acf-agent";
import type { Store } from "./store.ts";
import type { WorkCard } from "./work-records.ts";
import type { WorkspaceRequest } from "./task-workspaces.ts";

type Authority = { kind: "user" } | { kind: "host" };
export type Actor = Authority | { kind: "agent"; id: string };
export type Envelope = { actor: Actor; op: string; args: unknown; key?: string };

export type Permission = "implement" | "review" | "supervise";
export type Role = "Contributor" | "Implementor" | "Reviewer" | "Administrator" | "Supervisor";
export type Participant = { id: string; displayName: string; role: Role; permissions: Permission[]; removed: boolean };

/** Effects and successful results must round-trip through the team's database. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type Refusal = { ok: false; error: { code: string; message: string }; items?: JsonValue[] };
export type Result<T = JsonValue> = { ok: true; value: T } | Refusal;

export type DeliveryItem = {
  id: string; kind: "message" | "notice"; thread: string | null; number: number | null;
  sender: string | null; fromUser: boolean; needsReply: boolean; text: string;
  assignment?: { task: string; notice: number };
  kickoff?: string;
  reviewOffer?: number;
};
export type DeliveryMode = "wake" | "steer" | "queue";
export type Delivery = { agent: string; dispatchId: string; mode: DeliveryMode; items: DeliveryItem[]; goalId?: string | null };
export type TurnKind = "fabric" | "mixed" | "private" | "other";
export type TurnOutcome = "completed" | "interrupted" | "failed";
export type DecisionState = "open" | "approved" | "rejected" | "stale";
export type DecisionDecider = "user" | Extract<Actor, { kind: "agent" }> | null;
export type TeamMode = "normal" | "planning";

type DecisionRef = { decisionId: string };
export type OutboxPayloads = {
  deliver: Delivery;
  "approval.requested": (DecisionRef & { escalated?: true }) | WorkCard;
  "approval.withdrawn": DecisionRef;
  "work.approvalCleared": WorkCard;
  "work.acceptanceRequested": { taskId: string; requestId: string; submissionId: string; revisions: [string, ...string[]]; files: string[] };
  "work.folderAssigned": { taskId: string; agent: string };
  "team.stopDeliveries": DecisionRef;
  "team.done": DecisionRef;
  "team.reopened": DecisionRef;
  "team.modeChanged": DecisionRef & { mode: TeamMode };
  "participant.removed": { participantId: string };
  "message.posted": { thread: string; number: number; sender: Exclude<Actor, { kind: "host" }>; tagged: string[]; needsReply: boolean; kind?: "notice" };
  "decision.closed": DecisionRef & { state: Exclude<DecisionState, "open">; decidedBy: DecisionDecider; reason: string | null };
};

/** The stored kind selects the payload a host must handle before acknowledging the effect. */
export type OutboxEffect = {
  [K in keyof OutboxPayloads]: { id: string; kind: K; payload: OutboxPayloads[K]; created_at: number }
}[keyof OutboxPayloads];

export type KernelOptions = {
  file: string;
  onChanged?: (change: { work: boolean; membership: boolean }) => void;
  /** Milliseconds for recording events. Active-time timers are advanced by the host. */
  clock?: () => number;
  /** Supplies a fresh id, including after reopening the same team. */
  ids?: () => string;
  /** Resolve a file in the original sender's folder and check the team's current boundaries. */
  fileRefOrigin?: (sender: Actor, turnId?: string) => string | null;
  validateFileRef?: (path: string, origin: string | null) => boolean;
  /** The host can defer a batch during shared backoff. A presence report rechecks deferred work. */
  canDeliver?: (mode: DeliveryMode, observedKind: TurnKind | undefined) => boolean;
  /** Called only for a validated implementation. The host can defer the transaction until Git is ready. */
  prepareWorkspace?: (request: WorkspaceRequest, agent: string) => { commit: string; at: number } | undefined;
};

export type TurnRecord = { turnId: string; dispatchId: string | null; kind: TurnKind; goalId: string | null; outcome: TurnOutcome | null };

export interface Kernel {
  turn(agent: string, turnId?: string): TurnRecord | undefined;
  dispatch(envelope: Envelope): Result;
  drainOutbox(): OutboxEffect[];
  ackOutbox(ids: readonly string[]): void;
  close(): void;
}

/** Dispatch resolves an agent's current role from the team roster. */
export type ActiveActor = Authority | { kind: "agent"; id: string; role: Role };
export type Operation = ((store: Store, actor: ActiveActor, args: Record<string, unknown>) => Result) & { readOnly?: true };

/** A read that enforces current visibility must run even when its host retries with the same key. */
export function query(operation: Operation): Operation {
  return Object.assign(operation, { readOnly: true as const });
}

export function refuse(code: string, message: string): Refusal {
  return { ok: false, error: { code, message } };
}
