/**
 * Live smoke test against the installed Claude Code CLI. Uses your Claude login
 * and a few small turns of usage, so it only runs when asked:
 *
 *   $env:TERRET_LIVE = "1"; npm run test:live -- packages/harness-claude/test/live.test.ts
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessSession, SessionConfig } from "@terret/harness-api";
import type { SessionEvent } from "@terret/protocol";
import { afterAll, describe, expect, it, vi } from "vitest";
import { ClaudeHarness } from "../src/harness.ts";

const live = process.env.TERRET_LIVE === "1";
const verbose = !!process.env.TERRET_LIVE_VERBOSE;
const harness = new ClaudeHarness({ log: verbose ? (l, m, e) => console.log(l, m, e ?? "") : () => {} });
const dirs: string[] = [];
const sessions: HarnessSession[] = [];

afterAll(async () => {
  for (const s of sessions) await s.close();
  await harness.dispose();
  await new Promise((r) => setTimeout(r, 1000));
  for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
});

function workdir() {
  const d = mkdtempSync(join(tmpdir(), "terret-claude-live-"));
  dirs.push(d);
  return d;
}

function collect(session: HarnessSession) {
  sessions.push(session);
  const events: SessionEvent[] = [];
  void (async () => {
    for await (const e of session.events()) {
      events.push(e);
      if (verbose && e.type !== "item.delta") console.log(JSON.stringify(e).slice(0, 300));
    }
  })();
  const until = (pred: (e: SessionEvent) => boolean, timeout = 180_000) =>
    vi.waitFor(
      () => {
        const hit = events.find(pred);
        if (!hit) throw new Error("waiting");
        return hit;
      },
      { timeout, interval: 200 },
    );
  const replies = () =>
    events
      .filter((e) => e.type === "item.completed" && e.item.kind === "assistant_message")
      .map((e) => (e as { item: { text: string } }).item.text)
      .join("\n");
  return { events, until, replies };
}

const cheap = { effort: "low" } satisfies Partial<SessionConfig>;

describe.skipIf(!live)("Claude Code (live)", () => {
  it("probes the installation and account", async () => {
    const probe = await harness.probe();
    expect(probe.installed).toBe(true);
    expect(probe.version).toMatch(/\d+\.\d+/);
    expect(probe.auth.state).toBe("signed-in");
  });

  it("lists models and commands", { timeout: 90_000 }, async () => {
    const catalog = await harness.catalog(tmpdir());
    expect(catalog.models.length).toBeGreaterThan(0);
    expect(catalog.commands.some((c) => c.name === "compact")).toBe(true);
  });

  it("runs a turn that writes a file (accept edits)", { timeout: 240_000 }, async () => {
    const cwd = workdir();
    const session = await harness.createSession({ cwd, mode: "auto-edit", ...cheap });
    const { until, events, replies } = collect(session);
    await session.send([{ type: "text", text: "Create a file named hello.txt containing exactly the word pong. Then reply with just: DONE" }]);
    expect(await until((e) => e.type === "turn.completed")).toMatchObject({ outcome: "completed" });
    expect(readFileSync(join(cwd, "hello.txt"), "utf8").trim()).toBe("pong");
    const edit = events.find((e) => e.type === "item.completed" && e.item.kind === "tool" && e.item.tool === "edit") as { item: { changes: { diff: string }[] } } | undefined;
    expect(edit?.item.changes[0]?.diff).toContain("+pong");
    expect(replies()).toContain("DONE");
    expect(events.some((e) => e.type === "usage.updated")).toBe(true);
  });

  it("asks before running a command, and respects a denial", { timeout: 240_000 }, async () => {
    const cwd = workdir();
    const session = await harness.createSession({ cwd, mode: "ask", ...cheap });
    const { until, events } = collect(session);
    await session.send([{ type: "text", text: "Use the Bash or PowerShell tool to run: echo hi > approval.txt . If you are not allowed, reply with just: DENIED" }]);
    const denied = new Set<string>();
    const denyAll = setInterval(() => {
      for (const e of events) {
        if (e.type !== "request.opened" || denied.has(e.request.id)) continue;
        denied.add(e.request.id);
        void session.respond(e.request.id, { kind: "decision", decision: "deny" }).catch(() => {});
      }
    }, 200);
    try {
      await until((e) => e.type === "turn.completed");
    } finally {
      clearInterval(denyAll);
    }
    const opened = events.filter((e) => e.type === "request.opened").map((e) => (e as Extract<SessionEvent, { type: "request.opened" }>).request);
    expect(opened.length).toBeGreaterThan(0);
    expect(opened[0]!.kind).toBe("command");
    expect(existsSync(join(cwd, "approval.txt"))).toBe(false);
  });

  it("asks a question with AskUserQuestion and uses the answer", { timeout: 240_000 }, async () => {
    const cwd = workdir();
    const session = await harness.createSession({ cwd, mode: "ask", ...cheap });
    const { until, replies } = collect(session);
    await session.send([{ type: "text", text: "Use the AskUserQuestion tool to ask me whether I prefer tea or coffee (options: Tea, Coffee). Then reply with just my answer." }]);
    const opened = (await until((e) => e.type === "request.opened")) as Extract<SessionEvent, { type: "request.opened" }>;
    expect(opened.request.kind).toBe("question");
    await session.respond(opened.request.id, { kind: "answers", answers: { "0": ["Tea"] } });
    expect(await until((e) => e.type === "turn.completed")).toMatchObject({ outcome: "completed" });
    expect(replies()).toMatch(/tea/i);
  });

  it("interrupts a running turn", { timeout: 240_000 }, async () => {
    const cwd = workdir();
    const session = await harness.createSession({ cwd, mode: "ask", ...cheap });
    const { until } = collect(session);
    await session.send([{ type: "text", text: "Count slowly from 1 to 500, one number per line, explaining each number in a sentence." }]);
    // Claude may stream text, or decide to write a script and ask to run it:
    // interrupt as soon as the turn shows any activity.
    await until((e) => e.type === "item.delta" || e.type === "request.opened" || (e.type === "item.started" && e.item.kind === "tool"));
    await session.interrupt();
    expect(await until((e) => e.type === "turn.completed")).toMatchObject({ outcome: "interrupted" });
  });

  it("resumes a closed conversation in a new process", { timeout: 300_000 }, async () => {
    const cwd = workdir();
    const first = await harness.createSession({ cwd, mode: "ask", ...cheap });
    const a = collect(first);
    await first.send([{ type: "text", text: "Remember the word pineapple. Reply with just: OK" }]);
    await a.until((e) => e.type === "turn.completed");
    const handle = first.handle();
    await first.close();

    const second = await harness.resumeSession(handle, { cwd, mode: "ask", ...cheap });
    const b = collect(second);
    await second.send([{ type: "text", text: "What word did I ask you to remember? Reply with just the word." }]);
    expect(await b.until((e) => e.type === "turn.completed")).toMatchObject({ outcome: "completed" });
    expect(b.replies()).toMatch(/pineapple/i);
  });
});
