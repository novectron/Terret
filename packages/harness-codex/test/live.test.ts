/**
 * Live smoke test against the installed Codex CLI. Uses your Codex login and
 * a few small turns' worth of tokens, so it only runs when asked:
 *
 *   $env:TERRET_LIVE = "1"; npm run test:live -- packages/harness-codex/test/live.test.ts
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessSession } from "@terret/harness-api";
import type { SessionEvent } from "@terret/protocol";
import { afterAll, describe, expect, it, vi } from "vitest";
import { CodexHarness } from "../src/harness.ts";

const live = process.env.TERRET_LIVE === "1";
const log = process.env.TERRET_LIVE_VERBOSE ? (l: string, m: string, e?: unknown) => console.log(l, m, e ?? "") : () => {};
const harness = new CodexHarness({ log });
const dirs: string[] = [];
const sessions: HarnessSession[] = [];

afterAll(async () => {
  for (const s of sessions) await s.close();
  await harness.dispose();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function workdir() {
  const d = mkdtempSync(join(tmpdir(), "terret-codex-live-"));
  dirs.push(d);
  return d;
}

function collect(session: HarnessSession) {
  sessions.push(session);
  const events: SessionEvent[] = [];
  void (async () => {
    for await (const e of session.events()) {
      events.push(e);
      if (process.env.TERRET_LIVE_VERBOSE && e.type !== "item.delta") console.log(JSON.stringify(e).slice(0, 300));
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
  return { events, until };
}

async function cheapModel() {
  const catalog = await harness.catalog(tmpdir());
  const model = catalog.models.find((m) => m.isDefault) ?? catalog.models[0]!;
  const effort = model.efforts.find((e) => e.id === "low")?.id ?? model.defaultEffort;
  return { model: model.id, effort };
}

describe.skipIf(!live)("Codex (live)", () => {
  it("probes the installation and account", async () => {
    const probe = await harness.probe();
    expect(probe.installed).toBe(true);
    expect(probe.version).toMatch(/\d+\.\d+/);
    expect(probe.auth.state).toBe("signed-in");
  });

  it("lists models and modes", async () => {
    const catalog = await harness.catalog(tmpdir());
    expect(catalog.models.length).toBeGreaterThan(0);
    expect(catalog.models.some((m) => m.isDefault)).toBe(true);
  });

  it("runs a turn that edits a file in the workspace", { timeout: 240_000 }, async () => {
    const cwd = workdir();
    const session = await harness.createSession({ cwd, mode: "ask", ...(await cheapModel()) });
    const { until, events } = collect(session);
    await session.send([{ type: "text", text: "Create a file named hello.txt containing exactly the word pong. Then reply with just: DONE" }]);
    const done = await until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ outcome: "completed" });
    expect(readFileSync(join(cwd, "hello.txt"), "utf8").trim()).toBe("pong");

    const completed = events.filter((e) => e.type === "item.completed").map((e) => (e as { item: { kind: string } }).item);
    expect(completed.some((i) => i.kind === "user_message")).toBe(true);
    expect(completed.some((i) => i.kind === "assistant_message")).toBe(true);
    expect(events.some((e) => e.type === "usage.updated")).toBe(true);
  });

  it("asks before writing outside the workspace, and respects a denial", { timeout: 240_000 }, async () => {
    const cwd = workdir();
    const session = await harness.createSession({ cwd, mode: "ask", ...(await cheapModel()) });
    const { until, events } = collect(session);
    // Writing outside the workspace needs approval even in "ask" mode.
    const outside = workdir();
    const target = join(outside, "nope.txt");
    await session.send([
      {
        type: "text",
        text: `Use a shell command to create the file ${target} containing the word no. It is outside your workspace, so request approval to run it. If the request is declined, reply with just: DENIED`,
      },
    ]);
    // Refuse every request until the turn ends. Newer Codex versions may offer "Cancel turn" without "Decline".
    const denied = new Set<string>();
    const denyAll = setInterval(() => {
      for (const e of events) {
        if (e.type !== "request.opened" || denied.has(e.request.id)) continue;
        denied.add(e.request.id);
        const choices = "choices" in e.request ? e.request.choices : [];
        const refuse = choices.find((c) => c.id === "deny") ?? choices.find((c) => c.id === "cancel");
        if (refuse) void session.respond(e.request.id, { kind: "approval_choice", id: refuse.id });
      }
    }, 200);
    try {
      await until((e) => e.type === "turn.completed");
    } finally {
      clearInterval(denyAll);
    }
    const opened = events.filter((e) => e.type === "request.opened").map((e) => (e as Extract<SessionEvent, { type: "request.opened" }>).request);
    expect(opened.length).toBeGreaterThan(0);
    expect(["command", "file_change", "permissions"]).toContain(opened[0]!.kind);
    expect(existsSync(target)).toBe(false);
  });

  it("interrupts a running turn", { timeout: 240_000 }, async () => {
    const cwd = workdir();
    const session = await harness.createSession({ cwd, mode: "ask", ...(await cheapModel()) });
    const { until } = collect(session);
    await session.send([{ type: "text", text: "Count slowly from 1 to 500, one number per line, explaining each number in a sentence." }]);
    await until((e) => e.type === "turn.started");
    await until((e) => e.type === "item.delta");
    await session.interrupt();
    const done = await until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ outcome: "interrupted" });
  });
});
