import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { TerretClient } from "@terret/client-sdk";
import { AntigravityHarness } from "@terret/harness-acp";
import { OpenCodeHarness } from "@terret/harness-opencode";
import type { SessionEvent } from "@terret/protocol";
import { expect, it, vi } from "vitest";
import { Connection } from "../../../packages/harness-acp/src/connection.ts";
import { git } from "../../../packages/git/src/git.ts";
import { TerretServer } from "../src/server.ts";
import { stopTestServer } from "./terminal-cleanup.ts";

const wait = { timeout: 60_000, interval: 150 };
it.runIf(process.env.TERRET_LIVE_RPC === "1")("antigravity RPC steer and native children", () => fixture("antigravity", async (f, models) => {
  const { id: sessionId } = await f.client.request("session.create", { harness: "antigravity", projectId: f.projectId,
    workspace: "local", draft: { model: models[0]!, planMode: false } });
  await f.idle(sessionId);
  await f.client.request("session.updateSettings", { sessionId, patch: { effort: "low" } });
  const { turnId } = await f.client.request("session.send", { sessionId, input: [{ type: "text",
    text: "Use the read tool to read seed.txt and reply with the contents. No shell." }] });
  expect(turnId).toBeTruthy();
  await f.client.request("session.steer", { sessionId, input: [{ type: "text", text: "Include the literal word SUNLIGHT in your final reply." }] });
  const { view } = await f.idle(sessionId);
  expect(view.items.filter(i => i.kind === "user_message" && i.turnId === turnId)).toHaveLength(2);
  expect(view.items.some(i => i.kind === "assistant_message" && i.turnId === turnId && i.text.includes("SUNLIGHT"))).toBe(true);
  const child = await f.turn(sessionId, "Use the native invoke_subagent or start_subagent tool to have one subagent read seed.txt. Wait for it to finish, then report the word. No shell or file changes.");
  expect(child.items.some(i => i.kind === "tool" && i.tool === "subagent" && i.status === "completed")).toBe(true);
}), 150_000);
type Cli = "antigravity" | "opencode";

class Run {
  readonly root = mkdtempSync(join(tmpdir(), "terret-rpc-"));
  readonly cwd = join(this.root, "project");
  readonly dataDir = join(this.root, "data");
  server!: TerretServer;
  client!: TerretClient;
  projectId!: string;
  readonly owned = new Set<string>();

  async start(harness: Cli) {
    const agent = harness === "antigravity" ? new AntigravityHarness() : new OpenCodeHarness();
    if (agent instanceof OpenCodeHarness) {
      const create = agent.createSession.bind(agent);
      agent.createSession = async config => {
        const live = await create(config);
        this.owned.add(live.handle().nativeId);
        return live;
      };
    }
    this.server = new TerretServer({ dataDir: this.dataDir, harnesses: [agent] });
    await this.server.start();
    this.client = new TerretClient({ url: "ws://127.0.0.1:" + this.server.port, token: this.server.token,
      client: { kind: "test", name: "Live harness" }, requestTimeoutMs: wait.timeout });
    await this.client.connect();
    if (this.projectId) return;
    if (harness === "antigravity") {
      await this.client.request("settings.set", { agents: { antigravity: {
        extraArgs: '--gemini-dir "' + join(this.root, "profile") + '" --app-data-dir test-data',
      } } });
    }
    this.projectId = (await this.client.request("project.add", { path: this.cwd })).id;
  }

  async stop() {
    this.client?.close();
    if (this.server) await stopTestServer(this.server, this.dataDir);
  }

  read(sessionId: string) { return this.client.request("session.subscribe", { sessionId }); }

  idle(sessionId: string) {
    return vi.waitUntil(async () => {
      const state = await this.read(sessionId);
      if (state.view.status === "error") throw new Error(state.view.statusMessage ?? "Session error");
      return state.view.status === "idle" && state.summary.nativeId && state;
    }, wait);
  }

  async turn(sessionId: string, text: string, action?: "reject" | "allow" | "interrupt", target?: string) {
    const events: SessionEvent[] = [];
    const off = this.client.on("session.event", e => { if (e.sessionId === sessionId) events.push(e.event); });
    let edits = 0;
    try {
      const { turnId } = await this.client.request("session.send", { sessionId, input: [{ type: "text", text }] });
      if (!turnId) throw new Error("Turn was queued");
      if (action === "interrupt") {
        await vi.waitUntil(async () => (await this.read(sessionId)).view.activeTurnId === turnId, wait);
        await this.client.request("session.interrupt", { sessionId });
      }
      const end = await vi.waitUntil(async () => {
        for (const e of events.splice(0)) {
          if (e.type === "turn.completed" && e.turnId === turnId) return e;
          if (e.type !== "request.opened" || e.request.turnId !== turnId || action === "interrupt") continue;
          const r = e.request;
          if (r.kind !== "tool" && r.kind !== "file_change") throw new Error("Unexpected " + r.kind);
          if (r.kind === "file_change") {
            expect(r.changes).toHaveLength(1);
            const change = r.changes[0]!;
            expect(resolve(this.cwd, change.path)).toBe(target);
            expect(change.movePath).toBeNull();
            expect(change.diff).toContain("-green");
            edits++;
          }
          const allow = r.kind === "file_change" ? action === "allow" : /^(read|read_file|view_file)$/i.test(r.name);
          const choice = r.choices.find(c => (allow ? /^(allow|approve|accept)( once)?$/i : /^(deny|reject|decline)( once)?$/i).test(c.label));
          if (!choice) throw new Error("No single-use decision");
          await this.client.request("session.respond", { sessionId, requestId: r.id, response: { kind: "approval_choice", id: choice.id } });
        }
      }, wait);
      if (action === "reject") expect(["interrupted", "completed"]).toContain(end.outcome);
      else expect(end.outcome, end.error ?? action).toBe(action === "interrupt" ? "interrupted" : "completed");
      const { view } = await this.idle(sessionId);
      const items = view.items.filter(i => i.turnId === turnId);
      const answer = items.filter(i => i.kind === "assistant_message").at(-1)?.text.trim();
      console.info(action ?? "reply", end.outcome, items.flatMap(i => i.kind === "tool" ? [i.name] : []));
      return { turnId, items, edits, answer };
    } finally { off(); }
  }
}

async function fixture(harness: Cli, run: (f: Run, models: string[]) => Promise<void>) {
  const f = new Run();
  // Antigravity can edit files below the CLI's temp directory without asking.
  const temp = join(f.root, "tmp");
  mkdirSync(temp);
  for (const key of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(key, temp);
  let created = false;
  const nativeFetch = fetch;
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    if (init.method === "POST" && new URL(url).pathname === "/api/session") created = true;
    return nativeFetch(url, init);
  });
  const wire = vi.spyOn(Connection.prototype, "request");
  try {
    mkdirSync(f.cwd);
    writeFileSync(join(f.cwd, "seed.txt"), "plum");
    await git(f.cwd, ["init", "-q"]);
    await git(f.cwd, ["add", "seed.txt"]);
    await git(f.cwd, ["-c", "user.name=Live", "-c", "user.email=live@example.invalid", "commit", "--no-gpg-sign", "-qm", "Seed"]);
    await f.start(harness);
    const probe = await f.client.request("harness.probe", { harness });
    console.info(harness, probe.version, probe.ready);
    expect(probe.installed).toBe(true);
    expect(probe.ready, probe.error ?? "").toBe(true);
    expect(probe.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(wire.mock.calls.map(([method]) => method)).not.toContain("session/new");
    expect(created).toBe(false);
    wire.mockRestore();
    vi.unstubAllGlobals();
    const catalog = await f.client.request("harness.catalog", { harness, cwd: f.cwd });
    const models = catalog.models.filter(m => harness === "opencode" ? /^openai\/gpt-.*-luna$/.test(m.id) : m.id === "gemini-4-hydrogen");
    console.info(catalog.models.length, models.map(m => m.id));
    expect(models.length).toBeGreaterThan(0);
    expect(catalog.models.some(m => m.efforts.length)).toBe(true);
    await run(f, models.map(m => m.id));
  } finally {
    wire.mockRestore();
    vi.unstubAllGlobals();
    try {
      await f.stop();
      const cleanup = new OpenCodeHarness();
      try {
        for (const nativeId of f.owned) await cleanup.history.delete({ harness: "opencode", nativeId, cwd: f.cwd });
      } finally { await cleanup.dispose(); }
    } finally {
      vi.unstubAllEnvs();
      rmSync(f.root, { recursive: true, force: true, maxRetries: 6, retryDelay: 300 });
    }
  }
}

for (const harness of ["antigravity", "opencode"] as const) {
  it.runIf(process.env.TERRET_LIVE_RPC === "1")(harness + " RPC session", () => fixture(harness, async (f, models) => {
    const agy = harness === "antigravity";
    const { id: sessionId } = await f.client.request("session.create", { harness, projectId: f.projectId, workspace: "local",
      draft: { model: models[0]!, ...(!agy && { mode: "ask", effort: "low" }), planMode: false } });
    const { summary } = await f.idle(sessionId);
    expect(summary.settings.model).toBe(models[0]);
    // ACP only supplies thinking levels for the currently selected model.
    if (agy) {
      const catalog = await f.client.request("harness.catalog", { harness, sessionId });
      expect(catalog.models.find(m => m.id === models[0])?.efforts.map(e => e.id)).toEqual(expect.arrayContaining(["low", "medium"]));
      const patch = { effort: "low", adapterOptions: { mode: "default" } };
      expect(await f.client.request("session.updateSettings", { sessionId, patch })).toMatchObject(patch);
    } else expect(summary.settings).toMatchObject({ effort: "low", mode: "ask" });
    const first = await f.turn(sessionId, "Use the read tool on seed.txt. Reply only with its contents. No shell.");
    expect(first.answer).toContain("plum");
    expect(first.items.some(i => i.kind === "tool" && i.tool === "read" && i.status === "completed")).toBe(true);
    const patch = agy ? { effort: "medium" } : { model: models[1]!, effort: "low" };
    if (!agy) expect(models[1]).toBeTruthy();
    expect(await f.client.request("session.updateSettings", { sessionId, patch })).toMatchObject(patch);
    console.info("changed", patch);
    if (agy) await f.client.request("session.updateSettings", { sessionId, patch: { effort: "low" } });
    const file = join(agy ? f.root : f.cwd, "edit.txt");
    writeFileSync(file, "green");
    for (const action of ["reject", "allow"] as const) {
      const instruction = action === "reject" ? "Replace green with blue" : "New request. I authorize this change. Replace green with red";
      const result = await f.turn(sessionId, instruction + " in " + file + " using the edit tool. No shell. If denied stop immediately. Reply briefly.", action, file);
      expect(result.edits).toBeGreaterThan(0);
      expect(result.items.filter(i => i.kind === "tool" && i.tool === "edit").map(i => i.status))
        .toContain(action === "reject" ? "declined" : "completed");
      expect(result.items.some(i => i.kind === "tool" && i.changes.some(c => c.diff.includes("-green")))).toBe(true);
      expect(readFileSync(file, "utf8").trim()).toBe(action === "reject" ? "green" : "red");
    }
    await f.turn(sessionId, "List numbers one through fifty in words.", "interrupt");
    await f.stop();
    await f.start(harness);
    await f.read(sessionId);
    const last = await f.turn(sessionId, "Without tools, what word was in seed.txt? Only the word.");
    expect(last.items.some(i => i.kind === "tool")).toBe(false);
    expect(last.answer).toContain("plum");
    expect((await f.read(sessionId)).summary.nativeId).toBe(summary.nativeId);
    if (agy) return;
    const fork = await f.client.request("session.fork", { sessionId, point: { turnId: last.turnId, position: "after" } });
    const child = await f.idle(fork.id);
    expect(child.summary.nativeId).not.toBe(summary.nativeId);
    f.owned.add(child.summary.nativeId!);
    const target = child.view.items.findLast(i => i.kind === "user_message")!;
    expect(await f.client.request("session.rewind", { sessionId: fork.id, turnId: target.turnId!,
      choices: { conversation: true, files: false } })).toMatchObject({ conversation: true });
    expect((await f.read(sessionId)).view.items.some(i => i.turnId === last.turnId)).toBe(true);
    expect(readFileSync(file, "utf8").trim()).toBe("red");
    expect((await f.read(fork.id)).view.items.some(i => i.turnId === target.turnId)).toBe(false);
  }), 360_000);
}

it.runIf(process.env.TERRET_LIVE_RPC === "1")("opencode RPC team", () => fixture("opencode", async (f, models) => {
  const bindings = vi.spyOn(f.server.sessions.toolServers, "forSession");
  const team = await f.client.request("team.create", { projectId: f.projectId,
    goal: "Mira waits for a user request. Theo waits for @Theo PING from Mira, then uses send_message on general once with text '@Mira PONG'. No other replies, tasks or decisions.",
    agents: ["Mira", "Theo"].map(displayName => ({ displayName, harness: "opencode", model: models[0]!, effort: "low", mode: "ask" as const })) });
  const teamId = team.id;
  try {
    await f.client.request("team.post", { teamId, thread: "general",
      text: "@Mira use send_message on general now with text '@Theo PING'. Stop after sending. No follow-up." });
    const [mira, theo] = team.members.map(m => m.sessionId) as [string, string];
    const binding = (id: string) => {
      const index = bindings.mock.calls.findLastIndex(([owner]) => owner === id);
      const tool = bindings.mock.results[index]?.value?.[0];
      if (tool?.kind !== "http") throw new Error("Missing member HTTP binding");
      return tool;
    };
    await vi.waitUntil(() => [mira, theo].every(id => bindings.mock.calls.some(([owner]) => owner === id)), wait);
    const a = binding(mira), b = binding(theo);
    expect(a.token === b.token).toBe(false);
    const status = async (tool: typeof a, args: Record<string, string>, code = 200) => {
      const response = await fetch(tool.url, { method: "POST", headers: { Authorization: "Bearer " + tool.token,
        Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "my_status", arguments: args } }) });
      expect(response.status).toBe(code);
      if (code === 401) return { isError: true };
      return (await response.json() as { result: { isError?: boolean } }).result;
    };
    expect((await status(a, {})).isError).toBeFalsy();
    expect((await status(a, { sessionId: theo })).isError).toBe(true);

    const seen = new Set<string>();
    const messages = await vi.waitUntil(async () => {
      for (const sessionId of [mira, theo]) {
        const { view } = await f.read(sessionId);
        for (const item of view.items) {
          if (item.kind !== "tool" || item.status === "in_progress" || seen.has(item.id)) continue;
          seen.add(item.id);
          console.info(sessionId === mira ? "Mira" : "Theo", item.name, item.status);
        }
        if (view.status === "error") throw new Error(view.statusMessage ?? "Member failed");
        for (const r of view.requests) {
          if (r.kind !== "tool") throw new Error("Unexpected team request");
          const allow = /^terret_(terret_guide|my_status|send_message|read)$/.test(r.name);
          await f.client.request("session.respond", { sessionId, requestId: r.id, response: { kind: "decision", decision: allow ? "allow" : "deny" } });
        }
      }
      const posts = (await f.client.request("team.readThread", { teamId, thread: "general" }))
        .filter(p => !p.kind && p.sender.kind === "agent");
      return posts.length >= 2 && posts;
    }, wait);
    expect(messages).toHaveLength(2);
    expect(messages).toMatchObject([{ sender: { id: mira }, text: expect.stringContaining("PING") },
      { sender: { id: theo }, text: expect.stringContaining("PONG") }]);
    a.revoke?.();
    await status(a, {}, 401);
    expect((await status(b, {})).isError).toBeFalsy();
  } finally {
    bindings.mockRestore();
    await f.client.request("team.stop", { teamId });
  }
}), 150_000);
