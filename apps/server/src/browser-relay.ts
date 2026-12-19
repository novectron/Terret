import { randomUUID } from "node:crypto";
import { BrowserRequest, type BrowserOperation, type BrowserResult } from "@terret/protocol";
import type { Connection } from "./connection.ts";
import type { Router } from "./router.ts";

type Binding = { client: Connection; grant: string; pending?: { id: string; finish(result?: BrowserResult): void } };
const unavailable = { text: "Browser unavailable or paused. Stop and return control to the user.", error: true };

export class BrowserRelay {
  private readonly bindings = new Map<string, Binding>();
  private host?: Connection;
  private readonly owner: (clientId: string) => Connection | undefined;
  private readonly available: (sessionId: string) => boolean;

  constructor(router: Router, owner: (clientId: string) => Connection | undefined, available: (sessionId: string) => boolean) {
    this.owner = owner;
    this.available = available;
    router.handle("browser.host", (_, { clientId }) => {
      const client = this.owner(clientId);
      if (!client || this.host && this.host !== client) return { accepted: false };
      this.host = client;
      return { accepted: true };
    });
    router.handle("browser.bind", ({ sessionId, grant, enable }, { clientId }) => {
      const client = this.owner(clientId);
      const existing = this.bindings.get(sessionId);
      if (!client || existing && existing.client !== client) return { accepted: false };
      if (!enable) {
        if (existing?.grant === grant) this.revoke(sessionId);
        return { accepted: true };
      }
      if (!this.available(sessionId)) return { accepted: false };
      this.revoke(sessionId);
      this.bindings.set(sessionId, { client, grant });
      return { accepted: true };
    });
    router.handle("browser.reply", ({ sessionId, grant, requestId, result }, { clientId }) => {
      const binding = this.bindings.get(sessionId);
      if (!binding || binding.client.id !== clientId || binding.grant !== grant || binding.pending?.id !== requestId)
        return { accepted: false };
      binding.pending.finish(this.available(sessionId) ? result : undefined);
      return { accepted: true };
    });
  }

  revoke(sessionId: string) {
    this.bindings.get(sessionId)?.pending?.finish();
    this.bindings.delete(sessionId);
  }

  disconnect(clientId: string) {
    if (this.host?.id === clientId) this.host = undefined;
    for (const [id, binding] of this.bindings) if (binding.client.id === clientId) this.revoke(id);
  }

  async invoke(sessionId: string, operation: BrowserOperation, current: () => boolean): Promise<BrowserResult> {
    if (!current() || !this.available(sessionId)) return unavailable;
    let binding = this.bindings.get(sessionId);
    const initial = !binding;
    if (!binding) {
      if (!this.host || operation.op !== "tabs") return unavailable;
      if (operation.args.action === "list") return { text: "[]" };
      if (operation.args.action !== "new" || !operation.args.url) return unavailable;
      // Route the question to the desktop. Only the desktop can grant an origin.
      binding = { client: this.host, grant: randomUUID() };
      this.bindings.set(sessionId, binding);
    }
    if (binding.pending) return { error: true, text: "Wait for the current browser action to finish." };
    const identity = { sessionId, grant: binding.grant, requestId: randomUUID() };
    const timeout = 45_000;
    const request = BrowserRequest.parse({ ...identity, operation, expires: Date.now() + timeout, initial: initial || undefined });
    return new Promise(resolve => {
      const timer = setTimeout(() => binding.pending?.finish(), timeout);
      binding.pending = { id: identity.requestId, finish: result => {
        clearTimeout(timer);
        binding.pending = undefined;
        if (!result) binding.client.notify("browser.cancel", identity);
        resolve(result && current() ? result : unavailable);
      } };
      binding.client.notify("browser.request", request);
    });
  }
}
