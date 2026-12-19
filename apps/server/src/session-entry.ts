import type { SessionCore } from "./session-core.ts";
import type { Harness, HarnessSession } from "@terret/harness-api";
import { SessionSettings, type DocumentUsage, type ContextReading, type Item, type Presence, type SessionSummary, type SessionView } from "@terret/protocol";
import type { NativeSessionState } from "./history-reconcile.ts";
import type { indexTurns, LoadedHistory } from "./session-pages.ts";
import type { PlanHandoff } from "./session-plan.ts";

// Transient CLI status and picker contents are rediscovered on resume.
const launchSettings = SessionSettings.omit({ appliedModel: true, effortInfo: true });
export function storedLaunchSettings(adapter: Harness | undefined, value: unknown) {
  const settings = launchSettings.parse(value);
  for (const [key, option] of Object.entries(adapter?.sessionOptions ?? {})) {
    if (option.persistence === "native" && settings.adapterOptions) delete settings.adapterOptions[key];
    for (const field of option.transient ?? []) Reflect.deleteProperty(settings, field);
  }
  if (settings.adapterOptions && !Object.keys(settings.adapterOptions).length) delete settings.adapterOptions;
  return settings;
}

export type StoredSummary = Omit<SessionSummary, "runningSubagents" | "busy" | "presence" | "pendingRequests" | "teamMember" | "team">;
export type SummaryPatch = Partial<Omit<StoredSummary, "id" | "harness" | "createdAt">>;

export function sessionStatus(entry: Entry) {
  return entry.view?.status ?? entry.summary.status;
}

export function requestCount(entry: Entry) {
  return entry.view?.requests.length ?? 0;
}

/** A session the server knows about; its adapter is attached only while live. */
export type Entry = NativeSessionState & {
  summary: StoredSummary;
  dispatch: {
    starting?: number;
    sends?: Set<Promise<unknown>>;
    stoppedTurn?: string;
    idleWaiters?: Set<() => void>;
  };
  transcript: {
    revision?: number;
    documents?: { revision: number; usage: DocumentUsage; prompts: Set<string>; items: readonly Item[] };
    turns?: ReturnType<typeof indexTurns>;
    finishedChildren?: Set<string>;
    finishedTurns?: Set<string>;
    reportedStop?: string;
    rewoundTurns?: Set<string>;
    context?: ContextReading;
    contextGeneration?: number;
    compactions?: Set<string>;
    nativeTitleFor?: string | null;
    titleRequestedFor?: string;
  };
  reported: {
    team?: Presence;
    queue?: Presence;
    background?: boolean;
  };
  launched: {
    team?: boolean;
    tools?: boolean;
    integrations?: boolean;
    folder?: string;
    mcp?: Map<string, boolean>;
    httpTools?: boolean;
  };
  view: SessionView | null;
  /** Available before the first live catalog so tool registration needs no extra CLI probe. */
  toolCatalog?: SessionView["catalog"];
  seq: number;
  live: HarnessSession | null;
  starting: Promise<HarnessSession> | null;
  subscribers: Map<string, LoadedHistory | symbol>;
  coreTextSource: string | null;
  suggestionPrompt?: { id: string; at: number };
  settingsRestartQueued?: boolean;
  foldersVersion?: string;
  planHandoff?: PlanHandoff;
  joining?: boolean;
  historyAction?: "fork" | "rewind" | "commit";
  resetTimer?: NodeJS.Timeout;
  offlineWork?: Promise<unknown>;
};

/** A later completion or probe must not restore an acknowledged badge for this turn. */
export function recordStop(entry: Entry, turnId: string, cause: NonNullable<SessionSummary["stopCause"]>) {
  if (entry.goingOffline || entry.dispatch.stoppedTurn === turnId || entry.transcript.reportedStop === turnId) return false;
  entry.transcript.reportedStop = turnId;
  entry.summary.stopCause = cause;
  return true;
}

export function countRunningSubagents(view: SessionView | null) {
  return view?.children.filter(c => c.subagent && !c.detached && c.status === "in_progress").length ?? 0;
}

export async function trackDelivery<T>(core: SessionCore, job: Promise<T>): Promise<T> {
  core.deliveryJobs.add(job);
  core.onActivity();
  try { return await job; }
  finally {
    core.deliveryJobs.delete(job);
    core.onActivity();
  }
}
