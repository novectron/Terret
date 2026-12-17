import { TurnLedger, type PushedInput } from "@terret/harness-api";
import type { ThreadItem, Turn } from "./generated/protocol.ts";


/** Codex can report the same user item in notifications and in turn snapshots. */
export class TeamInputs {
  readonly expected = new Map<string, PushedInput>();
  /** Native compact/start has no message id. Its contextCompaction item identifies the turn. */
  compaction?: { id: string; turnId?: string };
  private readonly turns = new Map<string, TurnLedger>();
  private readonly interrupts = new Set<Promise<void>>();

  get busy(): boolean {
    return this.expected.size > 0 || this.interrupts.size > 0 || !!this.compaction;
  }

  observe(turnId: string, item: ThreadItem): void {
    if (item.type === "contextCompaction" && this.compaction) this.compaction.turnId ??= turnId;
    if (item.type !== "userMessage") return;
    let messages = this.turns.get(turnId);
    if (!messages) {
      messages = new TurnLedger();
      this.turns.set(turnId, messages);
    }
    messages.observeNativeItem(item.id, item.clientId, item.clientId ? this.expected.get(item.clientId) : undefined);
    if (item.clientId) this.expected.delete(item.clientId);
  }

  observeTurn(turn: Turn): void {
    for (const item of turn.items) this.observe(turn.id, item);
  }

  fields(turnId: string) {
    const compactId = this.compaction?.turnId === turnId ? this.compaction.id : undefined;
    return (this.turns.get(turnId) ?? new TurnLedger()).fields(compactId);
  }

  completion(turnId: string) {
    const pending = [...this.expected.values()].some(input => input.dispatch && input.turnId === turnId);
    return { ...this.fields(turnId), ...(pending && { dispatchPending: true as const }) };
  }

  finish(turn: Turn): void {
    const stopped = turn.status === "interrupted" || turn.status === "failed";
    if (this.compaction && (this.compaction.turnId === turn.id || (!this.compaction.turnId && stopped && !this.fields(turn.id).dispatchId))) {
      // A stopped native compact can end before publishing its first contextCompaction item.
      this.compaction = undefined;
    }
    this.turns.delete(turn.id);
    // Only the server reconciles delivery once an unechoed steer's target has ended.
    for (const [id, input] of this.expected) {
      if (input.turnId === turn.id && (stopped || !input.dispatch)) this.expected.delete(id);
    }
  }

  async interrupt(stopping: Promise<void>): Promise<{ stillQueued: string[] }> {
    this.interrupts.add(stopping);
    try {
      await stopping;
      return { stillQueued: [] };
    } finally {
      this.interrupts.delete(stopping);
    }
  }

  clear(): void {
    this.compaction = undefined;
    this.expected.clear();
    this.turns.clear();
    this.interrupts.clear();
  }
}
