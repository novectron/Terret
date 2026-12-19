import type { DispatchOptions, HarnessSession } from "@terret/harness-api";
import type { Presence, SessionEvent, TurnKind, UserInput } from "@terret/protocol";
import type { TurnQueueRow } from "@terret/store";

export type Host = {
  teamEnabled: (sessionId: string, fabricWake?: boolean) => boolean;
  canSteer: (sessionId: string) => boolean;
  queueChanged: (sessionId: string, failure?: { id: string; detail: string }) => void;
  presence: (sessionId: string) => Presence;
  live: (sessionId: string) => Promise<HarnessSession>;
  soloSend: (sessionId: string, send: (live: HarnessSession) => Promise<{ turnId: string | null }>) => Promise<{ turnId: string | null }>;
  reserveChildTurn: (sessionId: string) => boolean;
  supersedeChildTurn: (sessionId: string, turnId: string) => void;
  startNativeTurn: <T>(row: TurnQueueRow, live: HarnessSession, start: (beforeDispatch: NonNullable<DispatchOptions["beforeDispatch"]>) => Promise<T>) => Promise<T>;
  configured: (sessionId: string, live: HarnessSession) => boolean;
  beforeStart: (sessionId: string, clientMessageId: string) => Promise<void>;
  error: (sessionId: string, err: unknown, background?: boolean, deliveryId?: string) => void;
  heldChanged: (sessionId: string) => void;
  prepareInput?(id: string, input: UserInput): UserInput;
  input(row: TurnQueueRow): UserInput | null;
  steered(id: string, turnId: string, dispatchId: string): void;
};

export type TurnEvent = Extract<SessionEvent, { type: "turn.started" | "turn.kind" | "turn.completed" }>;
export type Active = { turnId: string | null; kind?: TurnKind; echoed?: string[]; reinterrupted?: boolean; classified?: boolean; soloItemId?: string };
/** Work serializes sends, while events can arrive during any RPC. Compare the
 * reservation by identity before clearing it. The ready counter protects wakeups
 * during a busy response. An interrupt tracks echoes that race its receipt. */
export type Lane = {
  work: Promise<void>;
  active: Active | null;
  working: boolean;
  blocked: boolean;
  busy: boolean;
  retired?: boolean;
  recoveryHeld?: boolean | "sign-in";
  readyCount: number;
  survivors: Set<string>;
  interruptItem?: string;
  soloInterruptedTurn?: string;
  starting?: TurnEvent[];
  // The solo message being handed to the CLI now. It is no longer waiting, so the queue list leaves it out.
  sending?: string;
  soloDispatch?: Promise<{ turnId: string | null } | void>;
  soloStop?: Promise<void>;
  endedDuringInterrupt?: Set<Set<string>>;
};
