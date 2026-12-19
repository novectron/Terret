import { randomUUID } from "node:crypto";
import { BusyError, type HarnessSession } from "@terret/harness-api";
import { ErrorCode, RpcError, type Item, type Presence, type ResultOf, type SessionEvent, type UserInput } from "@terret/protocol";
import type { Repos, TurnQueueRow } from "@terret/store";

import { recoverQueue, recoverSession } from "./turn-queue-restart-recovery.ts";
import { bindTurnReceipt, currentGeneration, recordTurnReceipt, stampInput } from "./turn-queue-receipts.ts";
import { sendNative } from "./turn-queue-native.ts";
import type { Active, Host, Lane, TurnEvent } from "./turn-queue-state.ts";

export type Delivery = Pick<TurnQueueRow, "origin" | "input"> & {
  mode?: TurnQueueRow["mode"];
  operation?: TurnQueueRow["operation"];
  compactInstructions?: string;
  clientMessageId?: string;
  limitDeferred?: boolean;
  resumeOf?: string;
  scheduled?: boolean;
  delegated?: boolean;
  recorded?: (id: string) => void;
  /** Trusted display name for a delivery from a single agent. */
  sender?: string;
};

const unavailable = (presence: Presence) => presence === "blocked" || presence === "offline";

/** SQLite owns the backlog. Only the live adapter's availability and interrupt receipts are local. */
export class TurnQueue {
  private readonly repos: Repos;
  private readonly host: Host;
  private readonly lanes = new Map<string, Lane>();
  private stopped = false;
  private recovering = false;

  private readonly dataDir: string;

  constructor(repos: Repos, host: Host, dataDir: string) {
    this.dataDir = dataDir;
    this.repos = repos;
    this.host = host;
  }

  /** Team startup can replay an outbox effect before harness probes finish. */
  waitForRecovery(): void { this.recovering = true; }

  recover(soloSignIn: ReadonlyMap<string, boolean> = new Map(), markers: ReadonlyMap<string, string> = new Map(),
    unreadable: ReadonlySet<string> = new Set()): void {
    const queued = recoverQueue(this.repos, this.host.teamEnabled.bind(this.host), this.record.bind(this), soloSignIn, markers, unreadable);
    this.recovering = false;
    for (const id of queued) {
      if (!this.host.teamEnabled(id)) {
        const signedIn = soloSignIn.get(id);
        this.lane(id).recoveryHeld = unreadable.has(id) || signedIn === false ? "sign-in" : !signedIn;
      }
      // Deferred inputs can still run when their usage limit resets.
      this.wake(id);
    }
  }

  /** Only callers that have checked native history can release an interrupted turn. */
  retryRecovery(sessionId: string, turnId: string | undefined, signedIn: boolean | undefined): void {
    recoverSession(this.repos, this.host.teamEnabled.bind(this.host), this.record.bind(this), sessionId, turnId, signedIn);
    this.lane(sessionId).recoveryHeld = signedIn === false ? "sign-in" : !signedIn;
    this.host.queueChanged(sessionId);
    this.wake(sessionId);
  }

  isSending(sessionId: string) {
    return !!this.lanes.get(sessionId)?.sending;
  }

  /** An adapter can be starting a turn before the transcript has its turn.started event. */
  hasReservedTurn(sessionId: string): boolean {
    const lane = this.lanes.get(sessionId);
    return !!lane && !lane.retired && !!(lane.active || lane.starting);
  }

  activeTurnId(sessionId: string): string | null {
    const lane = this.lanes.get(sessionId);
    return lane && !lane.retired ? lane.active?.turnId ?? null : null;
  }

  tracks(sessionId: string): boolean {
    const lane = this.lanes.get(sessionId);
    return !!lane && !lane.retired;
  }
  isStoppingSolo(sessionId: string): boolean {
    const lane = this.lanes.get(sessionId);
    return !!lane && !lane.retired && !!lane.soloStop;
  }
  confirmSignIn(sessionId: string): void {
    const lane = this.lanes.get(sessionId);
    if (!lane || lane.retired || lane.recoveryHeld !== "sign-in") return;
    lane.recoveryHeld = true;
    this.host.queueChanged(sessionId);
    this.wake(sessionId);
  }

  hasHeldSoloMessages(sessionId: string): boolean {
    const lane = this.lanes.get(sessionId);
    const hold = lane && !lane.retired ? lane.recoveryHeld : undefined;
    return !!hold && this.repos.queue.hasHeldSoloMessages(sessionId, hold === "sign-in");
  }

  retire(sessionId: string): void {
    const lane = this.lanes.get(sessionId);
    if (!lane || lane.retired) return;
    lane.retired = true;
    void lane.work.finally(() => {
      if (this.lanes.get(sessionId) === lane) this.lanes.delete(sessionId);
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.all([...this.lanes.values()].map(lane => lane.work));
  }

  async enqueue(sessionId: string, delivery: Delivery, scheduledCheck?: () => string | undefined): Promise<{ turnId: string | null; skipped?: string }> {
    if (delivery.mode === "interrupt-and-send" && delivery.origin !== "private")
      throw new RpcError(ErrorCode.InvalidParams, "Only private messages can interrupt and send");
    const lane = this.lane(sessionId);
    if (scheduledCheck) {
      // Scheduled prompts require an immediate claim. A skipped run must not become a future send.
      const unavailable = () => scheduledCheck() ?? (this.stopped || this.recovering || lane.blocked || lane.busy ||
        lane.soloStop || lane.active || lane.working || lane.survivors.size ? "The chat is busy." : undefined);
      const skipped = unavailable();
      if (skipped) return { turnId: null, skipped };
      const id = this.repos.transaction(() => this.host.reserveChildTurn(sessionId) && this.record(sessionId, delivery, "dispatched"));
      if (!id) return { turnId: null, skipped: "The parent has reached its running-child limit." };
      const row = this.repos.queue.getQueueItem(id)!;
      const sending = lane.work.then(() => this.sendScheduled(lane, row, unavailable));
      lane.work = sending.then(() => {}, () => {});
      return { turnId: null, skipped: await sending };
    }
    if (this.stopped) throw new RpcError(ErrorCode.Conflict, "The session is closing");
    const team = this.host.teamEnabled(sessionId, delivery.origin === "fabric");
    if ((!team && delivery.origin === "fabric") || (team && this.repos.sessions.getSession(sessionId)?.archived))
      throw new RpcError(ErrorCode.Conflict, "The team queue is unavailable for this session");
    if (!team && delivery.operation !== "compact") lane.recoveryHeld = false;
    // A menu command may run before held drafts without releasing those drafts.
    if (!team && delivery.operation === "compact" && lane.recoveryHeld && !lane.active && !lane.working && !lane.busy)
      delivery = { ...delivery, mode: "steer" };
    return this.deliver(sessionId, this.record(sessionId, delivery));
  }

  private async deliver(sessionId: string, id: string) {
    await this.schedule(sessionId, id);
    const item = this.repos.queue.getQueueItem(id);
    if (item?.state === "failed") throw new Error("The queued delivery failed");
    return { turnId: item?.turnId ?? null };
  }

  listMessages(sessionId: string) {
    const lane = this.lanes.get(sessionId);
    return this.repos.queue.queuedMessages(sessionId, this.host.teamEnabled(sessionId), lane?.recoveryHeld).filter(message => message.id !== lane?.sending);
  }

  removeMessage(sessionId: string, id: string): ResultOf<"session.queue.edit"> {
    const message = this.repos.queue.takeQueuedMessage(sessionId, id);
    if (!message) return this.missed(sessionId, id);
    this.host.queueChanged(sessionId);
    return { status: "removed", ...message };
  }

  async sendNow(sessionId: string, id: string): Promise<ResultOf<"session.queue.sendNow">> {
    if (this.stopped) throw new RpcError(ErrorCode.Conflict, "The session is closing");
    if (this.host.teamEnabled(sessionId)) throw new RpcError(ErrorCode.Conflict, "Send now is only available for solo messages");
    if (!this.repos.queue.promoteQueuedMessage(sessionId, id)) return this.missed(sessionId, id);
    this.host.queueChanged(sessionId);
    await this.deliver(sessionId, id);
    return { status: "accepted" };
  }

  private missed(sessionId: string, id: string): { status: "alreadySent" | "notQueued" } {
    return { status: this.repos.queue.wasMessageSent(sessionId, id) ? "alreadySent" : "notQueued" };
  }

  interruptSolo(sessionId: string): void {
    if (this.repos.queue.interruptSoloQueue(sessionId, !!this.lanes.get(sessionId)?.recoveryHeld)) this.host.queueChanged(sessionId);
  }

  /** Hold the lane while Stop waits for the adapter to identify the turn it accepted. */
  stopSoloDispatch(sessionId: string, stop: (turnId?: string) => Promise<void>): Promise<void> {
    const lane = this.lane(sessionId);
    if (lane.soloStop) return lane.soloStop;
    const sending = lane.soloDispatch;
    lane.soloStop = Promise.resolve().then(async () => {
      const receipt = await sending?.catch(() => {});
      await stop(receipt?.turnId ?? undefined);
    }).finally(() => {
      lane.soloStop = undefined;
      this.reconsider(sessionId);
    });
    return lane.soloStop;
  }

  deferSoloQueue(sessionId: string): void {
    if (this.repos.queue.deferSoloQueue(sessionId, !!this.lanes.get(sessionId)?.recoveryHeld)) this.host.queueChanged(sessionId);
  }

  /** One write for prompts, recovery and outbox effects. Receipts commit with the row. */
  record(sessionId: string, delivery: Delivery, state: "queued" | "dispatched" = "queued"): string {
    const id = delivery.clientMessageId ?? randomUUID();
    const now = Date.now();
    if (delivery.origin === "fabric" && delivery.clientMessageId && this.repos.queue.getQueueItem(id)) return id;
    this.repos.transaction(() => {
      this.repos.queue.insertQueueItem({
        ...delivery, sessionId, id, clientMessageId: id, mode: delivery.mode ?? "queue", operation: delivery.operation ?? "send", sender: delivery.sender ?? null,
        state, turnId: null, createdAt: now, updatedAt: now,
      });
      if (delivery.origin === "private" && delivery.operation !== "compact") this.repos.queue.supersedeReminders(sessionId, id, now);
      delivery.recorded?.(id);
    });
    if (!delivery.delegated && state === "queued" && delivery.origin === "private" && !delivery.resumeOf) this.host.queueChanged(sessionId);
    return id;
  }

  resendTeamSteer(sessionId: string, dispatchId: string) {
    const row = this.repos.queue.getQueueItem(dispatchId);
    const member = this.repos.teams.getTeamMember(sessionId);
    if (!row || row.sessionId !== sessionId || row.origin !== "fabric" || row.mode !== "steer" || row.state !== "failed" ||
      !member || member.held || !this.host.teamEnabled(sessionId) || !this.host.input(row))
      throw new RpcError(ErrorCode.Conflict, "This delivery is no longer available to resend.");
    this.repos.queue.updateQueueItem(row.id, { mode: "queue", state: "queued", turnId: null });
    this.wake(sessionId);
  }

  setHeld(sessionId: string, held: boolean): void {
    if (!this.repos.teams.getTeamMember(sessionId)) throw new RpcError(ErrorCode.Conflict, "The session is not a team member");
    this.repos.teams.setMemberHeld(sessionId, held);
    this.host.heldChanged(sessionId);
    if (!held) this.reconsider(sessionId);
  }

  async stopTurn(sessionId: string, live: HarnessSession, privateTurn: boolean, expectedTurnId?: string): Promise<void> {
    const lane = this.lane(sessionId);
    const active = lane.active;
    let kind = active?.kind;
    if (active?.turnId && (!kind || kind === "mixed" || (kind === "other" && !active.classified && !active.echoed?.length))) {
      // A private dispatch with a private steer can also be classified as mixed.
      kind = this.repos.queue.activeQueueItemForTurn(sessionId, active.turnId)?.origin ?? kind;
    }
    if (kind === "fabric" || kind === "mixed" || ((kind === "private" || privateTurn) && this.repos.queue.hasQueuedFabric(sessionId))) {
      // Hold before the interrupt: the completion can wake the queue before the RPC answers.
      this.setHeld(sessionId, true);
    }
    lane.interruptItem = undefined;
    await this.interrupt(live, lane, true, expectedTurnId);
    this.wake(sessionId);
  }

  /** Let already accepted private inputs finish before removing their queue owner. */
  async drainBeforeRemoval(sessionId: string): Promise<boolean> {
    if (this.stopped) return false;
    await this.schedule(sessionId);
    return !!this.lane(sessionId).active || !!this.nextQueueItem(sessionId, true, null, true);
  }

  wake(sessionId: string): void {
    if (!this.stopped && !this.lanes.get(sessionId)?.retired) void this.schedule(sessionId);
  }

  onPresence(sessionId: string, presence: Presence): void {
    const lane = this.lanes.get(sessionId);
    const blocked = unavailable(presence);
    if (!lane || lane.retired || lane.blocked === blocked) return;
    lane.blocked = blocked;
    if (!lane.blocked) this.reconsider(sessionId);
  }

  /** Release a Busy deferral without disturbing a turn that is still running. */
  reconsider(sessionId: string): void {
    if (this.stopped || this.lanes.get(sessionId)?.retired) return;
    this.ready(this.lane(sessionId));
    this.wake(sessionId);
  }

  stamp(sessionId: string, item: Extract<Item, { kind: "user_message" }>, receipt?: TurnQueueRow): Item {
    return stampInput(this.repos, sessionId, item, receipt);
  }

  onEvent(sessionId: string, event: TurnEvent | Extract<SessionEvent, { type: "session.status" }>): void {
    if (this.stopped || this.lanes.get(sessionId)?.retired) return;
    const lane = this.lane(sessionId);
    if (event.type !== "session.status") {
      lane.starting?.push(event);
      recordTurnReceipt(this.repos, this.host.teamEnabled.bind(this.host), lane, sessionId, event);
    }
    switch (event.type) {
      case "turn.started":
        lane.active = { ...event, classified: !!event.dispatchId && !event.dispatchPending };
        break;
      case "turn.kind":
        if (lane.active?.turnId !== event.turnId) return;
        lane.active.kind = event.kind;
        lane.active.classified = true;
        break;
      case "turn.completed":
        for (const id of event.echoed ?? []) {
          lane.survivors.delete(id);
          for (const ended of lane.endedDuringInterrupt ?? []) ended.add(id);
        }
        if (lane.active?.turnId && lane.active.turnId !== event.turnId) return;
        lane.active = null;
        lane.working = false;
        this.ready(lane);
        break;
      case "session.status":
        lane.working = event.status === "working" || event.status === "awaiting-input";
        if (event.status === "error" || event.status === "closed") {
          this.repos.queue.clearSoloTurn(sessionId);
          this.repos.queue.failDispatchedItems(sessionId);
          lane.survivors.clear();
          lane.active = null;
          this.ready(lane);
          return;
        }
        if (event.status !== "idle") return;
        lane.active = null;
        this.ready(lane);
        break;
    }
    this.wake(sessionId);
  }

  private lane(sessionId: string): Lane {
    let lane = this.lanes.get(sessionId);
    if (!lane) {
      lane = { work: Promise.resolve(), active: null, working: false, blocked: unavailable(this.host.presence(sessionId)),
        busy: false, readyCount: 0, survivors: new Set() };
      this.lanes.set(sessionId, lane);
    }
    return lane;
  }

  private ready(lane: Lane): void {
    lane.busy = false;
    lane.readyCount++;
  }

  private schedule(sessionId: string, requested?: string): Promise<void> {
    if (this.recovering || this.lanes.get(sessionId)?.retired) return Promise.resolve();
    const lane = this.lane(sessionId);
    const work = lane.work.then(() => this.drain(sessionId, lane, requested));
    lane.work = work.catch((err: unknown) => this.host.error(sessionId, err));
    return work;
  }

  private next(sessionId: string, lane: Lane): TurnQueueRow | undefined {
    if (lane.blocked || lane.soloStop || lane.retired) return;
    const team = this.host.teamEnabled(sessionId);
    if (!team && lane.active?.turnId && lane.active.turnId === lane.soloInterruptedTurn) return;
    const idle = !lane.active && !lane.working && !lane.busy && !lane.survivors.size && (team || this.host.presence(sessionId) !== "working");
    const canSteer = !lane.busy && this.host.canSteer(sessionId);
    const steer = canSteer && lane.active?.turnId && !lane.survivors.size ? (lane.active.kind === "fabric" ? "any" : "private") : null;
    return this.nextQueueItem(sessionId, idle, steer, team, lane.recoveryHeld);
  }

  nextQueueItem(sessionId: string, idle: boolean, steer: "private" | "any" | null, team: boolean, held?: Lane["recoveryHeld"]) {
    const member = team && this.repos.teams.getTeamMember(sessionId);
    if (team && !member) return;
    let best = -1;
    let id: string | undefined;
    // Candidates arrive in FIFO order. Equal priority keeps the older message.
    for (const row of this.repos.queue.candidates(sessionId)) {
      const personal = row.origin === "private";
      const restart = row.resumeOf !== null && !row.deferred;
      const interrupt = row.mode === "interrupt-and-send" && (team || (row.delegated && steer));
      const steering = row.mode === "steer" && row.operation === "send" && (steer === "any" || steer === "private" && personal);
      if (!idle && !interrupt && !steering) continue;
      if (member) {
        if (row.delegated || restart || member.held && (row.origin === "fabric" || row.resumeOf !== null)) continue;
      } else if (held) {
        if (!(personal && !row.resumeOf && row.mode === "steer") && !(held !== "sign-in" && row.deferred)) continue;
      } else if (!row.deferred && !personal && !restart) continue;
      const priority = team ? Number(personal) : row.delegated && row.mode === "interrupt-and-send" ? 8 :
        Number(restart) * 4 + Number(personal) * 2 + Number(row.mode === "steer");
      if (priority > best) { best = priority; id = row.id; }
    }
    return id ? this.repos.queue.getQueueItem(id) : undefined;
  }

  private async drain(sessionId: string, lane: Lane, requested?: string): Promise<void> {
    while (!this.stopped && !lane.blocked && !lane.retired) {
      if (lane.survivors.size && lane.active?.echoed?.length && !lane.active.reinterrupted) {
        await this.stopSurvivors(sessionId, lane, lane.active.echoed);
      }
      const row = this.next(sessionId, lane);
      if (!row) return;
      const team = this.host.teamEnabled(sessionId);
      let readyCount = lane.readyCount;
      try {
        if (!team) {
          if (await this.startSolo(lane, row) === "held") return;
          if (row.origin === "private") this.host.queueChanged(sessionId);
          continue;
        }
        const live = await this.host.live(sessionId);
        const eligible = () => !this.stopped && this.host.teamEnabled(sessionId) && this.host.configured(sessionId, live) &&
          this.next(sessionId, lane)?.id === row.id;
        if (!eligible()) continue;
        if (row.mode === "interrupt-and-send") {
          await this.interrupt(live, lane, row.origin === "private");
          lane.interruptItem = row.id;
          this.repos.queue.updateQueueItem(row.id, { mode: "queue" });
        } else if (row.mode === "steer" && lane.active?.turnId) {
          readyCount = lane.readyCount;
          await this.sendTeam(live, lane, row, lane.active.turnId);
        } else {
          await this.host.beforeStart(sessionId, row.clientMessageId);
          if (!eligible() || lane.active || lane.working) continue;
          readyCount = lane.readyCount;
          await this.sendTeam(live, lane, row);
        }
      } catch (err) {
        if (err instanceof BusyError) {
          if ((!team && !currentGeneration(this.repos, row)) || row.delegated && this.repos.queue.getQueueItem(row.id)?.state === "failed") return;
          this.repos.queue.updateQueueItem(row.id, { state: "queued", turnId: null, ...((row.delegated || this.host.teamEnabled(sessionId)) && row.mode === "steer" && { mode: "queue" }) });
          if (row.origin === "private") this.host.queueChanged(sessionId);
          // A completion that arrived during the RPC already supplied the retry signal.
          lane.busy = readyCount === lane.readyCount;
          return;
        }
        if (!team && !currentGeneration(this.repos, row)) return;
        const latest = this.repos.queue.getQueueItem(row.id);
        if (row.origin === "fabric" && row.mode === "steer" && latest?.state === "folded") continue;
        this.repos.queue.updateQueueItem(row.id, { state: "failed" });
        if (row.origin === "private") this.host.queueChanged(sessionId, { id: row.id, detail: err instanceof Error ? err.message : String(err) });
        if (row.id === requested) {
          this.wake(sessionId);
          throw err;
        }
        this.host.error(sessionId, err, true, row.id);
      }
    }
  }

  private dispatch(row: TurnQueueRow, mode = row.mode): void {
    this.repos.queue.updateQueueItem(row.id, { state: "dispatched", mode });
    if (row.origin === "private") this.host.queueChanged(row.sessionId);
  }

  private async sendScheduled(lane: Lane, row: TurnQueueRow, unavailable: () => string | undefined) {
    try {
      const skipped = unavailable() ?? await this.startSolo(lane, row, unavailable);
      if (typeof skipped === "string") {
        this.repos.queue.updateQueueItem(row.id, { state: "failed" });
        return skipped;
      }
    } catch (err) {
      if (this.repos.queue.getQueueItem(row.id)?.turnId) return;
      this.repos.queue.updateQueueItem(row.id, { state: "failed" });
      if (err instanceof BusyError) return "The chat is busy.";
      throw err;
    }
  }

  private async startSolo(lane: Lane, row: TurnQueueRow, checkScheduled?: () => string | undefined) {
    const { repos, host } = this;
    const child = !!repos.delegation.get(row.sessionId);
    if (!checkScheduled && child) {
      const reserved = repos.transaction(() => {
        if (!host.reserveChildTurn(row.sessionId)) return false;
        if (row.mode !== "interrupt-and-send" || !lane.active?.turnId) repos.queue.updateQueueItem(row.id, { state: "dispatched" });
        return true;
      });
      if (!reserved) return "held";
    }
    let skipped: string | undefined;
    lane.sending = row.id;
    if (row.origin === "private") host.queueChanged(row.sessionId);
    try {
      await host.soloSend(row.sessionId, async live => {
        if (checkScheduled && (skipped = checkScheduled())) return { turnId: null };
        if (!currentGeneration(repos, row)) return { turnId: null };
        const next = checkScheduled || child ? repos.queue.getQueueItem(row.id) : this.next(row.sessionId, lane);
        if (this.stopped || host.teamEnabled(row.sessionId) || next?.id !== row.id) return { turnId: null };
        if (child && !checkScheduled && (lane.blocked || lane.soloStop)) throw new BusyError();
        if (next.state === "failed") return { turnId: null };
        if (next.delegated && next.mode === "interrupt-and-send" && lane.active?.turnId) {
          const turnId = lane.active.turnId;
          const sending = host.startNativeTurn(row, live, async beforeDispatch => {
            (await beforeDispatch())();
            if (lane.active?.turnId === turnId) {
              // A turn can receive its native id while the replacement is waiting in the lane.
              repos.delegation.requestSupersede(row.sessionId, turnId, row.id);
              await this.interrupt(live, lane, true, turnId, () => host.supersedeChildTurn(row.sessionId, turnId));
              lane.soloInterruptedTurn = turnId;
            }
          });
          lane.soloDispatch = sending;
          try { await sending; } finally { lane.soloDispatch = undefined; }
          return { turnId: null };
        }
        if (!checkScheduled) this.dispatch(next);
        const steerTurn = next.mode === "steer" && next.operation === "send" && live.steer ? lane.active?.turnId : undefined;
        const reservation: Active = { turnId: null, soloItemId: row.id };
        if (!steerTurn) lane.active = reservation;
        try {
          const sending = sendNative(host, this.dataDir, live, row, steerTurn ? next.input : row.input, false, steerTurn);
          lane.soloDispatch = sending.then(receipt => receipt.kind === "send" ? { turnId: receipt.turnId } : undefined, () => {});
          const receipt = await sending;
          if (receipt.kind === "steer") {
            if (currentGeneration(repos, row)) repos.queue.updateQueueItem(row.id, { state: "done", turnId: steerTurn });
            return { turnId: null };
          }
          if (receipt.kind === "compact") {
            repos.queue.updateQueueItem(row.id, { state: "done" });
            if (lane.active === reservation) lane.active = null;
            return { turnId: null };
          }
          repos.transaction(() => {
            if (!currentGeneration(repos, row)) {
              const state = receipt.turnId && !row.delegated ? "done" : "failed";
              repos.queue.updateQueueItem(row.id, { state, turnId: receipt.turnId });
              return;
            }
            // Some adapters acknowledge a start before emitting turn.started.
            if (lane.active === reservation && receipt.turnId) repos.queue.markSoloTurn(row.sessionId, receipt.turnId, row.id);
            repos.queue.updateQueueItem(row.id, { state: "done", mode: "queue", turnId: receipt.turnId });
          });
          reservation.turnId = receipt.turnId;
          return { turnId: receipt.turnId };
        } catch (err) {
          if (lane.active === reservation) lane.active = null;
          throw err;
        } finally { lane.soloDispatch = undefined; }
      });
    } finally {
      if (lane.sending === row.id) lane.sending = undefined;
    }
    return skipped;
  }

  private async sendTeam(live: HarnessSession, lane: Lane, row: TurnQueueRow, steerTurn?: string): Promise<void> {
    const { repos, host } = this;
    const input = row.origin === "fabric" ? host.input(row) : row.input;
    if (!input) {
      repos.queue.updateQueueItem(row.id, { state: "done" });
      return;
    }
    // Reserve the lane even when the RPC returns before turn.started.
    const reservation: Active = { turnId: null, kind: row.origin };
    if (!steerTurn) {
      lane.active = reservation;
      if (row.operation === "send") lane.starting = [];
    }
    if (row.origin === "fabric" && steerTurn) {
      repos.transaction(() => {
        repos.teamDeliveries.targetSteer(row.id, steerTurn);
        this.dispatch(row);
      });
    } else this.dispatch(row, steerTurn ? row.mode : "queue");
    try {
      const receipt = await sendNative(host, this.dataDir, live, row, input, true, steerTurn);
      if (receipt.kind === "steer") {
        if (!receipt.itemId) throw new Error("Team steer returned no item id");
        // A native event may have bound or folded the steer before its receipt arrived.
        const delivered = repos.queue.getQueueItem(row.id);
        if (delivered?.state === "dispatched" && delivered.turnId === null) {
          repos.queue.updateQueueItem(row.id, { state: "done", turnId: steerTurn, clientMessageId: receipt.itemId });
        }
        if (row.origin === "fabric" && steerTurn && (delivered?.turnId === null || delivered?.state === "folded" && delivered.turnId === steerTurn)) {
          host.steered(row.sessionId, steerTurn, row.id);
        }
      } else if (receipt.kind === "send") {
        const { turnId } = receipt;
        if (!turnId) throw new Error("Team send returned no turn id");
        reservation.turnId = turnId;
        // An early binding or fold takes precedence over the native start receipt.
        if (repos.queue.getQueueItem(row.id)?.state === "dispatched") {
          repos.transaction(() => {
            if (row.origin === "fabric") repos.teamDeliveries.recordStart(row.id);
            repos.queue.updateQueueItem(row.id, { turnId });
            for (const event of lane.starting!) if (event.turnId === turnId) bindTurnReceipt(repos, row.sessionId, event);
          });
        }
      }
    } catch (err) {
      if (lane.active === reservation) lane.active = null;
      throw err;
    } finally {
      if (!steerTurn) lane.starting = undefined;
    }
  }

  private async stopSurvivors(sessionId: string, lane: Lane, echoed: string[]): Promise<void> {
    const turn = lane.active!;
    const onlySurvivors = turn.kind === "other" && echoed.every(id => lane.survivors.has(id));
    if (!onlySurvivors) {
      for (const id of echoed) lane.survivors.delete(id);
      return;
    }
    try {
      const live = await this.host.live(sessionId);
      // A late receipt must never interrupt a different turn that has since started.
      if (lane.active !== turn || lane.blocked) return;
      for (const id of echoed) lane.survivors.delete(id);
      turn.reinterrupted = true;
      await this.interrupt(live, lane);
      this.repos.transaction(() => {
        for (const id of echoed) {
          const steer = this.repos.queue.queueItemForMessage(sessionId, id);
          if (steer?.origin === "private" && steer.mode === "steer") {
            this.repos.queue.updateQueueItem(steer.id, { state: "queued", mode: "queue", turnId: null, clientMessageId: randomUUID() });
            this.host.queueChanged(sessionId);
          }
        }
      });
    } catch (err) {
      if (lane.interruptItem) this.repos.queue.updateQueueItem(lane.interruptItem, { state: "failed" });
      throw err;
    }
  }

  private async interrupt(live: HarnessSession, lane: Lane, byUser = false, expectedTurnId?: string, onAcknowledged?: () => void): Promise<void> {
    const ended = new Set<string>();
    (lane.endedDuringInterrupt ??= new Set()).add(ended);
    try {
      const receipt = await live.interrupt(byUser, expectedTurnId, onAcknowledged);
      if (receipt) {
        for (const id of receipt.stillQueued) if (!ended.has(id)) lane.survivors.add(id);
      }
      this.ready(lane);
    } finally {
      lane.endedDuringInterrupt.delete(ended);
    }
  }
}
