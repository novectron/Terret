import { createKernel, type Actor, type DeliveryItem, type DeliveryMode, type KernelOptions } from "../src/index.ts";

export const user = { kind: "user" } as const, host = { kind: "host" } as const;
export const mira = { kind: "agent", id: "m" } as const, theo = { kind: "agent", id: "t" } as const;
type Delivery = { agent: string; mode: DeliveryMode; items: DeliveryItem[]; dispatchId: string };
type Status = {
  unread: string[]; unreadCount: number; obligations: { ref: string; state: string }[];
  attention: { thread: string; preference: string | null; follow: boolean }[];
};

/** Drive the synchronous host boundary with the same injectable clock and sequence as the kernel tests. */
export function testTeam(options: Partial<KernelOptions> = {}) {
  let sequence = 0;
  const kernel = createKernel({ file: ":memory:", clock: () => 100, ids: () => `id-${++sequence}`, ...options });
  const call = (actor: Actor, op: string, args: unknown = {}, key?: string) => kernel.dispatch({ actor, op, args, key });
  function informedCall(actor: Actor, op: string, args: unknown = {}, key?: string) {
    const result = call(actor, op, args, key);
    return !result.ok && result.error.code === "unread_items" ? call(actor, op, args, key) : result;
  }
  function ok(actor: Actor, op: string, args: unknown = {}, key?: string) {
    const result = informedCall(actor, op, args, key);
    if (!result.ok) throw new Error(`${op}: ${result.error.message}`);
    return result.value;
  }
  function deliveries(agent?: string): Delivery[] {
    const effects = kernel.drainOutbox();
    kernel.ackOutbox(effects.map(effect => effect.id));
    return effects.filter(effect => effect.kind === "deliver").map(effect => effect.payload as Delivery)
      .filter(delivery => agent === undefined || delivery.agent === agent);
  }
  return {
    kernel, call, informedCall, ok, deliveries,
    add: (id: string, displayName: string, role = "Contributor") => ok(host, "participants.add", { id, displayName, role, userName: "User" }),
    post: (actor: Actor, text: string, thread = "general", args = {}) => ok(actor, "messages.send", { thread, text, ...args }),
    status: (actor: Actor = mira) => ok(actor, "my_status", {}, "status") as Status,
    presence: (state: string, agent = "m", background = false) => ok(host, "host.setPresence", { agent, state, background }),
    tick: (ms = 2000) => ok(host, "host.advance", { ms }),
    start: (turnId: string, dispatch: Delivery | null, kind = "fabric") =>
      ok(host, "host.turnStarted", { agent: "m", turnId, dispatchId: dispatch?.dispatchId ?? null, kind }),
    end: (turnId: string, startedWith: string[], outcome = "completed", kind = "fabric") =>
      ok(host, "host.turnEnded", { agent: "m", turnId, kind, outcome, startedWith }),
  };
}
