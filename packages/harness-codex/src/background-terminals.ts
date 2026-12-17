import { cursorPages } from "@terret/harness-api";
import type { ChildWork } from "@terret/protocol";
import type { ThreadBackgroundTerminalsListResponse } from "./generated/protocol.ts";
import { terminatedNotice } from "./runtime-notices.ts";
import { type CodexRpc } from "./rpc.ts";

const terminate = "thread/backgroundTerminals/terminate";

export async function listBackgroundTerminals(rpc: CodexRpc, threadId: string) {
  const terminals: ThreadBackgroundTerminalsListResponse["data"] = [];
  const pages = cursorPages(cursor => rpc.call("thread/backgroundTerminals/list",
    { threadId, cursor }, AbortSignal.timeout(5000)));
  for await (const page of pages) terminals.push(...page);
  return terminals;
}

/** Inventory belongs to a single thread. A completed command item can still own a background process. */
export class BackgroundTerminals {
  private polling?: Promise<void>;
  private readonly stopping = new Map<string, Promise<void>>();
  private readonly settledDuringPoll = new Set<string>();
  private closed = false;
  private timer?: NodeJS.Timeout;
  private active = new Map<string, ChildWork>();
  private recentCommand = false;
  private origins = new Map<string, string>();
  private readonly rpc: CodexRpc;
  private readonly threadId: string;
  private readonly save: (work: ChildWork) => void;
  constructor(rpc: CodexRpc, threadId: string, save: (work: ChildWork) => void) {
    this.rpc = rpc;
    this.threadId = threadId;
    this.save = save;
  }

  command(itemId: string, turnId: string) {
    if (this.closed) return;
    this.recentCommand = true;
    this.origins.set(itemId, turnId);
    void this.refresh();
  }

  refresh() {
    if (this.closed) return;
    return this.polling ??= this.poll().finally(() => { this.polling = undefined; });
  }

  private async poll() {
    clearTimeout(this.timer);
    const checkAgain = this.recentCommand;
    this.recentCommand = false;
    try {
      const seen = new Set<string>();
      const terminals = await listBackgroundTerminals(this.rpc, this.threadId);
      if (this.closed) return;
      for (const terminal of terminals) {
        const id = JSON.stringify(["terminal", this.threadId, terminal.processId]);
        seen.add(id);
        if (this.stopping.has(id) || this.settledDuringPoll.has(id)) continue;
        const rootTurnId = this.origins.get(terminal.itemId) ?? null;
        const child: ChildWork = { id, kind: "terminal", processId: terminal.processId, parentId: this.threadId, parentItemId: terminal.itemId, cwd: terminal.cwd,
          parentTurnId: rootTurnId, rootTurnId, title: terminal.command, status: "in_progress", stopId: terminal.processId };
        if (!this.active.has(id) || this.active.get(id)?.rootTurnId !== rootTurnId) this.save(child);
        this.active.set(id, child);
      }
      for (const [id, child] of this.active) if (!seen.has(id) && !this.stopping.has(id)) this.finish(child, "completed");
    } catch {
      // A failed list says nothing about whether a process is still running.
    } finally {
      this.settledDuringPoll.clear();
      if (!this.closed && (this.active.size || checkAgain || this.recentCommand)) {
        this.timer = setTimeout(() => void this.refresh(), 3000).unref();
      }
    }
  }

  private finish(child: ChildWork, status: "interrupted" | "completed") {
    this.active.delete(child.id);
    this.save({ ...child, stopId: undefined, status });
  }

  owns(id: string) { return this.active.has(id); }

  stop(id: string, processId: string, notice: (item: ReturnType<typeof terminatedNotice>) => void) {
    const child = this.active.get(id);
    if (!child || child.stopId !== processId) throw new Error("This background terminal is no longer running");
    let stopping = this.stopping.get(id);
    if (!stopping) {
      stopping = this.terminate(child, processId, notice).finally(() => this.stopping.delete(id));
      this.stopping.set(id, stopping);
    }
    return stopping;
  }

  private async terminate(child: ChildWork, processId: string, notice: (item: ReturnType<typeof terminatedNotice>) => void) {
    const response = await this.rpc.call(terminate, { threadId: this.threadId, processId });
    if (this.closed) return;
    if (this.polling) this.settledDuringPoll.add(child.id);
    this.finish(child, response.terminated ? "interrupted" : "completed");
    if (response.terminated) notice(terminatedNotice(processId, child.parentTurnId));
  }

  async stopTurn(turnId: string, notice: (item: ReturnType<typeof terminatedNotice>) => void, warn: (error: unknown) => void) {
    if (![...this.origins.values()].includes(turnId)) return;
    await this.polling;
    await this.refresh();
    await Promise.all([...this.active.values()].filter(child => child.parentTurnId === turnId).map(async child => {
      try { await this.stop(child.id, child.stopId!, notice); }
      catch (error) { warn(error); }
    }));
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    for (const child of this.active.values()) this.finish(child, "interrupted");
  }
}
