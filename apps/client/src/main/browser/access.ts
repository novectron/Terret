import type { TerretClient } from "@terret/client-sdk";
import { BrowserRequest, BrowserResult, type BrowserState } from "@terret/protocol";

type Grant = {
  id: string;
  origins: Set<string>;
  request?: { id: string; controller: AbortController };
  question?: { id: string; label: string; origin: string; answer(approved: boolean): void };
};
export type Controls = {
  signal: AbortSignal;
  allowed(url: string): boolean;
  confirm(origin: string, label: string): Promise<boolean>;
  check(): void;
};
type Execute = (request: BrowserRequest, controls: Controls) => Promise<BrowserResult>;
const cancelled = { error: true, text: "Browser action interrupted. Check the page before retrying." };

export function browserAccess(changed: (id: string) => void, removed: (id: string) => void, execute: Execute) {
  const active = new Map<string, Grant>();
  const paused = new Set<string>();
  let client: TerretClient | undefined;

  function revoke(id: string, take = false) {
    const grant = active.get(id);
    if (!grant && !paused.has(id)) return;
    if (take) paused.add(id);
    else paused.delete(id);
    active.delete(id);
    grant?.request?.controller.abort();
    if (grant && client?.state === "open") {
      void client.request("browser.bind", { sessionId: id, grant: grant.id, enable: false }).catch(() => {});
    }
    changed(id);
  }

  async function allow(id: string, origin: string) {
    if (client?.state !== "open") throw Error("Browser connection unavailable.");
    const origins = new Set(active.get(id)?.origins);
    origins.add(origin);
    revoke(id);
    const grant: Grant = { id: crypto.randomUUID(), origins };
    active.set(id, grant);
    try {
      const { accepted } = await client.request("browser.bind", { sessionId: id, grant: grant.id, enable: true });
      if (!accepted) throw Error("Browser control unavailable.");
    } catch (error) {
      if (active.get(id) === grant) revoke(id);
      throw error;
    }
    changed(id);
  }

  function state(id: string): Pick<BrowserState, "access" | "origins" | "pending"> {
    const grant = active.get(id);
    const prompt = grant?.question;
    return {
      access: grant ? "allowed" : paused.has(id) ? "paused" : "off", origins: Array.from(grant?.origins ?? []),
      pending: prompt && { requestId: prompt.id, label: prompt.label, origin: prompt.origin },
    };
  }

  async function handle(input: BrowserRequest) {
    const { sessionId: id, requestId, expires } = input;
    const grant = active.get(id);
    if (!grant || grant.id !== input.grant || grant.request || Date.now() >= expires) return cancelled;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => controller.abort(), expires - Date.now());
    grant.request = { id: requestId, controller };
    function check() {
      if (signal.aborted || active.get(id) !== grant || Date.now() >= expires) throw Error("Access expired.");
    }
    try {
      const result = await execute(input, {
        signal, check, allowed: url => grant.origins.has(new URL(url).origin),
        confirm(origin, label) {
          check();
          return new Promise(resolve => {
            const abort = () => answer(false);
            function answer(approved: boolean) {
              signal.removeEventListener("abort", abort);
              grant!.question = undefined;
              changed(id);
              resolve(approved);
            }
            signal.addEventListener("abort", abort, { once: true });
            grant.question = { id: crypto.randomUUID(), origin, label, answer };
            changed(id);
          });
        },
      });
      check();
      return BrowserResult.parse(result);
    } catch { return cancelled; }
    finally {
      clearTimeout(timer);
      grant.request = undefined;
      controller.abort();
    }
  }

  function connect(connection: TerretClient) {
    client = connection;
    connection.on("browser.request", raw => {
      const request = BrowserRequest.safeParse(raw);
      if (!request.success || connection !== client) return;
      const { sessionId, grant, requestId } = request.data;
      void handle(request.data).then(result => {
        if (client === connection && active.get(sessionId)?.id === grant)
          return connection.request("browser.reply", { sessionId, grant, requestId, result });
      }).catch(() => revoke(sessionId));
    });
    connection.on("browser.cancel", ({ sessionId, grant, requestId }) => {
      const current = active.get(sessionId);
      if (current?.id === grant && current.request?.id === requestId) current.request.controller.abort();
    });
    connection.on("session.deleted", ({ sessionId }) => removed(sessionId));
    connection.on("session.updated", summary => { if (summary.archived) removed(summary.id); });
    connection.onState(status => {
      if (status !== "closed" || connection !== client) return;
      client = undefined;
      for (const id of active.keys()) revoke(id);
    });
  }

  function answer(id: string, requestId: string, approved: boolean) {
    const prompt = active.get(id)?.question;
    if (prompt?.id === requestId) prompt.answer(approved);
  }
  return { connect, revoke, state, allow, answer };
}
