import type { TurnUsage } from "@terret/protocol";
import type { ThreadTokenUsage } from "./generated/protocol.ts";

type Counts = ThreadTokenUsage["total"];

/** A turn can make multiple model calls. Keep its starting counters fixed across updates. */
export class CodexTurnUsage {
  private previous?: Counts;
  private baseline?: Partial<Counts>;
  private turnId?: string;

  start(turnId: string): void {
    if (this.turnId === turnId) return;
    this.turnId = turnId;
    this.baseline = undefined;
  }

  update(turnId: string, { last, total }: ThreadTokenUsage): TurnUsage | undefined {
    // A resumed thread may report the last saved turn before starting a new one.
    if (turnId !== this.turnId) {
      if (!this.turnId) this.previous = total;
      return;
    }
    if (!this.baseline || (this.previous && total.totalTokens < this.previous.totalTokens)) {
      this.baseline = {};
      for (const key of Object.keys(total) as (keyof Counts)[]) {
        const previous = this.previous?.[key];
        // On attach the thread may already have history. Only its last call is attributable.
        this.baseline[key] = previous != null && previous <= total[key] ? previous
          : last[key] != null ? total[key] - last[key] : undefined;
      }
    }
    this.previous = total;
    const delta = (key: keyof Counts) => {
      const start = this.baseline?.[key];
      return start != null && total[key] >= start ? total[key] - start : undefined;
    };
    return { turnId, inputTokens: delta("inputTokens"), cachedInputTokens: delta("cachedInputTokens"),
      cacheWriteTokens: delta("cacheWriteInputTokens"), outputTokens: delta("outputTokens"),
      reasoningTokens: delta("reasoningOutputTokens"), totalTokens: delta("totalTokens") };
  }
}
