import { describe, expect, it } from "vitest";
import { CodexRpcError } from "../src/rpc.ts";
import { openCodex } from "./live-app-server.ts";

const attempt = async (call: () => Promise<unknown>) => {
  try { return { ok: await call() }; }
  catch (err) { return err instanceof CodexRpcError ? { code: err.code, message: err.message.slice(0, 200) } : { other: String((err as Error)?.message ?? err).slice(0, 200) }; }
};
const short = (v: unknown) => JSON.stringify(v).slice(0, 700);

describe.skipIf(process.env.TERRET_LIVE !== "1")("Codex plan mode and effort", () => {
  it("reports efforts, speed tiers, sandbox readiness and goals", async () => {
    const p = await openCodex({ role: "solo" });
    const models = await p.rpc.request<{ data: { model: string; supportedReasoningEfforts: { reasoningEffort: string }[]; [k: string]: unknown }[] }>("model/list", {});
    console.info("models", short(models.data.map(m => ({ model: m.model, efforts: m.supportedReasoningEfforts.map(e => e.reasoningEffort),
      keys: Object.keys(m).filter(k => /tier|speed|service/i.test(k)), tiers: Object.entries(m).filter(([k]) => /tier|speed|service/i.test(k)).map(([, v]) => v) }))));
    console.info("windowsSandbox/readiness", short(await attempt(() => p.rpc.request("windowsSandbox/readiness", {}))));
    console.info("configRequirements/read", short(await attempt(() => p.rpc.request("configRequirements/read", {}))));
    console.info("thread/goal/get (new thread)", short(await attempt(() => p.rpc.request("thread/goal/get", { threadId: p.threadId }))));
    console.info("collaborationMode/list", short(await attempt(() => p.rpc.request("collaborationMode/list", {}))));
    expect(models.data.length).toBeGreaterThan(0);
  }, 120_000);
});
