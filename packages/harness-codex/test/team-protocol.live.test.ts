import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { toCodexInput } from "../src/mapping.ts";
import { CodexRpcError } from "../src/rpc.ts";
import type { TurnStartResponse } from "../src/generated/protocol.ts";
import { failureKind, openCodex } from "./live-app-server.ts";

describe.skipIf(process.env.TERRET_LIVE !== "1")("Codex team protocol", () => {
  it("compares a multi-item userMessage echo with the model's count", async t => {
    const p = await openCodex();
    const clientId = randomUUID();
    const parts = ["How many separate text items are in this user message, including this question? Reply with one digit.", "oak", "pine"];
    const start = await p.rpc.request<TurnStartResponse>("turn/start", { threadId: p.threadId, clientUserMessageId: clientId,
      input: toCodexInput(parts.map(text => ({ type: "text", text })), true), effort: "low" });
    const turn = await p.end(start.turn.id);
    const items = [...start.turn.items, ...p.items.filter(e => e.threadId === p.threadId && e.turnId === turn.id).map(e => e.item), ...turn.items];
    const echo = items.find(i => i.type === "userMessage" && i.clientId === clientId);
    const echoed = echo?.type === "userMessage" ? echo.content.flatMap(x => x.type === "text" ? [x.text] : []) : [];
    const answer = items.findLast(i => i.type === "agentMessage");
    const count = answer?.type === "agentMessage" ? /^\s*(\d+)\s*[.!]?\s*$/.exec(answer.text)?.[1] : undefined;
    console.info("multi-item", { echo: !!echo, items: echoed.length, status: turn.status, count: count ?? null,
      failure: turn.error ? failureKind(turn.error.message) : null });
    expect(echoed.length === parts.length && echoed.every((part, i) => part === parts[i])).toBe(true);
    if (turn.status !== "completed" && p.probe.auth.state === "signed-out") t.skip("Codex signed out; model count unavailable");
    expect(turn.status).toBe("completed");
    expect(count).toBe(String(parts.length));
  }, 120_000);

  it("sends turn/start immediately behind thread/compact/start on the same connection", async () => {
    const p = await openCodex();
    const { turnId } = await p.session.send([{ type: "text", text: "Reply OK." }]);
    const seed = await p.end(turnId!);
    const offset = p.turns.length;
    const clientId = randomUUID();
    // Bypass Terret's Busy gate for this race. Both requests go on the wire before either reply.
    const compact = p.rpc.request("thread/compact/start", { threadId: p.threadId });
    const start = p.rpc.request<TurnStartResponse>("turn/start", { threadId: p.threadId, clientUserMessageId: clientId,
      input: toCodexInput([{ type: "text", text: "Reply OK." }]), effort: "low" });
    const [c, s] = await Promise.allSettled([compact, start]);
    if (c.status !== "fulfilled") throw new Error(`Compaction RPC failed (${failureKind(c.reason)})`);
    await vi.waitUntil(() => p.turns.slice(offset).some(e => e.method === "turn/started"), { timeout: 15_000 });
    const activeIds = new Set(p.turns.slice(offset).filter(e => e.method === "turn/started").map(e => e.turn.id));
    if (s.status === "fulfilled") activeIds.add(s.value.turn.id);
    for (const id of activeIds) await p.end(id);
    const delta = p.turns.slice(offset).filter(e => e.threadId === p.threadId);
    const turnIds = [...new Set(delta.map(e => e.turn.id))];
    const reason = s.status === "rejected" ? s.reason : null;
    console.info("compaction race", { seed: seed.status, start: s.status, code: reason instanceof CodexRpcError ? reason.code : null,
      reason: reason ? failureKind(reason) : null, returnedTurn: s.status === "fulfilled" ? turnIds.indexOf(s.value.turn.id) + 1 : null,
      lifecycle: delta.map(e => [turnIds.indexOf(e.turn.id) + 1, e.method, e.turn.status]),
      items: p.items.filter(e => turnIds.includes(e.turnId) && e.method === "item/started").map(e => [turnIds.indexOf(e.turnId) + 1, e.item.type]),
      echoed: p.items.some(e => e.item.type === "userMessage" && e.item.clientId === clientId) });
    expect(delta.some(e => e.method === "turn/started")).toBe(true);
    if (s.status === "rejected") expect(reason instanceof CodexRpcError).toBe(true);
  }, 240_000);
});
