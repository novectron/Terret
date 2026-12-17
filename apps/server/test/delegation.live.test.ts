import { probeHarness } from "../src/harness-registry.ts";
import * as sessionOpsProjects from "../src/projects.ts";
import * as sessionOpsCreation from "../src/session-create.ts";
import * as sessionOpsConfig from "../src/session-config.ts";
import * as sessionOpsInput from "../src/session-input.ts";
import * as sessionOpsTranscript from "../src/session-transcript.ts";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { CodexHarness } from "../../../packages/harness-codex/src/harness.ts";
import { expect, it, onTestFinished, vi } from "vitest";
import { CodexRpc } from "../../../packages/harness-codex/src/rpc.ts";
import { TerretServer } from "../src/server.ts";

const root = process.env.TERRET_DATA_DIR;

it.skipIf(process.env.TERRET_LIVE_DELEGATION !== "1" || !root).each(["claude", "codex"] as const)(
  "discovers delegation tools and makes one short %s model call when signed in", async id => {
    const dataDir = mkdtempSync(join(root!, `${id}-`));
    const cwd = join(dataDir, "project");
    mkdirSync(cwd);
    const context = { log: () => {} };
    const harness = id === "claude" ? new ClaudeHarness(context) : new CodexHarness(context);
    const server = new TerretServer({ dataDir, harnesses: [harness] });
    await server.start();
    onTestFinished(() => server.stop());
    const probe = await probeHarness(server.sessions, id);
    expect(probe.installed).toBe(true);
    const project = sessionOpsProjects.addProject(server.sessions, cwd);
    const catalog = await harness.catalog(cwd);
    const model = id === "claude" ? catalog.models.find(m => !m.creditGated && /haiku/i.test(m.label)) : undefined;
    const sandboxReady = id === "claude" || catalog.windowsSandbox === "ready";
    const notifications = id === "codex" && vi.spyOn(CodexRpc.prototype, "onNotification");
    // A missing Windows setup still permits a metadata-only app-server discovery probe.
    const [session, rpc] = await (async () => {
      try {
        const session = await sessionOpsCreation.create(server.sessions, project.id, id, { mode: id === "claude" ? "default" : sandboxReady ? "read-only" : "full-access",
          model: model?.id ?? null, ...(id === "codex" && catalog.models.some(m => m.isDefault && m.efforts.some(e => e.id === "low")) && { effort: "low" }) }, { workspace: "local" });
        return [session, notifications ? notifications.mock.contexts.at(-1) as CodexRpc | undefined : undefined] as const;
      } finally { if (notifications) notifications.mockRestore(); }
    })();
    const tools = (await sessionOpsConfig.mcpStatus(server.sessions, session.id)).find(s => s.name === "terret");
    console.info(id, probe.version, probe.auth.state, "Terret MCP", tools?.status, tools?.tools);
    if (id === "codex" || tools) {
      expect(tools?.status).toBe("connected");
      if (tools?.tools !== null) expect(tools?.tools).toBe(6);
    }
    if (id === "codex") {
      expect(rpc).toBeInstanceOf(CodexRpc);
      const result = await rpc!.request("mcpServer/tool/call", { threadId: session.nativeId, server: "terret",
        tool: "terret_guide", arguments: { topic: "delegation" } });
      expect(JSON.stringify(result)).toContain("Use delegate_task");
      const status = await rpc!.request("mcpServer/tool/call", { threadId: session.nativeId, server: "terret",
        tool: "task_status", arguments: { taskId: "missing-child-probe" } });
      expect(JSON.stringify(status)).toContain("Delegation requires an active turn");
    }
    if (!sandboxReady || probe.auth.state !== "signed-in" || process.env.TERRET_LIVE_DELEGATION_TURNS !== "1") return;

    await sessionOpsInput.send(server.sessions, session.id, [{ type: "text", text:
      "This is a Terret MCP smoke test. Call terret_guide with topic delegation, then call task_status with taskId missing-child-probe. The unknown-child refusal is expected. Reply OK. Do not call delegate_task or start a child." }]);
    await vi.waitFor(() => {
      const { view } = sessionOpsTranscript.subscribe(server.sessions, "live-test", session.id);
      if (view.items.some(i => i.kind === "error" && /\b401\b|unauthorized/i.test(i.message)))
        throw new Error("Claude or Codex rejected the model request with an authentication error.");
      const calls = view.items.filter(item => item.kind === "tool" && /task_status/.test(item.name));
      expect(calls).toEqual([expect.objectContaining({ output: expect.stringContaining("Unknown child task") })]);
      expect(view.activeTurnId).toBeNull();
    }, { timeout: 35_000 });
  }, 55_000,
);
