import type { OpenCodeEvent, SessionInfo, TokenUsageInfo } from "@opencode/client";
import type { TurnUsage, Usage } from "@terret/protocol";
import { qualified } from "./catalog.ts";

function amounts({ input, output, reasoning, cache }: TokenUsageInfo) {
  const inputTokens = input + cache.read + cache.write;
  return { inputTokens, cachedInputTokens: cache.read, cacheWriteTokens: cache.write,
    outputTokens: output, reasoningTokens: reasoning, totalTokens: inputTokens + output + reasoning };
}

type UsageEvent = Extract<OpenCodeEvent, { type: "session.usage.updated" | "session.step.started" | "session.step.ended" | "session.step.failed" }>;

// A step measures one model call. Session usage is cumulative across calls and resumes.
export class UsageTracker {
  readonly limits = new Map<string, number>();
  private model?: string;
  private context: Pick<Usage, "contextTokens" | "contextReadAt"> = { contextTokens: null };
  private previous!: Pick<SessionInfo, "tokens" | "cost">;
  private baseline!: Pick<SessionInfo, "tokens" | "cost">;

  resume(info: SessionInfo) {
    this.previous = info;
    this.model = info.model && qualified(info.model);
  }

  begin() { this.baseline = this.previous; }

  observe(event: UsageEvent, turnId?: string) {
    if (event.type === "session.step.started") {
      this.model = qualified(event.data.model);
      return;
    }
    if (event.type !== "session.usage.updated") {
      if (event.data.tokens) this.context = { contextTokens: amounts(event.data.tokens).totalTokens, contextReadAt: event.created };
      return;
    }
    this.previous = event.data;
    const current = amounts(event.data.tokens);
    const usage: Usage = { ...current, ...this.context, cost: { amount: event.data.cost, currency: "USD" },
      contextWindow: this.limits.get(this.model ?? "") ?? null };
    if (!turnId) return { usage };
    const start = amounts(this.baseline.tokens);
    const turn: TurnUsage = { turnId, costUsd: event.data.cost - this.baseline.cost };
    for (const key of Object.keys(current) as (keyof typeof current)[]) turn[key] = current[key] - start[key];
    return { usage, turn };
  }
}
