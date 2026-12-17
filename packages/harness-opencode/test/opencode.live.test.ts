import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { OpenCodeHarness } from "../src/index.ts";
import type { HarnessEvent, HarnessSession } from "@terret/harness-api";

test.skipIf(process.env.TERRET_LIVE_OPENCODE !== "1")("OpenCode native session round trip", async context => {
  const scratch = mkdtempSync(join(tmpdir(), "terret-opencode-live-"));
  const cwd = join(scratch, "project");
  mkdirSync(cwd);
  const harness = new OpenCodeHarness();
  const installed = process.env.TERRET_LIVE_OPENCODE_PROFILE === "1";
  const owned = new Set<string>();
  const sessions: HarnessSession[] = [];
  try {
    if (!installed) for (const key of ["XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME",
      "USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA"]) {
      const path = join(scratch, key);
      mkdirSync(path);
      vi.stubEnv(key, path);
    }
    const probe = await harness.probe();
    expect(probe.installed).toBe(true);
    expect(probe.version).toMatch(/^2\./);
    expect(probe.error).toBeNull();
    if (!probe.ready) return context.skip("No OpenCode provider in scratch data.");
    const { stdout } = await promisify(execFile)(probe.path!, ["auth", "list", "--standalone"], {
      cwd, timeout: 15000, windowsHide: true,
    });
    if (!stdout.trim() || /no .*?(?:integration|credential|account)|0 credentials/i.test(stdout))
      return context.skip("No OpenCode account in scratch data.");
    const catalog = await harness.catalog(cwd);
    const model = installed ? catalog.models.find(m => /^openai\/gpt-.*-luna$/.test(m.id))
      : catalog.models.find(m => m.isDefault) ?? catalog.models[0];
    if (!model) return context.skip("No matching OpenCode model.");
    const config = { cwd, mode: "ask", model: model.id };
    const session = await harness.createSession(config);
    sessions.push(session);
    owned.add(session.handle().nativeId);
    const events: HarnessEvent[] = [];
    void (async () => { for await (const event of session.events()) events.push(event); })();
    const { turnId } = await session.send([{ type: "text", text: "Reply OK only. No tools." }], { clientMessageId: "check" });
    await vi.waitUntil(() => events.some(e => e.type === "turn.completed"), { timeout: 30000 });
    const completion = events.find(e => e.type === "turn.completed");
    if (completion?.type === "turn.completed" && completion.error && /auth|sign.in|credential|provider|api key/i.test(completion.error))
      return context.skip("No usable provider account in scratch data.");
    expect(completion).toMatchObject({ turnId, outcome: "completed" });
    const snapshot = await harness.history.read(session.handle());
    expect(snapshot.clientMessageTurns?.get("check")).toBe(turnId);
    const fork = await session.fork({ turnId, position: "after" });
    owned.add(fork.nativeId);
    const copy = await harness.resumeSession(fork, config);
    sessions.push(copy);
    await copy.rewind(fork.sourceTurns?.get(turnId) ?? turnId);
  } finally {
    try {
      await Promise.all(sessions.map(session => session.close()));
      if (installed) for (const nativeId of owned) await harness.history.delete({ harness: harness.id, nativeId, cwd });
    } finally {
      await harness.dispose();
      vi.unstubAllEnvs();
      rmSync(scratch, { force: true, recursive: true, maxRetries: 3 });
    }
  }
}, 90000);
