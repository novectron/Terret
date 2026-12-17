import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { TerretClient } from "@terret/client-sdk";
import { git } from "../../../packages/git/src/git.ts";
import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { CodexHarness } from "../../../packages/harness-codex/src/harness.ts";
import type { ForkPoint, Item, PendingRequest, SessionSummary, SessionView, UserInput } from "@terret/protocol";
import { describe, expect, it, vi } from "vitest";
import { TerretServer } from "../src/server.ts";

const harnesses = ["claude", "codex"] as const;
type Harness = typeof harnesses[number];
type Report = Record<string, unknown> & { events: object[] };
const turnTimeout = 240_000;
const count = "Count from 1 to 40, one number per line, then reply END.";
const text = (value: string): UserInput => [{ type: "text", text: value }];
const idle = (view: SessionView) => view.status === "idle" && view.activeTurnId === null && !view.requests.length;
const itemRefs = (items: Item[]) => items.map(({ kind, id, turnId }) => ({ kind, id, turnId }));

function userMessages(view: SessionView) {
  return view.items.filter(i => i.kind === "user_message").map(({ turnId, input }) => ({
    turnId, text: input.flatMap(p => p.type === "text" ? [p.text] : []).join("\n"),
  }));
}

function watch(client: TerretClient, sessionId: string, report: Report) {
  const ref = { sessionId }, started: string[] = [];
  const answered = new Set<string>();
  function allow(request: PendingRequest) {
    if (answered.has(request.id)) return;
    answered.add(request.id);
    const approval = { sessionId, requestId: request.id, kind: request.kind, decision: "allow" } as const;
    report.events.push(approval);
    void client.request("session.respond", { ...ref, requestId: request.id, response: { kind: "decision", decision: "allow" } })
      .catch(err => report.events.push({ ...approval, error: String(err) }));
  }
  client.on("session.event", ({ sessionId: id, event }) => {
    if (id !== sessionId) return;
    if (event.type === "request.opened") allow(event.request);
    if (event.type === "turn.started") started.push(event.turnId);
    if (event.type === "turn.started" || event.type === "turn.completed") report.events.push({ sessionId, ...event });
  });
  async function read() {
    const { view } = await client.request("session.subscribe", ref);
    for (const request of view.requests) allow(request);
    return view;
  }
  function until(message: string, matches: (view: SessionView) => boolean) {
    return vi.waitUntil(async () => {
      const view = await read();
      if (view.status === "error" || view.status === "closed") throw new Error(view.statusMessage ?? view.status);
      return matches(view) && view;
    }, { message, timeout: turnTimeout, interval: 150 });
  }
  // Idle can also be the gap between two deliveries. Wait for the intended input to appear.
  const idleAfter = (prompt: string) => until(`Waiting for idle after "${prompt}"`, v =>
    idle(v) && userMessages(v).some(m => m.text === prompt && m.turnId !== null));
  const send = (prompt: string) => client.request("session.send", { ...ref, input: text(prompt) });
  async function startTurn(prompt: string) {
    const { turnId } = await send(prompt);
    if (!turnId) throw new Error(`Expected a new turn for "${prompt}"`);
    return turnId;
  }
  const list = () => client.request("session.queue.list", ref);
  return { ref, read, until, idleAfter, send, startTurn, list, started };
}

async function cheapDraft(client: TerretClient, harness: Harness, cwd: string) {
  const { models } = await client.request("harness.catalog", { harness, cwd });
  const model = harness === "claude"
    ? models.find(m => m.id === "haiku") ?? models.find(m => /haiku/i.test(m.id) || /haiku/i.test(m.label))
    : models.find(m => /-nano\b/.test(m.id)) ?? models.find(m => /-luna\b/.test(m.id)) ?? models.find(m => /-mini\b/.test(m.id));
  if (!model) throw new Error(`No ${harness === "claude" ? "Haiku" : "small Codex model"} in the installed catalog`);
  return { model: model.id, effort: "low", mode: "auto-edit" as const };
}

type Scenario = {
  client: TerretClient; parent: SessionSummary; cwd: string; report: Report; restart(): Promise<TerretClient>;
};

async function withSession(harness: Harness, scenario: string, run: (s: Scenario) => Promise<void>) {
  const start = performance.now();
  const root = realpathSync(mkdtempSync(join(homedir(), "terret-solo-live-")));
  const cwd = join(root, "project"), dataDir = join(root, "data");
  const report: Report = { scenario, harness, events: [] };
  let server: TerretServer | undefined, client: TerretClient | undefined;
  async function connect() {
    const ctx = { log() {} };
    server = new TerretServer({ dataDir, harnesses: [new ClaudeHarness(ctx), new CodexHarness(ctx)] });
    await server.start();
    client = new TerretClient({ url: `ws://127.0.0.1:${server.port}`, token: server.token,
      client: { kind: "test", name: "Solo queue live" }, requestTimeoutMs: turnTimeout });
    await client.connect();
    return client;
  }
  async function restart() {
    client?.close();
    await server!.stop();
    return connect();
  }
  try {
    mkdirSync(cwd);
    writeFileSync(join(cwd, "seed.txt"), "seed\n");
    await git(cwd, ["init", "-qb", "main"]);
    await git(cwd, ["add", "--", "seed.txt"]);
    await git(cwd, ["-c", "user.name=Solo queue", "-c", "user.email=solo@example.invalid", "commit", "--no-gpg-sign", "-qm", "Seed"]);
    const c = await connect();
    const project = await c.request("project.add", { path: cwd });
    const draft = await cheapDraft(c, harness, cwd);
    report.draft = draft;
    const parent = await c.request("session.create", { projectId: project.id, harness, draft });
    report.sessionId = parent.id;
    await run({ client: c, parent, cwd, report, restart });
  } catch (err) {
    report.error = String(err);
    throw err;
  } finally {
    try {
      console.info(JSON.stringify({ ...report, wallSeconds: Math.round((performance.now() - start) / 1000) }, null, 1));
    } finally {
      client?.close();
      // Claude Code can still be exiting after the server stops, and Windows keeps its working folder until it has.
      try { await server?.stop(); } finally {
        await vi.waitUntil(() => {
          try { rmSync(root, { recursive: true, force: true }); return true; }
          catch (err) { if ((err as NodeJS.ErrnoException).code !== "EPERM" && (err as NodeJS.ErrnoException).code !== "EBUSY") throw err; return false; }
        }, { timeout: 30_000, interval: 500 });
      }
    }
  }
}

async function turn(session: ReturnType<typeof watch>, prompt: string) {
  const turnId = await session.startTurn(prompt);
  const view = await session.idleAfter(prompt);
  return { turnId, view };
}

// A CLI can add session-wide notices when a child opens. Compare the actual conversation.
const conversation = (view: SessionView) => view.items.filter(i => i.turnId !== null || i.kind !== "notice");

function expectFirstTurn(child: SessionView, first: SessionView) {
  const childTurn = userMessages(child)[0]?.turnId;
  expect(childTurn).toBeTruthy();
  // Claude remaps copied message and turn IDs. The contents and grouping must survive the copy.
  expect(conversation(child)).toEqual(conversation(first).map(item => ({
    ...item, id: expect.any(String), turnId: item.turnId === null ? null : childTurn,
  })));
}

async function queueAndHistory({ client, parent, cwd, report }: Scenario) {
  const session = watch(client, parent.id, report);
  const { ref } = session;
  await session.until("Waiting for the new session", idle);
  const file = (name: string) => existsSync(join(cwd, name)) ? readFileSync(join(cwd, name), "utf8") : null;
  const files = () => ({ a: file("a.txt"), b: file("b.txt") });
  const createA = "Use your file tool to create a.txt containing the word one, then reply DONE.";
  const createB = "Use your file tool to create b.txt containing the word two, then reply DONE.";
  const first = await turn(session, createA);
  const afterFirst = files();
  report.first = { turnId: first.turnId, files: afterFirst, items: itemRefs(first.view.items) };
  expect(afterFirst.a).not.toBeNull();
  expect(afterFirst.b).toBeNull();
  const second = await turn(session, createB);
  const afterSecond = files();
  report.second = { turnId: second.turnId, files: afterSecond, items: itemRefs(second.view.items) };
  expect(afterSecond.a).not.toBeNull();
  expect(afterSecond.b).not.toBeNull();

  const t3 = await session.startTurn(count);
  await session.until("Waiting for T3 to run", v => v.status === "working" && v.activeTurnId === t3);
  const startsDuringT3 = session.started.length;
  const q1 = "Reply QUEUED-ONE.", q2 = "Reply QUEUED-TWO.", q3 = "Reply QUEUED-THREE.";
  for (const prompt of [q1, q2, q3]) await session.send(prompt);
  const rows = await session.list();
  report.queued = rows;
  expect(rows.map(r => r.input)).toEqual([q1, q2, q3].map(text));
  report.edit = await client.request("session.queue.edit", { ...ref, id: rows[1]!.id });
  expect(report.edit).toEqual({ status: "removed", input: text(q2) });
  report.cancel = await client.request("session.queue.cancel", { ...ref, id: rows[2]!.id });
  expect(report.cancel).toEqual({ status: "removed" });
  const chosen = { ...ref, id: rows[0]!.id };
  report.sendNow = await client.request("session.queue.sendNow", chosen);
  expect(report.sendNow).toEqual({ status: "accepted" });
  const settled = await session.idleAfter(q1);
  const messages = userMessages(settled), delivered = messages.find(m => m.text === q1)!;
  const nextTurn = session.started[startsDuringT3];
  const delivery = delivered.turnId === t3 ? "steer" : delivered.turnId === nextTurn ? "next turn" : "unexpected turn";
  report.delivery = { t3, messages, as: delivery };
  expect(messages.map(m => m.text)).toEqual([createA, createB, count, q1]);
  expect(["steer", "next turn"]).toContain(delivery);
  report.remaining = await session.list();
  expect(report.remaining).toEqual([]);
  report.cancelSent = await client.request("session.queue.cancel", chosen);
  expect(report.cancelSent).toEqual({ status: "alreadySent" });

  async function fork(point: ForkPoint) {
    const child = await client.request("session.fork", { ...ref, point });
    const session = watch(client, child.id, report);
    const view = await session.until("Waiting for the fork", idle);
    return { child, session, view };
  }
  const after = await fork({ turnId: first.turnId, position: "after" });
  report.forkAfter = { id: after.child.id, items: itemRefs(after.view.items) };
  expectFirstTurn(after.view, first.view);
  const answer = await turn(after.session, "Which file did you create first? Reply with the file name only.");
  const reply = answer.view.items.filter(i => i.kind === "assistant_message").findLast(i => i.turnId === answer.turnId)?.text;
  report.forkReply = reply ?? null;
  expect.soft(reply).toMatch(/\ba\.txt\b/i);

  const before = await fork({ turnId: second.turnId, position: "before" });
  report.editSecond = { id: before.child.id, items: itemRefs(before.view.items) };
  expectFirstTurn(before.view, first.view);
  const fresh = await fork({ turnId: first.turnId, position: "before" });
  const isFresh = fresh.child.title === parent.title && fresh.child.nativeId !== null && fresh.child.nativeId !== parent.nativeId;
  report.editFirst = { fresh: isFresh, id: fresh.child.id, nativeId: fresh.child.nativeId, title: fresh.child.title, items: itemRefs(fresh.view.items) };
  expect(isFresh).toBe(true);
  expect(fresh.child).toMatchObject({ projectId: parent.projectId, cwd: parent.cwd });
  expect(fresh.child.id).not.toBe(parent.id);
  expect(fresh.view.items).toEqual([]);

  const itemsBefore = (await session.read()).items;
  const target = { ...ref, turnId: second.turnId };
  const restored = await client.request("session.rewind", { ...target, choices: { files: true, conversation: false } });
  const afterRestore = files(), itemsAfter = (await session.read()).items;
  report.filesOnly = { outcome: restored, files: afterRestore, before: itemRefs(itemsBefore), after: itemRefs(itemsAfter) };
  expect(restored).toMatchObject({ conversation: false, files: { canRewind: true } });
  expect(afterRestore).toEqual({ a: afterFirst.a, b: null });
  expect(itemsAfter).toEqual(itemsBefore);

  // A second accidental file restore would otherwise leave the already-restored tree looking correct.
  writeFileSync(join(cwd, "b.txt"), "local edit after restore\n");
  const beforeChat = files();
  const rewound = await client.request("session.rewind", { ...target, choices: { files: false, conversation: true } });
  const view = await session.until("Waiting for the rewound session", idle), afterChat = files();
  report.chatOnly = { outcome: rewound, before: beforeChat, after: afterChat, items: itemRefs(view.items) };
  expect(rewound).toEqual({ ok: true, conversation: true });
  expect(conversation(view)).toEqual(conversation(first.view));
  expect(afterChat).toEqual(beforeChat);

  const prior = new Set(view.items.filter(i => i.kind === "compaction").map(i => i.id));
  const finishedCompaction = (v: SessionView) => v.items.filter(i => i.kind === "compaction")
    .findLast(i => !prior.has(i.id) && i.status !== "in_progress");
  await client.request("session.compact", ref);
  const compacted = await session.until("Waiting for manual compaction", v => idle(v) && !!finishedCompaction(v));
  const compact = finishedCompaction(compacted)!;
  report.compaction = { ...compact, tokensBefore: compact.tokensBefore ?? null, tokensAfter: compact.tokensAfter ?? null,
    contextWindow: compact.contextWindow ?? null };
  expect(compact.status).toBe("completed");

  if (parent.harness === "claude") {
    await expect(client.request("session.fork", { ...ref, point: { turnId: first.turnId, position: "after" } }))
      .rejects.toThrow("The CLI keeps only a summary of the conversation before its last compaction.");
    report.filesBeforeCompaction = await client.request("session.rewind", { ...ref, turnId: first.turnId, choices: { files: true, conversation: false } });
    expect(report.filesBeforeCompaction).toMatchObject({ conversation: false, files: { source: "native" } });
  }
}

async function heldAfterRestart({ client, parent, report, restart }: Scenario) {
  const session = watch(client, parent.id, report);
  await session.until("Waiting for the new session", idle);
  const long = "Read seed.txt with your file tool, then count from 1 to 100, one number per line.";
  const held = "Reply HELD.", after = "Reply AFTER.";
  const turnId = await session.startTurn(long);
  await session.send(held);
  const rows = await session.list();
  report.beforeStop = { turnId, queued: rows };
  expect(rows.map(r => r.input)).toEqual([text(held)]);
  // A local turn.started can precede the CLI saving its first prompt. Let the read reach the CLI.
  const running = await session.until("Waiting for the CLI to work on the restart turn", v => {
    if (idle(v) && userMessages(v).some(m => m.turnId === turnId)) throw new Error("The restart turn ended before shutdown");
    return v.status === "working" && v.activeTurnId === turnId && v.items.some(i =>
      i.turnId === turnId && (i.kind === "tool" || (i.kind === "assistant_message" && i.status === "completed")));
  });
  report.atShutdown = { activeTurnId: running.activeTurnId, items: itemRefs(running.items) };
  const recovered = watch(await restart(), parent.id, report);
  await recovered.read();
  await delay(10_000); // The full observation window is the assertion here.
  const quiet = await recovered.read(), stillQueued = await recovered.list();
  report.afterTenSeconds = { started: [...recovered.started], activeTurnId: quiet.activeTurnId, messages: userMessages(quiet), queued: stillQueued };
  expect(recovered.started).toEqual([]);
  expect(idle(quiet)).toBe(true);
  expect(userMessages(quiet)).toEqual([{ turnId, text: long }]);
  expect(quiet.items.every(i => i.turnId === null || i.turnId === turnId)).toBe(true);
  expect(stillQueued).toEqual(rows.map(row => ({ ...row, held: true })));

  await recovered.send(after);
  const messages = userMessages(await recovered.idleAfter(after));
  const remaining = await recovered.list();
  report.released = { messages, remaining };
  expect(messages.map(m => m.text)).toEqual([long, held, after]);
  expect(remaining).toEqual([]);
}

describe.skipIf(process.env.TERRET_LIVE !== "1")("Solo queue and restart", () => {
  it.each(harnesses)("%s queues, forks, rewinds and compacts", { timeout: 1_200_000 },
    harness => withSession(harness, "solo-queue-and-history", queueAndHistory));
  it.each(harnesses)("%s holds queued input across a restart", { timeout: 900_000 },
    harness => withSession(harness, "solo-restart", heldAfterRestart));
});
