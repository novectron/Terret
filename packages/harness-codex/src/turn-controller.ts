import { BusyError, jobChanged, type PushedInput } from "@terret/harness-api";
import type { CodexConnection } from "./connection.ts";
import type { ServerNotification, Turn, TurnStartResponse } from "./generated/protocol.ts";
import type { TeamInputs } from "./team-inputs.ts";

type DispatchReceipt = { turn: Turn; current: boolean } | { sent: boolean; error: unknown };

export type PreparedTurn = {
  send: () => Promise<TurnStartResponse>;
  settle: (receipt: DispatchReceipt) => void;
};

type DeferredFrame = ServerNotification | ((accepted: boolean) => void);

type Start = {
  clientId: string;
  dispatched: boolean;
  response?: Promise<TurnStartResponse>;
  frames?: DeferredFrame[];
};

type Stop = {
  byUser: boolean;
  acknowledged: (() => void)[];
  done: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
  sent: boolean;
};

function stopIntent(byUser: boolean): Stop {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const done = new Promise<void>((accept, refuse) => { resolve = accept; reject = refuse; });
  return { byUser, acknowledged: [], done, resolve, reject, sent: false };
}

type Run = {
  id?: string;
  start?: Start;
  review?: { startedId?: string };
  stop?: Stop;
  replaying?: boolean;
};

/** Owns the local reservation from admission through the native receipt and final notification. */
export class TurnController {
  private active?: Run;
  private revision = 0;

  private readonly host: {
    thread: () => { connection?: CodexConnection; threadId: string; stopTerminals: (turnId: string) => Promise<void> | undefined };
    team: () => TeamInputs | undefined;
    notify: (frame: ServerNotification) => void;
    ready: (id: string) => void;
    changed: () => void;
    warn: (message: string, error: unknown) => void;
  };

  constructor(host: TurnController["host"]) {
    this.host = host;
  }

  get busy() { return !!this.active; }
  get id() { return this.active?.id ?? null; }
  get pendingReceipt() { return this.active?.id ? undefined : this.active?.start?.response; }

  async start(clientId: string, kind: PushedInput["kind"], review: boolean,
    prepare: () => Promise<PreparedTurn>) {
    const team = this.host.team();
    if (this.active || team?.busy) throw new BusyError();
    const start: Start = { clientId, dispatched: false };
    const run: Run = { start, ...(review && { review: {} }) };
    const revision = ++this.revision;
    this.active = run;
    this.host.changed();
    let prepared: PreparedTurn | undefined;
    let response: TurnStartResponse;
    try {
      start.response = prepare().then(dispatch => {
        prepared = dispatch;
        if (this.active !== run) throw new BusyError();
        start.dispatched = true;
        if (review) start.frames = [];
        team?.expected.set(clientId, { kind, dispatch: true });
        return dispatch.send();
      });
      response = await start.response;
    } catch (error) {
      prepared?.settle({ sent: start.dispatched, error });
      team?.expected.delete(clientId);
      if (this.active === run && !run.id) {
        this.active = undefined;
        run.stop?.resolve();
        this.host.changed();
      }
      this.finishStart(run, start, revision, false);
      throw error;
    }
    const { turn } = response;
    try {
      const pending = team?.expected.get(clientId);
      if (pending) pending.turnId = turn.id;
      const current = revision === this.revision;
      if (this.active === run) {
        run.id ??= turn.id;
        this.host.ready(run.id);
      }
      prepared!.settle({ turn, current });
      return turn.id;
    } finally {
      this.finishStart(run, start, revision, true);
    }
  }

  private finishStart(run: Run, start: Start, revision: number, accepted: boolean) {
    run.start = undefined;
    const current = revision === this.revision;
    const frames = start.frames ?? [];
    if (accepted && current && run.review) {
      const started = frames.find(frame => typeof frame !== "function" && frame.method === "turn/started");
      if (started?.method === "turn/started") run.review.startedId = started.params.turn.id;
    }
    run.replaying = true;
    try {
      for (const frame of frames) {
        if (typeof frame === "function") frame(accepted && current);
        else if (current) this.host.notify(frame);
      }
    } finally {
      run.replaying = false;
      this.flushStop(run);
    }
  }

  defer(frame: ServerNotification) {
    const frames = this.active?.start?.frames;
    if (!frames) return false;
    frames.push(frame);
    return true;
  }

  translate(id: string | null, run = this.active) {
    return run?.review && id === run.review.startedId ? run.id ?? id : id;
  }

  routeRequest<T>(id: string | null, open: (turnId: string | null) => Promise<T>): Promise<T> {
    const run = this.active;
    const frames = run?.start?.frames;
    if (!run?.review || !frames || !id) return open(this.translate(id));
    return new Promise<T>((resolve, reject) => frames.push(accepted => {
      if (!accepted) return reject(new Error("Codex did not confirm the review turn."));
      try { resolve(open(this.translate(id, run))); }
      catch (error) { reject(error); }
    }));
  }

  started(turn: Turn) {
    const previous = this.active;
    const local = !!(previous?.start?.dispatched || previous?.id);
    let run = previous;
    if (!run || !local || (!run.review && run.id && run.id !== turn.id)) {
      if (!previous?.stop?.sent) previous?.stop?.resolve();
      this.active = run = {};
      this.revision++;
    }
    if (run.review) run.review.startedId = turn.id;
    run.id ??= turn.id;
    this.host.ready(run.id);
    return { turn: run.id === turn.id ? turn : { ...turn, id: run.id }, local };
  }

  startedPublished() {
    if (this.active) this.flushStop(this.active);
  }

  completed(frame: Extract<ServerNotification, { method: "turn/completed" }>) {
    const native = frame.params.turn;
    const id = this.translate(native.id) ?? native.id;
    const turn = id === native.id ? native : { ...native, id };
    const run = this.active;
    const team = this.host.team();
    const start = run?.start;
    const couldMatch = !run?.id || run.id === id;
    const waitingForEcho = start?.dispatched && team?.expected.has(start.clientId);
    const echoed = couldMatch && waitingForEcho && turn.items.some(item => item.type === "userMessage" && item.clientId === start.clientId);
    // The reply supplies the native ID and may carry a team input missing from the completion.
    if (run && couldMatch && start?.dispatched && !echoed && (!run.id || waitingForEcho)) {
      (start.frames ??= []).push(frame);
      return;
    }
    if (!start?.dispatched || couldMatch) team?.observeTurn(turn);
    const active = !!run && (run.id === id || (!run.id && !!echoed));
    const stoppedByUser = active && !!run.stop?.sent && run.stop.byUser;
    if (active) {
      this.active = undefined;
      if (!run.stop?.sent) run.stop?.resolve();
    }
    return { turn, active, stoppedByUser };
  }

  interrupt(byUser: boolean, expectedId?: string, onAcknowledged?: () => void) {
    const run = this.active;
    const { connection } = this.host.thread();
    if (expectedId && (run?.id !== expectedId || !connection || connection.rpc.closed))
      throw jobChanged();
    if (!run || !connection || connection.rpc.closed) return;
    const stop = run.stop ??= stopIntent(byUser);
    stop.byUser ||= byUser;
    if (onAcknowledged) stop.acknowledged.push(onAcknowledged);
    const team = this.host.team();
    this.flushStop(run);
    if (team) return team.interrupt(stop.done);
    if (stop.sent) return stop.done;
    void stop.done.catch(error => this.host.warn("codex interrupt failed", error));
  }

  private flushStop(run: Run) {
    const stop = run.stop;
    if (this.active !== run || !run.id || !stop || stop.sent || run.replaying || run.start?.frames) return;
    const { connection, threadId, stopTerminals } = this.host.thread();
    if (!connection) return;
    stop.sent = true;
    this.stopNative(connection, threadId, run.id, run, stop, stopTerminals).then(stop.resolve, stop.reject);
  }

  private async stopNative({ rpc }: CodexConnection, threadId: string, turnId: string, run: Run, stop: Stop, stopTerminals: (turnId: string) => Promise<void> | undefined) {
    try { await rpc.call("turn/interrupt", { threadId, turnId }); }
    catch (error) {
      run.stop = undefined;
      throw error;
    }
    for (const acknowledged of stop.acknowledged) acknowledged();
    // Ending a turn leaves its shell processes running. Stop only commands from this turn.
    await stopTerminals(turnId);
  }

  reset() {
    const run = this.active;
    this.active = undefined;
    this.revision++;
    if (!run?.stop?.sent) run?.stop?.resolve();
    return run?.id;
  }
}
