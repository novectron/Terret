import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import type { HarnessEvent } from "@terret/harness-api";
import { OpenCodeHarness } from "@terret/harness-opencode";
import { createAcpHarness } from "../src/index.ts";

it.runIf(process.env.TERRET_LIVE_ACP === "1")("drives an isolated OpenCode ACP conversation", async context => {
  const root = mkdtempSync(join(tmpdir(), "terret-acp-"));
  const cwd = join(root, "project");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "sample.txt"), "plum");
  const installed = process.env.TERRET_LIVE_OPENCODE_PROFILE === "1";
  let owned: string | undefined;
  const env: Record<string, string> = installed ? {} : { XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache"),
    XDG_STATE_HOME: join(root, "state"), XDG_CONFIG_HOME: join(root, "config"), HOME: root, USERPROFILE: root };
  const agent = createAcpHarness("acp-live", { displayName: "OpenCode ACP", command: "opencode", args: ["acp"], env, enabled: true });
  try {
    const executable = agent.cliExecutable();
    if (!executable) return context.skip("OpenCode not installed.");
    const probe = await agent.probe();
    if (probe.auth.state === "signed-out") return context.skip("Sign-in required.");
    expect(probe.ready, probe.error ?? "").toBe(true);
    const { stdout } = await promisify(execFile)(executable, ["auth", "list", "--standalone"], {
      cwd, env: { ...process.env, ...env }, timeout: 15_000, windowsHide: true,
    });
    const status = stdout.replace(/\x1b\[[\d;]*m/g, "");
    if (!status.trim() || /no .*?(?:credentials|integrations|accounts)|0 credentials/i.test(status))
      return context.skip("No OpenCode provider account in the scratch environment.");
    const config = { cwd, mode: "default" };
    const live = await agent.createSession(config);
    owned = live.handle().nativeId;
    const catalog = await live.catalog();
    if (!catalog.models.length) return context.skip("No OpenCode model configured.");
    if (installed) {
      const gpt = catalog.models.find(m => /^openai\/gpt-.*-luna$/.test(m.id));
      if (!gpt) return context.skip("No standard GPT Luna model.");
      await live.updateSettings({ model: gpt.id });
    }
    const events: HarnessEvent[] = [];
    void (async () => { for await (const event of live.events()) events.push(event); })();
    const first = await live.send([{ type: "text", text: "Read sample.txt with the read tool. Reply only with its contents." }]);
    await vi.waitUntil(() => events.find(e => e.type === "turn.completed" && e.turnId === first.turnId), { timeout: 30_000 });
    expect(events.some(e => e.type === "item.completed" && e.item.kind === "tool")).toBe(true);
    expect(events.some(e => e.type === "item.delta" && e.field === "text")).toBe(true);
    const second = await live.send([{ type: "text", text: "Reply OK." }]);
    await live.interrupt(true, second.turnId);
    await vi.waitUntil(() => events.find(e => e.type === "turn.completed" && e.turnId === second.turnId && e.outcome === "interrupted"));
    const handle = live.handle();
    await live.close();
    const resumed = await agent.resumeSession(handle, config);
    expect(resumed.handle()).toEqual(handle);
  } finally {
    try {
      await agent.dispose();
      if (installed && owned) {
        const cleanup = new OpenCodeHarness();
        try { await cleanup.history.delete({ harness: cleanup.id, nativeId: owned, cwd }); }
        finally { await cleanup.dispose(); }
      }
    } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
  }
}, 90000);
