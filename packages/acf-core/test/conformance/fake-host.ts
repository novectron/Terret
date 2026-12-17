import { testToolHost, type ToolCallOptions } from "../tool-host.ts";
import type { TeamToolName } from "@terret/acf-agent";
import { createHost, type Delivery, type Host, type JsonValue, type Kernel, type OutboxEffect, type Result,
  type TurnKind, type TurnOutcome, type UserAction } from "@terret/acf-core";

export function success(result: Result) {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

export function deliveries(effects: OutboxEffect[]): Delivery[] {
  return effects.filter(effect => effect.kind === "deliver").map(effect => effect.payload);
}

type AgentCall = (name: TeamToolName, args?: Record<string, unknown>, key?: string) => JsonValue;

/** Scripts see the same text results, outbox and turn receipts as an external host. */
export function fakeHost(kernel: Kernel & { host?: Host }) {
  const host = kernel.host ?? createHost(kernel);
  const transport = testToolHost(kernel);
  let sequence = 0;

  function drain() {
    const effects = kernel.drainOutbox();
    kernel.ackOutbox(effects.map(effect => effect.id));
    return effects;
  }

  function tool(agent: string, name: TeamToolName, args: Record<string, unknown> = {}, options?: ToolCallOptions): JsonValue {
    let result = transport.callTool(agent, name, args, options);
    if (result.isError && result.content.startsWith("unread_items:")) result = transport.callTool(agent, name, args, options);
    if (result.isError) throw new Error(result.content);
    return JSON.parse(result.content) as JsonValue;
  }

  function startTurn(agent: string, kind: TurnKind, delivery?: Delivery) {
    if (delivery && (delivery.agent !== agent || delivery.mode === "steer")) throw new Error("Expected this agent's starting delivery.");
    const turnId = `turn-${++sequence}`;
    const items = delivery?.items ?? [];
    const startedWith = items.map(item => item.id);
    // An unthreaded notice among the starts also precludes a single default thread.
    const turnThreads = items.every(item => item.thread !== null) ? items.map(item => item.thread!) : [];
    success(host.turnStarted(agent, turnId, delivery?.dispatchId ?? null, kind));
    const call: AgentCall = (name, args, key) => tool(agent, name, args, { turnThreads, key });
    return {
      call,
      end(outcome: TurnOutcome = "completed", finalKind = kind) {
        success(host.turnEnded(agent, turnId, outcome, finalKind, startedWith));
      },
    };
  }

  return {
    host, drain, tool, startTurn,
    add(agent: string, displayName: string) {
      success(kernel.dispatch({ actor: { kind: "host" }, op: "participants.add", args: { id: agent, displayName, userName: "User" } }));
    },
    user: (action: UserAction) => success(host.userAction(action)),
    post: (text: string) => success(host.userAction({ type: "post", thread: "general", text })),
    advance(ms = 2000) {
      success(host.advance(ms));
      return drain();
    },
    play(delivery: Delivery, script?: (call: AgentCall) => void, end?: { kind?: TurnKind; outcome?: TurnOutcome }) {
      const turn = startTurn(delivery.agent, "fabric", delivery);
      script?.(turn.call);
      turn.end(end?.outcome, end?.kind);
    },
  };
}
