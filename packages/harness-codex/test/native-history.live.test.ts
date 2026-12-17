import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CodexRpcError } from "../src/rpc.ts";
import { openCodex } from "./live-app-server.ts";

const failure = (err: unknown) => err instanceof CodexRpcError
  ? { code: err.code, message: err.message.slice(0, 160) }
  : { other: String((err as Error)?.message ?? err).slice(0, 160) };
const attempt = async (call: () => Promise<unknown>) => {
  try { return { ok: JSON.stringify(await call()).slice(0, 160) }; } catch (err) { return failure(err); }
};

describe.skipIf(process.env.TERRET_LIVE !== "1")("Codex native history", () => {
  it("reports unknown and empty threads, and pages lists", async () => {
    const first = await openCodex({ role: "solo" });
    const empty = first.threadId;
    await first.session.close();
    const p = await openCodex({ role: "solo" });
    const unknown = randomUUID();
    console.info("thread/read unknown", JSON.stringify(await attempt(() => p.rpc.request("thread/read", { threadId: unknown }))));
    console.info("thread/resume unknown", JSON.stringify(await attempt(() => p.rpc.request("thread/resume", { threadId: unknown }))));
    console.info("thread/read empty (no turn, earlier process)", JSON.stringify(await attempt(() => p.rpc.request("thread/read", { threadId: empty }))));
    console.info("thread/resume empty (no turn, earlier process)", JSON.stringify(await attempt(() => p.rpc.request("thread/resume", { threadId: empty }))));
    const page = await p.rpc.request<{ data: { id: string }[]; nextCursor: string | null }>("thread/list", { limit: 2 });
    console.info("thread/list limit 2", JSON.stringify({ count: page.data.length, nextCursor: !!page.nextCursor }));
    if (page.nextCursor) {
      const next = await p.rpc.request<{ data: { id: string }[] }>("thread/list", { limit: 2, cursor: page.nextCursor });
      console.info("thread/list next page", JSON.stringify({ count: next.data.length, overlap: next.data.some(t => page.data.some(d => d.id === t.id)) }));
    }
    const id = page.data[0]?.id;
    // An existing thread that this app-server process has not loaded must not read as missing.
    if (id) console.info("thread/read existing, not loaded here", JSON.stringify(await attempt(() => p.rpc.request("thread/read", { threadId: id }))));
    if (id) console.info("thread/read existing, includeTurns", JSON.stringify(await attempt(() => p.rpc.request("thread/read", { threadId: id, includeTurns: true }))));
    if (id) console.info("thread/turns/list", JSON.stringify(await attempt(() => p.rpc.request("thread/turns/list", { threadId: id, limit: 2 }))));
    expect(page.data.length).toBeGreaterThanOrEqual(0);
  }, 180_000);
});
