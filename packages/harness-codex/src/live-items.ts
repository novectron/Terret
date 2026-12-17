import type { HarnessEvent } from "@terret/harness-api";
import { type CompactionItem, type Item } from "@terret/protocol";
import type { ServerNotification, ThreadTokenUsage, Turn } from "./generated/protocol.ts";
import { mapItem, mapUsage, messageQuestion, type AttachmentPreviews } from "./mapping.ts";
import { CodexTurnUsage } from "./turn-usage.ts";

import { keepItemText, openTurnItems, projectItemUpdate } from "./item-projection.ts";

export class LiveItems {
  private readonly items = new Map<string, Item>();
  private beforeCompaction: Pick<CompactionItem, "tokensBefore" | "contextWindow"> = {};
  private readonly previews: AttachmentPreviews = new Map();
  private turnUsage = new CodexTurnUsage();
  private lastPlan?: Extract<Item, { kind: "plan" }>;
  private readonly emit: (event: HarnessEvent) => void;
  private readonly isTeamMember: () => boolean;
  private readonly asyncQuestions: () => boolean;

  constructor(emit: (event: HarnessEvent) => void, isTeamMember: () => boolean, asyncQuestions: () => boolean) {
    this.emit = emit;
    this.isTeamMember = isTeamMember;
    this.asyncQuestions = asyncQuestions;
  }

  get attachmentPreviews() { return this.previews; }

  reset() {
    this.turnUsage = new CodexTurnUsage();
    this.items.clear();
    this.beforeCompaction = {};
    this.lastPlan = undefined;
  }

  startTurn(id: string) { this.turnUsage.start(id); }

  abortCompactions(status: "failed" | "interrupted") {
    for (const [id, item] of this.items) {
      if (item.kind !== "compaction") continue;
      this.items.delete(id);
      this.emit({ type: "item.completed", item: { ...item, status, tokensAfter: undefined, completedAt: Date.now() } });
    }
    this.beforeCompaction = {};
  }

  changes(itemId: string) {
    const item = this.items.get(itemId);
    return item?.kind === "tool" && item.changes.length ? item.changes : undefined;
  }

  rememberPlan(turnId: string | null, text: string, itemId: string | null) {
    if (this.lastPlan?.turnId !== turnId || this.lastPlan?.text !== text) {
      this.lastPlan = { kind: "plan", id: itemId ?? "plan-" + turnId, turnId,
        text, status: "completed", startedAt: null, completedAt: Date.now() };
      this.items.set(this.lastPlan.id, this.lastPlan);
      this.emit({ type: "item.completed", item: this.lastPlan });
    }
    return this.lastPlan.id;
  }

  declinePlan(itemId: string) {
    const plan = this.items.get(itemId) ?? (this.lastPlan?.id === itemId ? this.lastPlan : undefined);
    if (plan?.kind !== "plan") return;
    const settled = { ...plan, status: "declined" as const, completedAt: Date.now() };
    if (this.lastPlan?.id === itemId) this.lastPlan = settled;
    if (this.items.has(itemId)) this.items.set(itemId, settled);
    this.emit({ type: "item.completed", item: settled });
  }

  settleTurn(turn: Turn) {
    // The final snapshot can settle items or supply rows missing from the live transcript.
    for (const raw of turn.items) {
      const previous = this.items.get(raw.id);
      if (!(raw.type === "reasoning" && previous) &&
        !(raw.type === "agentMessage" && (raw.phase === "final_answer" || !this.isTeamMember())) &&
        !(!this.isTeamMember() && (raw.type === "plan" || raw.type === "exitedReviewMode"))) continue;
      let item = mapItem(raw, turn.id, "completed");
      if (item && !this.isTeamMember()) item = keepItemText(item, previous);
      if (item?.kind === "reasoning") {
        this.items.delete(raw.id);
        this.emit({ type: "item.completed", item: item });
      } else if (item?.kind === "assistant_message") {
        this.items.delete(raw.id);
        const prior = previous?.kind === item.kind ? previous : undefined;
        if (this.isTeamMember() && prior?.status === "completed") {
          if (item.finalAnswer !== undefined && item.finalAnswer !== prior.finalAnswer)
            this.emit({ type: "item.completed", item: { ...prior, finalAnswer: item.finalAnswer } });
        } else {
          const solo = !this.isTeamMember() && prior;
          this.emit({ type: "item.completed", item: { ...item, ...(solo && { finalAnswer: item.finalAnswer ?? solo.finalAnswer }),
            text: item.text || prior?.text || "", startedAt: item.startedAt ?? previous?.startedAt ?? null,
            completedAt: item.completedAt ?? (solo ? solo.completedAt : null) ?? Date.now() } });
        }
      } else if (item?.kind === "plan" || item?.kind === "notice") {
        this.items.delete(raw.id);
        const status = previous && previous.status !== "in_progress" ? previous.status : turn.status === "completed" ? "completed" : "interrupted";
        const settled: Item = { ...item, status, startedAt: item.startedAt ?? previous?.startedAt ?? null,
          completedAt: item.completedAt ?? previous?.completedAt ?? null };
        if (settled.kind === "plan") this.lastPlan = settled;
        this.emit({ type: "item.completed", item: settled });
      }
    }
    if (this.asyncQuestions()) for (const raw of turn.items) {
      const question = messageQuestion(raw, turn.id);
      if (question) this.emit({ type: "item.completed", item: question });
    }
    // Anything the server left open is finished now.
    for (const item of openTurnItems(this.items.values(), turn.id)) {
      const status = turn.status === "completed" ? "completed" : "interrupted";
      const done: Item = item.kind === "compaction"
        ? this.withCompactionUsage({ ...item, status: turn.status === "failed" ? "failed" : status, error: turn.error?.message, completedAt: Date.now() })
        : { ...item, status };
      this.emit({ type: "item.completed", item: done });
    }
    for (const [id, item] of this.items) if (item.turnId === turn.id) this.items.delete(id);
  }

  item(n: Extract<ServerNotification, { method: "item/started" | "item/completed" }>, turnId: string | null) {
    const phase = n.method === "item/started" ? "started" : "completed";
    const rawItem = n.params.item;
    let item = mapItem(rawItem, turnId, phase, this.isTeamMember(), this.previews);
    if (!item) return;
    const previous = this.items.get(item.id);
    if (!this.isTeamMember()) item = keepItemText(item, previous);
    if (item.kind === "assistant_message") {
      const start = n.method === "item/started" ? n.params.startedAtMs : undefined;
      const end = n.method === "item/completed" ? n.params.completedAtMs : undefined;
      item = { ...item, finalAnswer: item.finalAnswer ?? (previous?.kind === item.kind ? previous.finalAnswer : undefined),
        startedAt: item.startedAt ?? previous?.startedAt ?? start ?? (phase === "started" ? Date.now() : null),
        completedAt: item.completedAt ?? end ?? (phase === "completed" ? Date.now() : null) };
    }
    if (item.kind === "plan" && previous?.kind === "plan" && previous.status === "declined") item = { ...item, status: "declined" };
    if (item.kind === "plan" && phase === "completed") this.lastPlan = item;
    if (item.kind === "compaction") item = this.withCompactionUsage(item);
    // The turn snapshot may supply the final-answer phase after the item has completed.
    if (phase === "started" || item.kind === "assistant_message" || item.kind === "plan" || item.kind === "notice" && item.reviewFindings)
      this.items.set(item.id, item);
    else this.items.delete(item.id);
    const clientMessageId = rawItem.type === "userMessage" ? rawItem.clientId : undefined;
    this.emit({ type: phase === "started" ? "item.started" : "item.completed", item, ...(clientMessageId && { clientMessageId }) });
    const question = this.asyncQuestions() && messageQuestion(rawItem, turnId);
    if (question) this.emit({ type: "item.completed", item: question });
  }

  notify(n: ServerNotification, turnId: string | null) {
    if (n.method === "thread/tokenUsage/updated") this.onTokenUsage(n.params.tokenUsage, turnId);
    else projectItemUpdate(n, turnId, this.items, this.emit);
  }

  private onTokenUsage(raw: ThreadTokenUsage, turnId: string | null): void {
    const usage = mapUsage(raw);
    const open = [...this.items.values()].filter((i): i is CompactionItem => i.kind === "compaction");
    const sameTurn = open.filter(i => i.turnId === turnId);
    const contextWindow = usage.contextWindow ?? undefined;
    const tokens = usage.contextTokens ?? undefined;
    this.beforeCompaction = { tokensBefore: open.length ? undefined : tokens, contextWindow };
    // Usage names only a turn, so it can measure at most one open compaction there.
    const tokensAfter = turnId !== null && sameTurn.length === 1 ? tokens : undefined;
    for (const item of sameTurn) {
      this.items.set(item.id, { ...item, tokensAfter, contextWindow: contextWindow ?? item.contextWindow });
    }
    this.emit({ type: "usage.updated", usage, turn: turnId ? this.turnUsage.update(turnId, raw) : undefined });
  }

  /** Codex reports recomputed usage before item/completed. A later model call already measures different history. */
  private withCompactionUsage(item: CompactionItem): CompactionItem {
    const stored = this.items.get(item.id);
    const prior = stored?.kind === "compaction" ? stored : undefined;
    if (item.status === "in_progress") {
      if (prior) return prior;
      const started = { ...item, ...this.beforeCompaction };
      this.beforeCompaction = { contextWindow: started.contextWindow };
      return started;
    }
    const tokensAfter = item.status === "completed" ? prior?.tokensAfter : undefined;
    const contextWindow = prior?.contextWindow ?? this.beforeCompaction.contextWindow;
    this.beforeCompaction = { tokensBefore: tokensAfter, contextWindow };
    return { ...item, startedAt: prior?.startedAt ?? item.startedAt, tokensBefore: prior?.tokensBefore, tokensAfter, contextWindow };
  }

}
