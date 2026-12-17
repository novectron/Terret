import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TerretClient } from "@terret/client-sdk";
import { OpenCodeHarness } from "@terret/harness-opencode";
import { expect, it, vi } from "vitest";
import { TerretServer } from "../src/server.ts";
import { stopTestServer } from "./terminal-cleanup.ts";

it.runIf(process.env.TERRET_LIVE_OPENCODE_PARITY === "1")("OpenCode plans, child sessions and usage through RPC", async () => {
  const root = mkdtempSync(join(tmpdir(), "terret-opencode-"));
  const cwd = join(root, "project"), dataDir = join(root, "data");
  mkdirSync(cwd);
  const agent = new OpenCodeHarness();
  const owned = new Set<string>();
  const create = agent.createSession.bind(agent);
  agent.createSession = async config => {
    const live = await create(config);
    owned.add(live.handle().nativeId);
    return live;
  };
  const server = new TerretServer({ dataDir, harnesses: [agent] });
  let client: TerretClient | undefined;
  try {
    await server.start();
    const rpc = client = new TerretClient({ url: "ws://127.0.0.1:" + server.port, token: server.token,
      client: { kind: "test", name: "OpenCode parity" }, requestTimeoutMs: 60000 });
    await rpc.connect();
    const harness = agent.id;
    const probe = await rpc.request("harness.probe", { harness });
    expect(probe.setup?.command).toEqual(["opencode", "upgrade"]);
    expect(probe.ready).toBe(true);
    const catalog = await rpc.request("harness.catalog", { harness, cwd });
    const model = "openai/gpt-6-luna";
    expect(catalog.models.some(m => m.id === model)).toBe(true);
    const projectId = (await rpc.request("project.add", { path: cwd })).id;
    const { id: sessionId } = await rpc.request("session.create", { harness, projectId, workspace: "local",
      draft: { model, mode: "ask", effort: "low", planMode: false } });
    const read = () => rpc.request("session.subscribe", { sessionId });
    const wait = { timeout: 60000, interval: 200 };
    await vi.waitUntil(async () => (await read()).view.status === "idle", wait);
    if (process.env.TERRET_LIVE_OPENCODE_SHELL === "1") {
      const command = "powershell.exe -NoProfile -Command Start-Sleep 5";
      await rpc.request("session.send", { sessionId, input: [{ type: "text",
        text: "Run this exact native background shell command once. No other tools, files or network. Reply briefly.\n" + command }] });
      let listed = false;
      await vi.waitUntil(async () => {
        const { view } = await read();
        for (const request of view.requests) {
          if (request.kind !== "tool" || request.name !== "shell") throw new Error("Unexpected approval");
          expect(request.input).toEqual([command]);
          await rpc.request("session.respond", { sessionId, requestId: request.id, response: { kind: "approval_choice", id: "allow" } });
        }
        const work = await rpc.request("activeWork.list", {});
        if (work.some(row => row.sessionId === sessionId && row.kind === "terminal")) listed = true;
        return view.items.length && view.status === "idle";
      }, wait);
      expect(listed).toBe(true);
      return;
    }
    await rpc.request("session.send", { sessionId, input: [{ type: "text",
      text: "Use the subagent tool to have one general subagent reply only PLUM without tools, and wait for its answer. Use the native todo list tool if available to track this. Do not ask about missing tools. No shell, network or file access. Reply with the word and list all available tools for managing todos or plans." }] });
    const { view, seq } = await vi.waitUntil(async () => {
      const snapshot = await read(), { view } = snapshot;
      for (const request of view.requests) {
        if (request.kind !== "tool") throw new Error("Unexpected approval");
        expect(request.choices.some(c => c.id === "always")).toBe(true);
        const id = /^(task|subagent|todowrite)$/.test(request.name) ||
          request.name === "skill" && Array.isArray(request.input) && request.input[0] === "opencode" ? "allow" : "deny";
        await rpc.request("session.respond", { sessionId, requestId: request.id, response: { kind: "approval_choice", id } });
      }
      return view.status === "idle" && snapshot.childrenWithItems.length && view.children.every(c => c.status !== "in_progress") && snapshot;
    }, wait);
    expect(view.usage?.cost?.currency).toBe("USD");
    const child = view.children[0]!;
    expect(child).toMatchObject({ status: "completed", subagent: { harness } });
    let answered = false;
    rpc.on("session.page", ({ items }) => { answered = items.some(i => i.kind === "assistant_message" && i.text.includes("PLUM")); });
    await rpc.request("session.loadPage", { sessionId, snapshotSeq: seq, target: { kind: "child", childId: child.id } });
    expect(answered).toBe(true);
    expect(view.usage?.contextWindow).toBeGreaterThan(0);
    expect(view.usage?.contextTokens).toBeGreaterThan(0);
    expect((await rpc.request("usage.turns", { sessionId }))[0]?.costUsd).toBeGreaterThanOrEqual(0);
  } finally {
    client?.close();
    try {
      await stopTestServer(server, dataDir);
      for (const nativeId of owned) await agent.history.delete({ harness: agent.id, nativeId, cwd });
    } finally {
      await agent.dispose();
      rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 300 });
    }
  }
}, 200000);
