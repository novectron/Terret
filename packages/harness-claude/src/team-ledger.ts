import { TurnLedger, type PushedInput } from "@terret/harness-api";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { UserInputOptions } from "@terret/protocol";

export type ReplyFrame = Extract<SDKMessage, { type: "assistant" | "stream_event" }>;
export type TurnFrame = ReplyFrame | Extract<SDKMessage, { type: "result" }>;

export function echoedUuids(frame: TurnFrame): string[] {
  return frame.user_message_uuids ?? (frame.user_message_uuid ? [frame.user_message_uuid] : []);
}

/** Keeps each input's origin through the result, even if an interrupt prunes it first. */
export class TurnBinding {
  readonly pushed: Map<string, PushedInput>;
  private expected: Map<string, PushedInput>;
  private readonly ledger = new TurnLedger();
  private decided = false;
  dispatchId?: string;
  private readonly compaction?: string;

  constructor(expected: Map<string, PushedInput>, compaction?: string) {
    this.expected = expected;
    this.pushed = new Map(expected);
    this.compaction = compaction;
  }

  replaceQueue(expected: Map<string, PushedInput>) {
    this.expected = expected;
  }

  /** Register the expected echo only after the delivery has been validated. */
  expectInput(uuid: string, options?: UserInputOptions, priority?: "next") {
    const origin: PushedInput = { kind: options?.origin ?? "private", dispatch: priority === undefined };
    // A local /compact can finish without ever producing a model message echo.
    if (uuid !== this.compaction) this.expected.set(uuid, origin);
    this.pushed.set(uuid, origin);
  }

  observe(frame: TurnFrame): void {
    const ids = echoedUuids(frame);
    if (this.compaction && ids.includes(this.compaction)) this.confirmCompaction();
    if (!this.decided && (frame.type === "assistant" || (frame.type === "stream_event" && ids.length > 0))) {
      this.decided = true;
      this.dispatchId = ids.find((id) => this.pushed.get(id)?.dispatch);
    }
    for (const id of ids) {
      this.expected.delete(id);
      this.ledger.observe(id, this.pushed.get(id));
    }
  }

  confirmCompaction(): void {
    if (!this.compaction) return;
    this.decided = true;
    this.dispatchId = this.compaction;
  }

  get observedKind() {
    return this.decided ? this.fields().kind : undefined;
  }

  /** Each event gets its own snapshot as later tool rounds can add echoes. */
  fields() {
    return this.ledger.fields(this.dispatchId, true);
  }
}
