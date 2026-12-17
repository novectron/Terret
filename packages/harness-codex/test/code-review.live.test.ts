import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { git } from "@terret/git";
import { describe, expect, it, vi } from "vitest";
import { openCodex } from "./live-app-server.ts";

describe.skipIf(process.env.TERRET_LIVE !== "1")("Codex code review", () => {
  it("shows how an inline review turn ends", async () => {
    const cwd = mkdtempSync(join(homedir(), "terret-codex-review-"));
    await git(cwd, ["init", "-qb", "main"]);
    writeFileSync(join(cwd, "sum.mjs"), "export const sum = (a, b) => a + b;\n");
    await git(cwd, ["add", "."]);
    await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "seed"]);
    writeFileSync(join(cwd, "sum.mjs"), "export const sum = (a, b) => a - b;\n");
    const p = await openCodex({ role: "solo", cwd, mode: "read-only" });
    const started = performance.now();
    const res = await p.rpc.request<{ turn: { id: string; status: string }; reviewThreadId: string }>("review/start",
      { threadId: p.threadId, target: { type: "uncommittedChanges" } });
    console.info("review/start", JSON.stringify({ turn: res.turn.id, status: res.turn.status, reviewThread: res.reviewThreadId, same: res.reviewThreadId === p.threadId }));
    const end = await vi.waitUntil(() => p.turns.find(e => e.method === "turn/completed" && e.turn.id === res.turn.id), { timeout: 240_000, interval: 500 })
      .catch(() => undefined);
    console.info("turn/completed", JSON.stringify({ seconds: Math.round((performance.now() - started) / 1000), seen: !!end, status: end?.turn.status }));
    console.info("turn events", JSON.stringify(p.turns.map(e => [e.method, e.threadId === p.threadId ? "same" : e.threadId, e.turn.id === res.turn.id ? "review" : e.turn.id])));
    console.info("item types", JSON.stringify([...new Set(p.items.map(e => e.method + ":" + e.item.type))]));
    console.info("requests", JSON.stringify(p.requests));
    expect(res.turn.id).toBeTruthy();
  }, 300_000);
});
