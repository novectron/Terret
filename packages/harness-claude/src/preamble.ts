import { createHash } from "node:crypto";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { SessionConfig } from "@terret/harness-api";
import type { PushedInput } from "@terret/harness-api";
import type { TurnFrame } from "./team-ledger.ts";
import { echoedUuids } from "./team-ledger.ts";

type Delivery = { id: string; echoed?: boolean; record(turnId: string | null): void };

export class ClaudePreamble {
  private delivery?: Delivery;
  private readonly nativeSolo: string | undefined;
  private nativeAppend: boolean;

  constructor(nativeSolo: string | undefined, nativeAppend: boolean, retry?: ClaudePreamble) {
    this.nativeSolo = nativeSolo;
    this.nativeAppend = nativeAppend;
    this.delivery = retry?.delivery;
  }

  get inputId() { return this.delivery?.id; }

  prepend(config: SessionConfig, sessionId: string, message: SDKUserMessage) {
    const content = message.message.content;
    if (this.delivery || !message.uuid || !Array.isArray(content) || !content.length) return;
    // Claude parses slash commands itself on private messages.
    if (!message.client_composed && content.some(b => b.type === "text" && b.text.trimStart().startsWith("/"))) return;
    const nativeAppend = this.nativeAppend && this.nativeSolo === config.soloInstructions?.();
    const state = config.instructionState;
    if (!state) return;
    const saved = state.read(sessionId);
    let record: Delivery["record"];
    if (config.teamInstructions || config.soloInstructions || saved) {
      const rules = state.rules();
      const version = createHash("sha256").update(rules).digest("hex");
      if (saved?.version === version && saved.turnId && (nativeAppend || saved.viaPrompt)) return;
      record = turn => state.save(sessionId, version, turn, !nativeAppend);
      record(null);
      if (!nativeAppend) content.unshift({ type: "text", text: `<terret_instructions>\n${rules}\n</terret_instructions>` });
    } else {
      if (!state.enabled || state.source()) return;
      const text = state.core();
      if (!text) return;
      content.unshift({ type: "text", text });
      record = state.saveSource;
    }
    this.delivery = { id: message.uuid, record };
  }

  observe(frame: TurnFrame) {
    if (!this.delivery) return;
    const ids = echoedUuids(frame);
    if (ids.length) this.delivery.echoed ||= ids.includes(this.delivery.id);
  }

  prune(id: string) {
    if (this.delivery?.id === id && !this.delivery.echoed) this.delivery = undefined;
  }

  finish(turnId: string, completed: boolean, expected?: ReadonlyMap<string, PushedInput>) {
    const delivery = this.delivery;
    if (!delivery) return;
    // A private turn can finish without an echo on its result.
    const carried = delivery.echoed ?? (!expected && delivery.id === turnId);
    if (carried && completed) delivery.record(turnId);
    // A steer absent from this turn's UUIDs can still be batched into the next one.
    const queued = expected ? expected.has(delivery.id) : completed && delivery.echoed === false;
    if (queued) delivery.echoed = undefined;
    else this.delivery = undefined;
  }

  reset(config: SessionConfig, sessionId: string) {
    this.delivery = undefined;
    this.nativeAppend = false;
    config.instructionState?.invalidate(sessionId);
    config.instructionState?.saveSource(null);
  }

  discard() { this.delivery = undefined; }
}
