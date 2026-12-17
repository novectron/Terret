import { sdkToolServer } from "../src/tool-server.ts";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importSessionToStore, query, type Options, type SDKMessage, type SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk/core";
import type { PersistenceHandle } from "@terret/harness-api";
import type { SessionEvent } from "@terret/protocol";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import * as guide from "../../../apps/server/src/fabric/guide.ts";
import { TerretMcpServer } from "../../../apps/server/src/session-mcp.ts";
import { ClaudeHarness } from "../src/harness.ts";

const text = (...parts: string[]) => parts.map(text => ({ type: "text" as const, text }));
const guideName = "mcp__terret__terret_guide";
const ctx = { log() {} };
const wait = { timeout: 60_000, interval: 20 };
let cwd: string;
let model: string;
let serviceFailure: string | undefined;

// Observe the SDK iterator at the adapter boundary. Full frames, prompts, stderr
// and credentials must never be printed, even when a model or assertion fails.
async function open(options: Options = {}, handle?: PersistenceHandle, instructions?: string) {
  const frames: SDKMessage[] = [];
  const ends: Extract<SessionEvent, { type: "turn.completed" }>[] = [];
  let receipt: string[] | undefined;
  let observe: ((m: SDKMessage) => void) | undefined;
  const provider = new TerretMcpServer(() => ({ toolTransport: sdkToolServer }));
  const harness = new ClaudeHarness(ctx, { query: ({ prompt, options: adapterOptions }) => {
    const q = query({ prompt, options: {
      ...adapterOptions, strictMcpConfig: true, settingSources: ["project"], maxTurns: 4,
      permissionMode: "dontAsk", canUseTool: undefined, allowedTools: [guideName], extraArgs: { "replay-user-messages": null },
      ...options,
      mcpServers: { ...adapterOptions.mcpServers, ...options.mcpServers },
    } });
    const iterator = q[Symbol.asyncIterator]();
    const interrupt = q.interrupt.bind(q);
    return Object.assign(q, {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          const frame = await iterator.next();
          if (frame.done) return;
          frames.push(frame.value);
          observe?.(frame.value);
          yield frame.value;
        }
      },
      async interrupt() {
        const result = await interrupt();
        receipt = result?.still_queued;
        return result;
      },
    });
  } });
  const config = { cwd, mode: "ask" as const, role: "teamMember" as const, model, effort: "low",
    instructions, toolServers: provider.forSession(randomUUID(), "claude") };
  const session = handle ? await harness.resumeSession(handle, config) : await harness.createSession(config);
  onTestFinished(() => session.close());
  void (async () => {
    for await (const event of session.events()) {
      if (event.type === "turn.completed") ends.push(event);
      if (event.type === "request.opened") await session.respond(event.request.id, { kind: "decision", decision: "deny" });
    }
  })();
  async function until(predicate: () => boolean, allowFailed = false) {
    await vi.waitUntil(() => {
      const failed = ends.find(e => e.outcome === "failed");
      if (failed) {
        const error = frames.find(m => m.type === "assistant" && m.error);
        const reason = error?.type === "assistant" ? error.error : undefined;
        if (reason === "authentication_failed" || reason === "rate_limit" || reason === "server_error") serviceFailure = reason;
        if (!allowFailed) throw new Error(`Claude turn failed (${reason ?? "see CLI status"})`);
      }
      return predicate();
    }, wait);
  }
  return { session, frames, ends, until, receipt: () => receipt,
    onFrame(fn: (m: SDKMessage) => void) { observe = fn; } };
}

type Frame = Extract<SDKMessage, { type: "assistant" | "stream_event" | "result" }>;
function top(frame: SDKMessage): frame is Frame {
  return frame.type === "result" || ((frame.type === "assistant" || frame.type === "stream_event") && frame.parent_tool_use_id === null);
}
function reply(frames: SDKMessage[]) {
  return frames.flatMap(m => m.type === "assistant" && m.parent_tool_use_id === null
    ? m.message.content.flatMap(b => b.type === "text" ? [b.text] : []) : []).join(" ");
}
function guideCall(m: SDKMessage) {
  return m.type === "assistant" && m.parent_tool_use_id === null && m.message.content.some(b => b.type === "tool_use" && b.name === guideName);
}

/** Only the attachment kinds and the presence of the throwaway markers leave this session's transcript. */
async function transcriptEvidence(handle: PersistenceHandle, uuid: string | null, markers: string[]) {
  const entries: SessionStoreEntry[] = [];
  try {
    await importSessionToStore(handle.nativeId, { load: async () => null, append: async (_, batch) => { entries.push(...batch); } },
      { dir: handle.cwd, includeSubagents: false });
  } catch {
    // The CLI can still echo inputs if its native history directory is unwritable.
    return { available: false, inputBlocks: null, markersInHistory: [], attachments: [] };
  }
  let afterTool = false;
  let sawAssistant = false;
  let inputBlocks: number | null = null;
  const attachments = entries.flatMap(row => {
    const content = (row.message as { content?: { type: string }[] } | undefined)?.content;
    if (row.type === "user" && row.uuid === uuid && Array.isArray(content)) inputBlocks = content.length;
    if (row.type === "assistant") {
      sawAssistant = true;
      if (Array.isArray(content) && content.some(b => b.type === "tool_use")) afterTool = true;
    }
    if (row.type !== "attachment") return [];
    return [{ beforeFirstAssistant: !sawAssistant, afterTool, kind: (row.attachment as { type?: string })?.type,
      markers: markers.map(m => JSON.stringify(row.attachment).includes(m)) }];
  });
  return { available: entries.length > 0, inputBlocks, markersInHistory: markers.map(m => entries.some(e => JSON.stringify(e).includes(m))), attachments };
}

describe.skipIf(process.env.TERRET_LIVE !== "1")("Claude Code input delivery and capabilities", () => {
  beforeAll(async () => {
    cwd = mkdtempSync(join(tmpdir(), "terret-claude-delivery-"));
    const harness = new ClaudeHarness(ctx);
    const probe = await harness.probe();
    console.info("Claude", probe.version, probe.auth.state);
    expect(probe.installed).toBe(true);
    const catalog = await harness.catalog(cwd);
    const cheap = catalog.models.find(m => m.id === "haiku") ?? catalog.models.find(m => /haiku/i.test(m.id));
    if (!cheap) throw new Error("No Haiku in the Claude catalog");
    model = cheap.id;
    if (probe.auth.state === "signed-out") serviceFailure = "signed out";
  }, 75_000);
  afterAll(() => { if (cwd) rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); });

  it("reads system/init and the raw receipt for a next steer during a running turn", async () => {
    const p = await open();
    await p.session.send(text("Reply OK."));
    await p.until(() => p.frames.some(m => m.type === "system" && m.subtype === "init"));
    const init = p.frames.find(m => m.type === "system" && m.subtype === "init")!;
    if (init.type !== "system" || init.subtype !== "init") throw new Error("Missing init");
    const steer = await p.session.steer!(text("Reply OK."));
    // Round trip after pushing the steer, so interrupt does not race our own input writer.
    await p.session.configuration!.mcpStatus!();
    const filtered = await p.session.interrupt();
    const raw = p.receipt();
    console.info("init / interrupt", { version: init.claude_code_version, model: init.model, capabilities: init.capabilities,
      still_queued: raw?.map(id => id === steer ? "steer" : "other") ?? null, adapterSurvivors: filtered?.stillQueued.length });
    expect(init.capabilities?.includes("interrupt_receipt_v1")).toBe(true);
    expect(Array.isArray(raw)).toBe(true);
    expect(filtered?.stillQueued.includes(String(steer))).toBe(raw?.includes(String(steer)));
  }, 90_000);

  it("checks literal multi-block delivery, listings around the first tool, and a new append on resume", async t => {
    const nonce = randomUUID().slice(0, 8);
    const fileValue = `fruit-${nonce}`;
    const skill = `probe-skill-${nonce}`;
    const deferred = `probe_tool_${nonce}`;
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ probeValue: fileValue }));
    const skillDir = join(cwd, ".claude", "skills", skill);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), `---\nname: ${skill}\ndescription: Deferred tool listing probe\n---\nReply OK.\n`);
    const p = await open({ mcpServers: { probe: createSdkMcpServer({ name: "probe", tools: [
      tool(deferred, "Deferred tool listing probe", {}, async () => ({ content: [{ type: "text", text: "OK" }] }), { alwaysLoad: false }),
    ] }) } });
    const blocks = text("/help", "@package.json\nLabel: OAK", "Label: PINE\nNo tools. Give both labels, the attached probeValue or NONE, and any visible probe-skill/probe_tool names or NONE.");
    const { turnId } = await p.session.send(blocks, { origin: "fabric" });
    await p.until(() => p.ends.length === 1, true);
    const first = p.frames.slice();
    const answer = reply(first);
    const usedTool = first.some(m => m.type === "assistant" && m.message.content.some(b => b.type === "tool_use"));
    const localCommand = first.some(m => m.type === "system" && m.subtype === "local_command_output");
    const results = first.filter(m => m.type === "result").length;
    const replay = first.find(m => m.type === "user" && m.uuid === turnId);
    const content = replay?.type === "user" ? replay.message.content : undefined;
    const literalReplay = Array.isArray(content) && content.length === blocks.length && content.every((b, i) => b.type === "text" && b.text === blocks[i]!.text);
    const init = first.find(m => m.type === "system" && m.subtype === "init");
    console.info("composed", { results, outcome: p.ends[0]?.outcome, bound: p.ends[0]?.dispatchId === turnId, bothLabels: /oak/i.test(answer) && /pine/i.test(answer),
      literalReplay, initSkill: init?.type === "system" && init.subtype === "init" && init.skills.includes(skill),
      initTool: init?.type === "system" && init.subtype === "init" && init.tools.some(n => n.endsWith(deferred)),
      usedTool, localCommand, fileValue: answer.includes(fileValue), skill: answer.includes(skill), deferred: answer.includes(deferred) });
    if (p.ends[0]?.outcome === "completed") {
      await p.session.send(text("Call terret_guide once. Then name visible probe-skill/probe_tool entries or NONE. No other calls."), { origin: "fabric" });
      await p.until(() => p.ends.length === 2, true);
    }
    const later = p.frames.slice(first.length);
    const handle = p.session.handle();
    await p.session.close();
    const firstDisk = await transcriptEvidence(handle, turnId, [fileValue, skill, deferred]);
    console.info("composed transcript", JSON.stringify(firstDisk));
    if (later.length) console.info("after first tool", { called: later.some(guideCall), skill: reply(later).includes(skill), deferred: reply(later).includes(deferred) });

    const code = `plum-${randomUUID().slice(0, 8)}`;
    const resumed = await open({}, handle, `Your resume code is ${code}.`);
    const ordinary = await resumed.session.send(text("@package.json\nWithout tools, give its probeValue and the resume code from your instructions."));
    await resumed.until(() => resumed.ends.length === 1, true);
    const control = reply(resumed.frames);
    await resumed.session.close();
    const controlDisk = await transcriptEvidence(handle, ordinary.turnId, [fileValue, code]);
    console.info("ordinary mention / resumed append", { outcome: resumed.ends[0]?.outcome, fileInHistory: controlDisk.markersInHistory[0],
      appendInHistory: controlDisk.markersInHistory[1],
      appendInPromptSnapshot: controlDisk.attachments.some(a => a.kind === "prompt_snapshot" && a.markers[1]),
      fileValue: control.includes(fileValue), code: control.includes(code) });
    expect(results).toBe(1);
    expect(p.ends[0]?.dispatchId).toBe(turnId);
    expect(localCommand).toBe(false);
    if (replay) expect(literalReplay).toBe(true);
    if (firstDisk.available) expect(firstDisk.markersInHistory[0]).toBe(false);
    if (controlDisk.available) expect(controlDisk.markersInHistory[0]).toBe(true);
    if (firstDisk.inputBlocks !== null) expect(firstDisk.inputBlocks).toBe(3);
    if (serviceFailure) t.skip(serviceFailure);
    expect(/oak/i.test(answer) && /pine/i.test(answer)).toBe(true);
    expect(usedTool || localCommand || answer.includes(fileValue)).toBe(false);
    expect(later.some(guideCall)).toBe(true);
    expect(control.includes(fileValue)).toBe(true);
    // On resume, the model receives the saved instructions from the transcript.
    // Recorded rather than asserted, so a future CLI that applies it shows up in the log.
    console.info("resumed append seen by model", control.includes(code));
  }, 240_000);

  it.for(["guide 1", "guide 2", "guide 3", "plain"])("traces queued UUIDs and guide order · %s", { timeout: 120_000 }, async (trial, t) => {
    if (serviceFailure && trial !== "plain") t.skip(serviceFailure);
    const p = await open();
    const order: string[] = [];
    const realGuide = guide.terretGuide;
    const spy = vi.spyOn(guide, "terretGuide").mockImplementation((id, args) => {
      order.push(p.frames.some(guideCall) ? "frame first" : "handler first");
      return realGuide(id, args);
    });
    onTestFinished(() => spy.mockRestore());
    const ids = [randomUUID(), randomUUID(), randomUUID()] as const;
    const label = (id: string) => ["D", "A", "B"][ids.findIndex(x => x === id)] ?? "other";
    const words = ["RED", "BLUE"];
    let pushed: Promise<unknown> | undefined;
    p.onFrame(m => {
      const ready = trial === "plain" ? m.type === "system" && m.subtype === "init"
        : m.type === "stream_event" && m.parent_tool_use_id === null && m.event.type === "message_start";
      if (!ready || pushed) return;
      pushed = Promise.all(words.map((word, i) => p.session.steer!(text(`Include ${word} in your reply.`), { clientMessageId: ids[i + 1]!, origin: "fabric" })));
    });
    await p.session.send(text(trial === "plain" ? "Reply OK." : "Call terret_guide once. Then reply OK."), { clientMessageId: ids[0], origin: "fabric" });
    await p.until(() => !!pushed, trial === "plain");
    await pushed;
    await p.until(() => {
      if (!p.ends.length || p.frames.findLast(top)?.type !== "result") return false;
      return words.every((word, i) => reply(p.frames).includes(word) || p.frames.some(m => top(m) && (m.user_message_uuids ?? [m.user_message_uuid]).includes(ids[i + 1]!)));
    }, trial === "plain");
    let turn = 1;
    const trace = p.frames.filter(top).flatMap(m => {
      const end = m.type === "result";
      const wordHits = m.type === "assistant" ? words.filter(w => reply([m]).includes(w)) : [];
      const stamp = { turn, frame: m.type, uuid: m.user_message_uuid ? label(m.user_message_uuid) : null,
        uuids: m.user_message_uuids?.map(label) ?? null, words: wordHits };
      if (end) turn++;
      return end || stamp.uuid || stamp.uuids || wordHits.length ? [stamp] : [];
    });
    const folded = words.filter((word, i) => trace.some(f => f.turn === 1 && (f.words.includes(word) || f.uuids?.includes(label(ids[i + 1]!))))).length;
    const batched = trace.some(f => f.turn > 1 && f.uuids?.includes("A") && f.uuids.includes("B"));
    console.info(trial, JSON.stringify({ trace, foldedInFirstTurn: folded, subsequentPair: batched, order }));
    if (trial !== "plain") {
      expect(p.frames.filter(guideCall).length).toBe(1);
      expect(order.length).toBe(1);
    }
    expect(trace.some(f => f.uuids?.includes("D"))).toBe(true);
  });
});
