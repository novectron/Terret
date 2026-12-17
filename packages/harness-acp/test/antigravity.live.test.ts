import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isObject } from "@terret/harness-api";
import { expect, it, vi } from "vitest";
import type { HarnessEvent } from "@terret/harness-api";
import { AntigravityHarness } from "../src/index.ts";
import { TerretMcpServer } from "../../../apps/server/src/session-mcp.ts";

it.runIf(process.env.TERRET_LIVE_ANTIGRAVITY === "1")("uses the installed Antigravity CLI in a scratch project", async context => {
  const root = mkdtempSync(join(tmpdir(), "terret-agy-"));
  const cwd = join(root, "project");
  mkdirSync(cwd);
  const agent = new AntigravityHarness();
  const tools = new TerretMcpServer(() => agent);
  try {
    vi.stubEnv("USERPROFILE", cwd);
    vi.stubEnv("HOME", cwd);
    agent.configureCli({ extraArgs: ["--gemini-dir", join(root, "profile"), "--app-data-dir", "test-data"] });
    const probe = await agent.probe();
    expect(probe.version).toMatch(/^1\./);
    if (probe.auth.state === "signed-out") return context.skip("Sign in through the CLI to use Antigravity.");
    expect(probe.ready, probe.error ?? "").toBe(true);
    expect(probe.team.capable, probe.team.reason ?? "").toBe(true);
    writeFileSync(join(cwd, "sample.txt"), "green");
    const config = { cwd, mode: "default" };
    await tools.start();
    expect(await agent.supportsHttpTools(cwd)).toBe(true);
    const session = await agent.createSession({ ...config, toolServers: tools.forSession("scratch", agent.id) });
    const catalog = await session.catalog();
    const mode = catalog.sessionOptions?.find(option => option.id === "mode");
    if (mode?.control === "select" && mode.choices.some(c => c.id === "default"))
      await session.updateSettings({ adapterOptions: { mode: "default" } });
    expect(catalog.models.length).toBeGreaterThan(0);
    const other = catalog.models.find(model => !model.isDefault);
    if (other) await session.updateSettings({ model: other.id });
    const current = (await session.catalog()).models.find(model => model.isDefault);
    const effort = current?.efforts.find(e => e.id !== current.defaultEffort);
    if (effort) await session.updateSettings({ effort: effort.id });
    await session.updateSettings({ model: "gemini-4-hydrogen", effort: "low" });
    const events: HarnessEvent[] = [];
    let operation: "allow" | "reject" | "guide" | undefined;
    const decisions: string[] = [];
    void (async () => {
      for await (const event of session.events()) {
        events.push(event);
        if (event.type !== "request.opened") continue;
        const request = event.request;
        if (request.kind !== "tool" && request.kind !== "file_change") continue;
        const { id, choices } = request;
        const guide = operation === "guide" && request.kind === "tool" && (request.name === "mcp_terret_terret_guide" ||
          request.name === "call_mcp_tool" && isObject(request.input) && request.input.ServerName === "terret" && request.input.ToolName === "terret_guide");
        const file = request.kind === "file_change" && request.changes.length === 1 &&
          resolve(cwd, request.changes[0]!.path) === join(cwd, "sample.txt") && !request.changes[0]!.movePath;
        const allow = guide || operation === "allow" && file;
        const match = choices.find(c => (allow ? /^(allow|approve|accept)( once)?$/i : /^(reject|deny|decline)( once)?$/i).test(c.label));
        if (match) decisions.push(allow ? "allow" : "reject");
        await session.respond(id, match ? { kind: "approval_choice", id: match.id } : { kind: "decision", decision: "cancel" });
      }
    })();
    await session.send([{ type: "text", text: "Read sample.txt. Reply only with its contents." }]);
    await vi.waitUntil(() => events.some(e => e.type === "turn.completed"), { timeout: 30000 });
    expect(events.some(e => e.type === "item.completed" && e.item.kind === "tool" && e.item.tool === "read")).toBe(true);
    const ask = async (text: string) => {
      const { turnId } = await session.send([{ type: "text", text }]);
      await vi.waitUntil(() => events.some(e => e.type === "turn.completed" && e.turnId === turnId), { timeout: 45000 });
    };
    operation = "reject";
    await ask("Replace green with blue in sample.txt using the edit tool. Stop if denied. No shell.");
    const edited = readFileSync(join(cwd, "sample.txt"), "utf8").trim();
    if (decisions.length) expect(edited).toBe("green");
    operation = "allow";
    await ask("Now replace " + edited + " with red in sample.txt using the edit tool. No shell.");
    expect(readFileSync(join(cwd, "sample.txt"), "utf8").trim()).toBe("red");
    if (decisions.length) expect(decisions).toEqual(expect.arrayContaining(["reject", "allow"]));
    else console.info("Antigravity ran both scratch edits without requesting permission.");
    operation = "guide";
    await ask("Call the terret_guide MCP tool once with no arguments. Reply OK.");
    expect(events.some(e => e.type === "item.completed" && e.item.kind === "tool" &&
      e.item.status === "completed" && (e.item.name + e.item.title).includes("terret_guide"))).toBe(true);
    const { turnId } = await session.send([{ type: "text", text: "Reply OK." }]);
    await session.interrupt(true, turnId);
    const handle = session.handle();
    await session.close();
    const resumed = await agent.resumeSession(handle, config);
    expect(resumed.handle()).toEqual(handle);
  } finally {
    await agent.dispose();
    await tools.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}, 180000);
