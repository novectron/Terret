import type { ServerNotification, Thread, ThreadItem, Turn } from "./generated/protocol.ts";
import type { SessionConfig } from "@terret/harness-api";
import { timeChildWork, type ChildWork, type Item, type ItemStatus, type SessionEvent } from "@terret/protocol";
import { BackgroundTerminals } from "./background-terminals.ts";
import { lineage, readThreadMetadata, readThreadTurns } from "./history.ts";
import { mapChanges, mapItem } from "./mapping.ts";
import { keepItemText, openTurnItems, projectItemUpdate } from "./item-projection.ts";
import { runtimeNotice } from "./runtime-notices.ts";
import type { CodexRpc } from "./rpc.ts";

const agentStatus = { pendingInit: "in_progress", running: "in_progress", completed: "completed", interrupted: "interrupted",
  errored: "failed", shutdown: undefined, notFound: undefined } as const;


type ChildThread = {
  work: ChildWork;
  items: Map<string, Item>;
  anchors: Map<string, string | null>;
  version: number;
  reading?: boolean;
  latestTurn?: string;
  revision?: string;
  editOrigin?: string;
};

/** Only descendants of our thread enter the transcript. A late spawn receipt can identify early frames. */
export class CodexChildren {
  private terminals = new Map<string, BackgroundTerminals>();
  private threads = new Map<string, ChildThread>();
  private spawns = new Map<string, string | null>();
  private early = new Map<string, { frame: ServerNotification; at: number }[]>();
  private discardedIds = new Set<string>();
  private timer?: NodeJS.Timeout;
  private closed = false;

  private readonly rpc: CodexRpc;
  private readonly root: string;
  private readonly emit: (event: SessionEvent) => void;
  private readonly recordEdit?: SessionConfig["recordSubagentEdit"];
  constructor(rpc: CodexRpc, root: string, emit: (event: SessionEvent) => void, recordEdit?: SessionConfig["recordSubagentEdit"]) {
    this.rpc = rpc;
    this.root = root;
    this.emit = emit;
    this.recordEdit = recordEdit;
    void this.inventory(root).refresh();
  }

  ownsThread(id: string) { return this.threads.has(id); }

  changes(id: string, itemId: string) {
    const item = this.threads.get(id)?.items.get(itemId);
    if (item?.kind === "tool" && item.changes.length) return item.changes;
  }

  notice(id: string, item: Item) { this.publish(id, item, "completed"); }

  private inventory(thread: string) {
    let inventory = this.terminals.get(thread);
    if (!inventory) {
      inventory = new BackgroundTerminals(this.rpc, thread, child => {
        const rootTurnId = thread === this.root ? child.parentTurnId : this.threads.get(thread)?.work.rootTurnId ?? null;
        this.emit({ type: "child.updated", child: { ...child, rootTurnId } });
      });
      this.terminals.set(thread, inventory);
    }
    return inventory;
  }

  private save(child: ChildWork, snapshot = false) {
    const entry = this.threads.get(child.id);
    child = timeChildWork(child, entry?.work);
    if (this.closed || JSON.stringify(entry?.work) === JSON.stringify(child)) return;
    if (entry) entry.work = child;
    else this.threads.set(child.id, { work: child, items: new Map(), anchors: new Map(), version: 0 });
    this.emit({ type: "child.updated", child, ...(snapshot && { snapshot: true }) });
  }

  private register(id: string, parent: string, turn: string | null, patch: Partial<ChildWork>, snapshot = false, attribution?: { turn?: string }) {
    if (this.closed || this.discardedIds.has(id)) return;
    if (!id || id === this.root || id === parent || (parent !== this.root && !this.threads.has(parent))) return;
    const old = this.threads.get(id)?.work;
    const child: ChildWork = { kind: "thread", subagent: { harness: "codex" }, title: "Subagent", status: "in_progress", ...old, id, ownerNativeId: this.root, forkId: id,
      parentId: old?.parentId ?? parent, parentTurnId: old?.parentTurnId ?? turn,
      rootTurnId: old?.rootTurnId ?? (parent === this.root ? turn : this.threads.get(parent)?.work.rootTurnId ?? null), ...patch };
    const entry = this.threads.get(id);
    if (entry && old?.status !== child.status) entry.version++;
    this.save(child, snapshot);
    if (attribution) this.threads.get(id)!.editOrigin = attribution.turn;
    const learnedRoot = !old?.rootTurnId && child.rootTurnId;
    if (!old || learnedRoot) {
      const early = this.early.get(id) ?? [];
      this.early.delete(id);
      for (const { frame, at } of early) this.notify(frame, turn, at);
    }
    if (learnedRoot) {
      for (const { work: descendant } of this.threads.values()) {
        if (descendant.parentId === id && !descendant.rootTurnId)
          this.register(descendant.id, id, descendant.parentTurnId, {});
      }
    }
    if (!old) {
      void this.read(id);
      this.timer ??= setInterval(() => {
        for (const { work: thread } of this.threads.values()) if (thread.status === "in_progress") void this.read(thread.id, true);
      }, 3000).unref();
    }
  }

  private metadata(thread: Thread) {
    const { agentRole, agentNickname } = lineage(thread);
    return { ...(thread.cwd && { cwd: thread.cwd }), ...(thread.model && { subagent: { harness: "codex", model: thread.model } }),
      ...(agentRole && { agentRole }), ...(agentNickname && { agentNickname }) };
  }

  private async read(id: string, poll = false) {
    const entry = this.threads.get(id);
    if (!entry || entry.reading) return;
    entry.reading = true;
    const version = entry.version;
    try {
      const thread = await readThreadMetadata(this.rpc, id);
      const revision = JSON.stringify([thread.updatedAt, thread.status?.type]);
      if (poll && thread.historyMode !== "paginated" && entry.revision === revision) return;
      const turns = await readThreadTurns(this.rpc, thread, true, entry.anchors, entry.latestTurn);
      if (this.closed || this.threads.get(id) !== entry) return;
      const child = entry.work;
      entry.revision = revision;
      if (turns.length) entry.latestTurn = turns.at(-1)!.id;
      this.save({ ...child, ...this.metadata(thread) }, true);
      const changed = version !== entry.version;
      for (const turn of turns) {
        // Persisted rollouts may lag a live delta. Never replace richer live
        // output with an incomplete copy from disk.
        for (const raw of turn.items) {
          const live = entry.items.get(raw.id);
          if (live && (changed || live.status !== "in_progress")) continue;
          const phase = turn.status === "inProgress" && !raw.completedAtMs ? "started" : "completed";
          const item = mapItem(raw, turn.id, phase);
          if (!item || JSON.stringify(live) === JSON.stringify(item)) continue;
          if (phase === "started" && live) {
            if ("text" in live && "text" in item && !item.text.startsWith(live.text)) continue;
            if (live.kind === "reasoning" && item.kind === "reasoning" &&
              live.rawContent?.some((text, index) => !item.rawContent?.[index]?.startsWith(text))) continue;
            if (live.kind === "tool" && item.kind === "tool" && live.output && !item.output?.startsWith(live.output)) continue;
          }
          this.observe(id, turn.id, raw, "history");
          this.publish(id, item, phase);
        }
      }
      const latest = turns.at(-1);
      if (!changed && latest && (!child.stopId || child.stopId === latest.id) && (child.status === "in_progress" || latest.status !== "inProgress")) {
        if (latest.status !== "inProgress" || !child.detached || thread.status?.type === "active") this.turnStatus(id, latest, !poll);
      }
    } catch { /* Ephemeral or not-yet-saved threads can still send live notifications. */ }
    finally { entry.reading = false; }
  }

  observe(parent: string, turn: string | null, item: ThreadItem, source: "live" | "turn" | "history" = "live") {
    const snapshot = source !== "live";
    if (item.type === "commandExecution" && turn) this.inventory(parent).command(item.id, turn);
    if (item.type === "subAgentActivity") {
      const old = this.threads.get(item.agentThreadId)?.work;
      const terminal = item.kind === "interrupted" || item.kind === "completed";
      if (snapshot && old?.parentItemId && !(source === "turn" && terminal && old.status === "in_progress")) return;
      const status = item.kind === "interrupted" || item.kind === "completed" ? item.kind : "in_progress";
      this.register(item.agentThreadId, parent, turn, { parentItemId: old?.parentItemId ?? item.id, status,
        ...(item.model && { subagent: { harness: "codex", model: item.model } }),
        ...(status !== "in_progress" && { stopId: undefined }) }, source === "history");
    }
    if (item.type !== "collabAgentToolCall" || item.senderThreadId !== parent) return;
    if (item.tool === "spawnAgent" && item.status === "inProgress" && !snapshot) this.spawns.set(item.id, turn);
    else this.spawns.delete(item.id);
    for (const id of item.receiverThreadIds) {
      const entry = this.threads.get(id), old = entry?.work, state = item.agentsStates?.[id];
      // An agent can send input to a sibling or its parent. Only spawn establishes ancestry.
      if (!old && item.tool !== "spawnAgent") continue;
      let editOrigin = entry?.editOrigin;
      if (!snapshot && turn && ["spawnAgent", "followupTask", "sendInput", "resumeAgent"].includes(item.tool)) {
        // A new assignment can give a reused agent's edits a new originating turn.
        const origin = parent === this.root ? turn : this.editOrigin(parent);
        const rootTurn = old?.rootTurnId ?? (parent === this.root ? turn : this.threads.get(parent)?.work.rootTurnId);
        if (origin) editOrigin = origin === rootTurn ? undefined : origin;
      }
      const reported = state && agentStatus[state.status];
      const finalUpdate = source === "turn" && old?.status === "in_progress" && reported && reported !== "in_progress";
      if (snapshot && old?.parentItemId === item.id && !finalUpdate) continue;
      const lost = state?.status === "notFound" || state?.status === "shutdown";
      const status = lost ? old?.status ?? "in_progress" : !snapshot || !old || finalUpdate ? reported : undefined;
      this.register(id, parent, turn, { parentItemId: item.tool === "spawnAgent" ? item.id : old?.parentItemId,
        ...(item.tool === "spawnAgent" && item.model && !old?.subagent?.model && { subagent: { harness: "codex", model: item.model } }),
        ...(item.tool === "spawnAgent" && item.prompt && { title: item.prompt.split("\n")[0]!.slice(0, 120) }),
        ...(status && { status, detached: lost && status === "in_progress" ? true : undefined }), ...((lost || status && status !== "in_progress") && { stopId: undefined }),
        ...(state?.message && { progress: state.message }) }, source === "history", { turn: editOrigin });
      if (state && (lost || status !== "in_progress") && this.threads.has(id)) void this.read(id);
    }
    if (!this.spawns.size) this.early.clear();
  }

  finish(turnId: string) {
    for (const [call, turn] of this.spawns) if (turn === turnId) this.spawns.delete(call);
    if (!this.spawns.size) this.early.clear();
  }

  private item(id: string, turnId: string | null, raw: ThreadItem, phase: "started" | "completed") {
    this.observe(id, turnId, raw);
    const item = mapItem(raw, turnId, phase);
    if (item) this.publish(id, keepItemText(item, this.threads.get(id)?.items.get(raw.id)), phase);
  }

  private publish(id: string, item: Item, phase: "started" | "completed" | "updated") {
    this.threads.get(id)?.items.set(item.id, item);
    this.emit({ type: "child.item", childId: id, event: { type: `item.${phase}`, item } });
  }

  private turnStatus(id: string, turn: Turn, snapshot = false) {
    const { work: child, items } = this.threads.get(id)!;
    const active = turn.status === "inProgress";
    if (!active) {
      this.finish(turn.id);
      for (const item of openTurnItems(items.values(), turn.id)) {
        this.publish(id, { ...item, status: turn.status === "completed" ? "completed" : "interrupted" }, "completed");
      }
      if (child.stopId && child.stopId !== turn.id) return;
    }
    const status: ItemStatus = turn.status === "inProgress" ? "in_progress" : turn.status;
    this.save({ ...child, status, runId: turn.id, detached: undefined,
      ...(active && child.runId !== turn.id && { startedAt: undefined, completedAt: undefined }),
      ...(turn.startedAt != null && { startedAt: turn.startedAt * 1000 }),
      ...(turn.completedAt != null && { completedAt: turn.completedAt * 1000 }),
      stopId: active ? turn.id : undefined, progress: turn.error?.message ?? child.progress }, snapshot);
  }

  private editOrigin(id: string) {
    const entry = this.threads.get(id);
    return entry?.editOrigin ?? entry?.work.rootTurnId;
  }

  private defer(id: string, frame: ServerNotification, at: number) {
    const frames = this.early.get(id) ?? [];
    frames.push({ frame, at });
    this.early.set(id, frames);
  }

  notify(n: ServerNotification, parentTurn: string | null, at = Date.now()) {
    if (n.method === "thread/started") {
      const { thread } = n.params;
      const { parent } = lineage(thread);
      if (parent) this.register(thread.id, parent, parent === this.root ? parentTurn : this.threads.get(parent)?.work.stopId ?? null, this.metadata(thread));
      return;
    }
    const { method, params } = n;
    const id = "threadId" in params ? params.threadId : null;
    if (!id || id === this.root || this.discardedIds.has(id)) return;
    const entry = this.threads.get(id);
    if (!entry) {
      if (this.spawns.size && (method.startsWith("item/") || method.startsWith("turn/") || method === "hook/completed")) {
        this.defer(id, n, at);
      }
      return;
    }
    entry.version++;
    const child = entry.work;
    const turnId = "turnId" in params ? params.turnId : null;
    const notice = runtimeNotice(n, turnId);
    if (notice) return this.publish(id, notice, "completed");
    switch (method) {
      case "turn/started":
      case "turn/completed":
        for (const item of params.turn.items) this.item(id, params.turn.id, item, method === "turn/started" ? "started" : "completed");
        return this.turnStatus(id, params.turn);
      case "thread/closed":
        return this.save({ ...child, detached: child.status === "in_progress" ? true : undefined, stopId: undefined });
      case "item/started":
      case "item/completed":
        if (this.recordEdit && method === "item/completed" && params.item.type === "fileChange" && params.item.status === "completed") {
          const origin = this.editOrigin(id);
          if (origin) this.recordEdit(origin, JSON.stringify([id, turnId, params.item.id]), mapChanges(params.item.changes), at);
          else if (this.spawns.size) {
            this.defer(id, n, at);
            return;
          }
        }
        if (method === "item/started") this.save({ ...child, status: "in_progress", detached: undefined, stopId: params.turnId, runId: params.turnId });
        return this.item(id, params.turnId, params.item, method === "item/started" ? "started" : "completed");
      default:
        return projectItemUpdate(n, turnId, entry.items, event => this.emit({ type: "child.item", childId: id, event }), true);
    }
  }

  async stop(id: string, stopId: string) {
    const child = this.threads.get(id)?.work;
    if (!child) {
      for (const [thread, inventory] of this.terminals) if (inventory.owns(id)) {
        await inventory.stop(id, stopId, item => this.terminalNotice(thread, item));
        return;
      }
      throw new Error("This task is no longer running");
    }
    if (id === this.root || child.stopId !== stopId) throw new Error("This child turn is no longer running");
    await this.rpc.call("turn/interrupt", { threadId: id, turnId: stopId });
  }

  private terminalNotice(thread: string, item: Item) {
    if (thread === this.root) this.emit({ type: "item.completed", item });
    else this.notice(thread, item);
  }

  stopRootTerminals(turnId: string, warn: (error: unknown) => void) {
    return this.inventory(this.root).stopTurn(turnId, item => this.terminalNotice(this.root, item), warn);
  }

  async stopTurns(dropped: (turn: string) => boolean) {
    for (const { work: child, items } of this.threads.values()) {
      if (!child.rootTurnId || !dropped(child.rootTurnId) || child.status !== "in_progress") continue;
      let turnId = child.stopId;
      if (!turnId) {
        // Spawn metadata can arrive before the child's first turn notification.
        const thread = await readThreadMetadata(this.rpc, child.id);
        const turns = await readThreadTurns(this.rpc, thread);
        turnId = this.threads.get(child.id)?.work.stopId ?? turns.findLast(t => t.status === "inProgress")?.id;
        if (!turnId && (!turns.length || thread.status.type === "active"))
          throw new Error("The child turn is still starting. Try again when it can be stopped.");
      }
      if (turnId) await this.rpc.call("turn/interrupt", { threadId: child.id, turnId });
      const current = this.threads.get(child.id)?.work;
      if (!turnId || !current || current.status !== "in_progress" || (current.stopId && current.stopId !== turnId)) continue;
      for (const item of openTurnItems(items.values(), turnId)) {
        this.publish(child.id, { ...item, status: "interrupted", completedAt: Date.now() }, "completed");
      }
      this.save({ ...current, status: "interrupted", stopId: undefined });
    }
  }

  removeTurns(dropped: (turn: string) => boolean) {
    for (const { work: child } of this.threads.values()) {
      if (!child.rootTurnId || !dropped(child.rootTurnId)) continue;
      this.discardedIds.add(child.id);
      this.terminals.get(child.id)?.close();
      this.terminals.delete(child.id);
      this.threads.delete(child.id);
    }
    for (const [call, turn] of this.spawns) if (turn && dropped(turn)) this.spawns.delete(call);
    if (!this.spawns.size) this.early.clear();
  }

  close(detaching = false) {
    clearInterval(this.timer);
    for (const inventory of this.terminals.values()) inventory.close();
    for (const { work: child } of this.threads.values()) if (!detaching && child.status === "in_progress") this.save({ ...child, status: "interrupted", stopId: undefined });
    this.closed = true;
  }
}
