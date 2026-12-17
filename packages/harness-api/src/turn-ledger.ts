import type { TurnKind } from "@terret/protocol";

export type PushedInput = { kind: "fabric" | "private" | "other"; dispatch: boolean; turnId?: string };

/** The native event stream decides when a dispatch is binding. Echoes keep arrival order. */
export class TurnLedger {
  private readonly echoes = new Map<string, PushedInput | undefined>();
  private readonly untagged = new Set<string>();

  observe(id: string, input?: PushedInput) {
    if (!this.echoes.has(id)) this.echoes.set(id, input);
  }

  observeNativeItem(id: string, clientId?: string | null, input?: PushedInput) {
    if (!clientId) this.untagged.add(id);
    else {
      this.untagged.delete(id);
      this.observe(clientId, input);
    }
  }

  fields(dispatchId?: string, fixed = false) {
    const dispatches = [...this.echoes].filter(([, input]) => input?.dispatch);
    if (!fixed) dispatchId = dispatches[0]?.[0] ?? dispatchId;
    let kind: TurnKind = (dispatchId && this.echoes.get(dispatchId)?.kind) || "other";
    if (dispatchId && (this.untagged.size || [...this.echoes].some(([id, input]) => id !== dispatchId && input?.kind !== "fabric")))
      kind = "mixed";
    return {
      ...(dispatchId && { dispatchId }), kind, echoed: [...this.echoes.keys()],
      folded: dispatches.map(([id]) => id).filter(id => id !== dispatchId),
    };
  }
}
