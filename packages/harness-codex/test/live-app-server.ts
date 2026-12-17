import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionConfig } from "@terret/harness-api";
import { onTestFinished, vi } from "vitest";
import { CodexHarness } from "../src/harness.ts";
import { CodexRpc } from "../src/rpc.ts";
import type { ItemStartedNotification, TurnCompletedNotification } from "../src/generated/protocol.ts";

/** Tap the real adapter's connection. This preserves the normal MCP launch, including shell exclusions. */
export async function openCodex(config: Partial<SessionConfig> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "terret-codex-team-"));
  const harness = new CodexHarness({ log() {} });
  onTestFinished(async () => {
    await harness.dispose();
    rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  });
  const probe = await harness.probe();
  console.info("Codex", probe.version, probe.auth.state);
  if (!probe.installed) throw new Error("Codex CLI missing");
  const items: (ItemStartedNotification & { method: string; at: number })[] = [];
  const turns: (TurnCompletedNotification & { method: string; at: number })[] = [];
  const requests: { method: string; turnId?: string; terret: boolean }[] = [];
  let rpc: CodexRpc | undefined;
  const listen = CodexRpc.prototype.onNotification;
  const notifications = vi.spyOn(CodexRpc.prototype, "onNotification").mockImplementation(function (this: CodexRpc, handler) {
    rpc = this;
    return listen.call(this, (method, params) => {
      if (method === "item/started" || method === "item/completed") items.push({ ...params as ItemStartedNotification, method, at: performance.now() });
      if (method === "turn/started" || method === "turn/completed") turns.push({ ...params as TurnCompletedNotification, method, at: performance.now() });
      handler(method, params);
    });
  });
  const serve = CodexRpc.prototype.onRequest;
  const serverRequests = vi.spyOn(CodexRpc.prototype, "onRequest").mockImplementation(function (this: CodexRpc, handler) {
    serve.call(this, (method, params, id) => {
      const p = params as { turnId?: string; serverName?: string };
      requests.push({ method, turnId: p.turnId, terret: p.serverName === "terret" });
      return handler(method, params, id);
    });
  });
  try {
    const session = await harness.createSession({ cwd, mode: "ask", effort: "low", role: "teamMember",
      ...config, extraArgs: ["-c", 'model_reasoning_effort="low"', ...config.extraArgs ?? []] });
    onTestFinished(() => session.close());
    void (async () => {
      for await (const e of session.events()) {
        if (e.type !== "request.opened") continue;
        const allow = e.request.kind === "mcp_elicitation" && e.request.server === "terret" && e.request.mode === "form";
        await session.respond(e.request.id, { kind: "decision", decision: allow ? "allow" : "deny" });
      }
    })();
    if (!rpc) throw new Error("No app-server connection");
    const threadId = session.handle().nativeId;
    const ended = (id: string) => turns.find(e => e.method === "turn/completed" && e.threadId === threadId && e.turn.id === id)?.turn;
    async function end(id: string) {
      if (probe.auth.state === "signed-out" && !await vi.waitUntil(() => ended(id), { timeout: 5000 }).catch(() => undefined)) {
        console.info("No terminal frame within 5 s while signed out; interrupting probe turn");
        await rpc!.request("turn/interrupt", { threadId, turnId: id });
      }
      return vi.waitUntil(() => ended(id), { timeout: 90_000, interval: 50 });
    }
    return { session, rpc: rpc as CodexRpc, probe, threadId, items, turns, requests, end };
  } finally {
    notifications.mockRestore();
    serverRequests.mockRestore();
  }
}

/** CLI errors sometimes include request headers. Report only known diagnostic categories. */
export function failureKind(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/401|unauthorized|not logged|not signed|authentication|api key|sign in/i.test(message)) return "authentication";
  if (/compact/i.test(message)) return "compaction";
  if (/network|connect|stream disconnected/i.test(message)) return "connection";
  if (/429|quota|usage limit/i.test(message)) return "rate limit";
  return "other";
}
