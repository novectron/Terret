import type { TerretClient } from "@terret/client-sdk";
import { BrowserRequest, BrowserResult, type BrowserPrompt, type BrowserState } from "@terret/protocol";

type Grant = {
  id: string;
  origins: Set<string>;
  request?: { id: string; controller: AbortController };
  question?: { prompt: BrowserPrompt; answer(approved: boolean): void };
};
export type Controls = {
  signal: AbortSignal;
  allowed(url: string): boolean;
  authorize(origin: string): Promise<boolean>;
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
    return {
      access: grant?.origins.size ? "allowed" : paused.has(id) ? "paused" : "off", origins: Array.from(grant?.origins ?? []),
      pending: grant?.question?.prompt,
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
    const ask = (prompt: BrowserPrompt): Promise<boolean> => {
      check();
      if (grant.question) return Promise.resolve(false);
      return new Promise(resolve => {
        const abort = () => answer(false);
        const answer = (approved: boolean) => {
          signal.removeEventListener("abort", abort);
          grant.question = undefined;
          changed(id);
          resolve(approved);
        };
        signal.addEventListener("abort", abort, { once: true });
        grant.question = { prompt, answer };
        changed(id);
      });
    };
    try {
      const result = await execute(input, {
        signal, check, allowed: url => grant.origins.has(new URL(url).origin),
        confirm: (origin, label) => ask({ requestId: crypto.randomUUID(), origin, label }),
        async authorize(origin) {
          check();
          if (grant.origins.has(origin)) return true;
          if (!await ask({ requestId: crypto.randomUUID(), origin, label: "Access this site?", site: true })) return false;
          check();
          grant.origins.add(origin);
          changed(id);
          return true;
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
    void connection.request("browser.host", {}).catch(() => {});
    connection.on("browser.request", raw => {
      const request = BrowserRequest.safeParse(raw);
      if (!request.success || connection !== client) return;
      const { sessionId, grant, requestId, initial, operation } = request.data;
      if (initial && !active.has(sessionId) && operation.op === "tabs" && operation.args.action === "new") {
        if (paused.has(sessionId)) {
          void connection.request("browser.bind", { sessionId, grant, enable: false }).catch(() => {});
          return;
        }
        active.set(sessionId, { id: grant, origins: new Set() });
      }
      void handle(request.data).then(async result => {
        if (client !== connection || active.get(sessionId)?.id !== grant) return;
        await connection.request("browser.reply", { sessionId, grant, requestId, result });
        const current = active.get(sessionId);
        if (current?.id === grant && !current.origins.size && !current.request) revoke(sessionId);
      }).catch(() => { if (active.get(sessionId)?.id === grant) revoke(sessionId); });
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
    const question = active.get(id)?.question;
    if (question?.prompt.requestId === requestId) question.answer(approved);
  }
  return { connect, revoke, state, allow, answer };
}
