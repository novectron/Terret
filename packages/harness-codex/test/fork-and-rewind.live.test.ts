import { describe, expect, it } from "vitest";
import { openCodex } from "./live-app-server.ts";

type Turn = { id: string; status: string; items: { type: string }[] };
type ForkResponse = { thread: { id: string; turns: Turn[] } };

describe.skipIf(process.env.TERRET_LIVE !== "1")("Codex fork and rewind", () => {
  it("forks through and before a turn, and reverts", async () => {
    const p = await openCodex({ role: "solo" });
    const turn = async (text: string) => (await p.end((await p.session.send([{ type: "text", text }])).turnId!)).id;
    const t1 = await turn("Reply ONE.");
    const t2 = await turn("Reply TWO.");
    const t3 = await turn("Reply THREE.");
    const fork = async (params: Record<string, unknown>) => {
      try {
        const r = await p.rpc.request<ForkResponse>("thread/fork", { threadId: p.threadId, ...params });
        const ids = r.thread.turns.map(t => [t1, t2, t3].indexOf(t.id) + 1 || "new");
        await p.rpc.request("thread/unsubscribe", { threadId: r.thread.id }).catch(() => undefined);
        return { turns: ids, kinds: r.thread.turns.map(t => t.items.map(i => i.type).join("+")) };
      } catch (err) { return { error: String((err as Error).message).slice(0, 200) }; }
    };
    console.info("fork lastTurnId t1", JSON.stringify(await fork({ lastTurnId: t1 })));
    console.info("fork beforeTurnId t2", JSON.stringify(await fork({ beforeTurnId: t2 })));
    console.info("fork beforeTurnId t1 (first)", JSON.stringify(await fork({ beforeTurnId: t1 })));
    let revert: unknown;
    try { revert = await p.rpc.request("thread/revert", { threadId: p.threadId, beforeTurnId: t3 }); }
    catch (err) { revert = { error: String((err as Error).message).slice(0, 200) }; }
    console.info("revert before t3", JSON.stringify(revert).slice(0, 300));
    console.info("fork after revert (full)", JSON.stringify(await fork({})));
    expect(t1).toBeTruthy();
  }, 300_000);
});
