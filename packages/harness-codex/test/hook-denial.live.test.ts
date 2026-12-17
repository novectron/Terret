import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { connect, processConnector } from "../src/connection.ts";
import { CodexHarness } from "../src/harness.ts";
import { resolveCodex } from "../src/resolve.ts";
import type { HooksListResponse } from "../src/generated/protocol.ts";

/** Which hook output actually blocks a shell call in the installed Codex, and what `hook/completed` reports. */
describe.skipIf(process.env.TERRET_LIVE !== "1")("Codex hook denial", () => {
  for (const style of ["exit2", "json"] as const) {
    it(`blocks with ${style}`, async () => {
      const cwd = realpathSync(mkdtempSync(join(tmpdir(), "terret-codex-hook-")));
      const reason = "Fixture hook denial " + style;
      writeFileSync(join(cwd, "deny.cjs"), style === "exit2"
        ? `process.stderr.write(${JSON.stringify(reason)}); process.exitCode = 2;\n`
        : `process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: ${JSON.stringify(reason)} } }));\n`);
      const args = ["-c", "features.hooks=true", "-c", `hooks.PreToolUse=[{matcher="Bash",hooks=[{type="command",command="node deny.cjs"}]}]`];
      const launch = resolveCodex()!;
      const seen: { method: string; params: unknown }[] = [];
      let threadId: string | undefined;
      const harness = new CodexHarness({ log() {} });
      try {
        let { rpc } = await connect(processConnector(launch, args));
        const { data } = await rpc.request<HooksListResponse>("hooks/list", { cwds: [cwd] });
        const hook = data.flatMap(d => d.hooks).find(h => h.eventName === "preToolUse");
        await rpc.close();
        if (hook && hook.trustStatus !== "trusted") args.push("-c", `hooks.state={${JSON.stringify(hook.key)}={trusted_hash=${JSON.stringify(hook.currentHash)}}}`);
        ({ rpc } = await connect(processConnector(launch, args)));
        let done!: () => void;
        const ended = new Promise<void>(r => { done = r; });
        rpc.onServerNotification(({ method, params }) => {
          if (method.startsWith("hook/") || method === "item/completed") seen.push({ method, params });
          if (method === "turn/completed") done();
        });
        const started = await rpc.request<{ thread: { id: string } }>("thread/start", { cwd, model: "gpt-6-luna", approvalPolicy: "never", sandbox: "workspace-write" });
        threadId = started.thread.id;
        await rpc.request("turn/start", { threadId, effort: "low", input: [{ type: "text", text:
          "Run this exact command once with the shell tool:\necho HOOK-ALLOWED\nDo not retry. If denied, reply with only DENIED; otherwise ALLOWED." }] });
        await Promise.race([ended, new Promise((_, no) => setTimeout(() => no(new Error("turn timeout")), 120_000))]);
        await rpc.close();
        console.info(style, JSON.stringify(seen.map(s => ({ method: s.method, params: s.method === "item/completed"
          ? (s.params as { item: { type: string; status?: string; aggregatedOutput?: string; text?: string } }).item : s.params })), (_, v) => typeof v === "bigint" ? Number(v) : v, 1));
        expect(seen.some(s => s.method === "hook/completed")).toBe(true);
      } finally {
        if (threadId) await harness.history.delete({ harness: "codex", nativeId: threadId, cwd }).catch(e => console.info("delete failed", String(e)));
        await harness.dispose();
        rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
      }
    }, 300_000);
  }
});
