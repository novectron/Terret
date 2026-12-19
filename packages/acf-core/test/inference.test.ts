import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { host, mira, testTeam, theo, user } from "./attention-fixture.ts";

let team: ReturnType<typeof testTeam>;
beforeEach(() => {
  team = testTeam();
  team.add("m", "Mira");
  team.add("t", "Theo");
});
afterEach(() => team.kernel.close());

function wake() {
  team.tick();
  const deliveries = team.deliveries("m");
  expect(deliveries).toHaveLength(1);
  return deliveries[0]!;
}
const ids = (delivery: { items: { id: string }[] }) => delivery.items.map(item => item.id);
const discardedText = "[Team notice: Your earlier claims, votes and submissions remain in force; see my_status.]\n\n";

describe("turn attribution and obligations", () => {
  it("infers only for starts attributed to this agent and counts only linked replies in the same thread", () => {
    team.ok(user, "threads.create", { name: "work", members: ["m", "t"] });
    team.post(mira, "Before either question");
    team.post(user, "@everyone first?");
    team.post(theo, "@Mira second?", "work");
    team.tick();
    const deliveries = team.deliveries();
    const start = deliveries.find(delivery => delivery.agent === "m")!;
    const foreign = deliveries.find(delivery => delivery.agent === "t")!;
    team.start("T", start);
    team.post(mira, "Reply in work", "work", { refs: ["#1"] });
    team.end("T", [...ids(start), ...ids(foreign), "unknown"]);
    expect(team.status().obligations).toEqual([{ ref: "#general 2", state: "no_reply" }, { ref: "#work 1", state: "answered" }]);
    expect(team.status(theo).obligations).toEqual([{ ref: "#general 2", state: "open" }]);
    team.tick();
    expect(team.deliveries("m")).toEqual([]);
  });

  it("keeps a confirmed steer open across unrelated posts and discard until the recipient links it", () => {
    team.start("T", null, "fabric");
    team.post(theo, "@Mira confirm the change?");
    const [steer] = team.deliveries("m");
    team.ok(host, "host.deliverySteered", { agent: "m", turnId: "T", dispatchId: steer!.dispatchId });
    team.post(mira, "Finished the sidebar. See #1.");
    team.end("T", []);
    team.ok(host, "host.turnDiscarded", { agent: "m", turnIds: ["T"] });
    expect(team.status().obligations).toEqual([{ ref: "#general 1", state: "open" }]);
    team.post(mira, "Checking now", "general", { refs: ["#1"] });
    expect(team.status().obligations[0]?.state).toBe("answered");
  });

  it("keeps omitted items and steers open even if the host includes the steer id, then counts their notices as starts", () => {
    team.post(theo, "@Mira first?");
    team.post(theo, "@Mira omitted?");
    const start = wake();
    team.start("T", start);
    team.post(theo, "@Mira steered?");
    team.post(theo, "@Mira FYI", "general", { needsReply: false });
    const steers = team.deliveries("m");
    expect(steers.map(row => row.mode)).toEqual(["steer", "steer"]);
    for (const steer of steers) team.ok(host, "host.deliverySteered", { agent: "m", turnId: "T", dispatchId: steer.dispatchId });
    team.end("T", [start.items[0]!.id, ...steers.flatMap(ids)]);
    expect(team.status().unreadCount).toBe(0);
    expect(team.status().obligations.map(row => row.state)).toEqual(["no_reply", "open", "open"]);
    const notices = wake();
    expect(notices.items.map(item => item.text)).toEqual([2, 3].map(n => `[Team notice: still open: reply to Theo in #general (#${n}).]\n\n`));
    expect(notices.items.every(item => item.kind === "notice")).toBe(true);
    expect(ids(notices)).not.toContain(steers[0]!.items[0]!.id);
    team.start("next", notices);
    team.end("next", ids(notices));
    expect(team.status().obligations.map(row => row.state)).toEqual(["no_reply", "no_reply", "no_reply"]);
    team.tick();
    expect(team.deliveries()).toEqual([]);
  });

  it.each(["mixed", "private", "other"])("uses the final %s kind and makes no negative inference", kind => {
    team.post(theo, "@Mira?");
    const start = wake();
    team.start("T", start);
    team.end("T", ids(start), "completed", kind);
    expect(team.status().obligations).toEqual([{ ref: "#general 1", state: "open" }]);
    const notice = wake();
    expect(notice.items).toMatchObject([{ kind: "notice", number: 1 }]);
  });

  it("accepts a final fabric binding after a provisional start with no dispatch and excludes a surviving steer", () => {
    team.post(theo, "@Mira first?");
    const start = wake();
    team.start("T", null, "other");
    team.post(theo, "@Mira steer?");
    const [steer] = team.deliveries("m");
    team.end("T", [...ids(start), ...ids(steer!)]);
    team.start("survivor", steer!, "other");
    team.end("survivor", ids(steer!), "completed", "other");
    expect(team.status().obligations.map(row => row.state)).toEqual(["no_reply", "open"]);
  });

  it("keeps unrelated requests open when a late binding corrects the dispatch", () => {
    team.ok(user, "threads.create", { name: "work", members: ["m", "t"] });
    team.post(theo, "@Mira preliminary?", "work");
    const provisional = wake();
    team.post(theo, "@Mira A?");
    team.post(theo, "@Mira B?", "work");
    const actual = wake();
    team.post(mira, "Outside this turn");
    team.start("T", provisional);
    team.post(mira, "During this turn", "work", { refs: ["#2"] });
    team.end("T", ids(actual));
    expect(team.status().obligations).toEqual([
      { ref: "#work 1", state: "open" }, { ref: "#general 1", state: "no_reply" }, { ref: "#work 2", state: "answered" },
    ]);
  });

  it("queues deliverable items during a private turn and counts them only when their queued dispatch starts", () => {
    team.start("user", null, "private");
    team.post(theo, "Earlier context");
    team.post(theo, "@Mira?");
    const [queued] = team.deliveries("m");
    expect(queued).toMatchObject({ mode: "queue", items: [{ kind: "message", number: 1 }, { kind: "message", number: 2 }] });
    expect(team.status().unreadCount).toBe(0);
    team.end("user", ids(queued!), "failed", "private");
    team.tick(20_000);
    expect(team.deliveries("m")).toEqual([]);
    team.start("queued", queued!);
    team.end("queued", ids(queued!));
    expect(team.status().obligations).toEqual([{ ref: "#general 2", state: "no_reply" }]);
  });

  it("reminds an unanswered voter once without casting a ballot, including on repeated host reports", () => {
    const { id } = team.ok(user, "raise", { kind: "plan", body: { tasks: [{ title: "Review", acceptanceCriteria: ["Checked"] }], vote: true } }) as { id: string };
    const invitation = wake();
    team.start("vote", invitation);
    team.end("vote", ids(invitation));
    team.end("vote", ids(invitation));
    const reminder = wake();
    expect(reminder.items).toMatchObject([{ kind: "notice", text: `[Team notice: still open: vote on ${id}.]\n\n` }]);
    team.start("reminder", reminder);
    team.end("reminder", ids(reminder));
    team.tick();
    expect(team.deliveries()).toEqual([]);
    expect(team.ok(user, "decisions.get", { id })).toMatchObject({ vote: { state: "open", answers: [] } });
    team.ok(mira, "vote", { decision: id, answer: "yes" });
    expect(team.status()).toMatchObject({ votes: [{ decision: id, answer: "yes" }] });
  });

  it("drops a scheduled reminder if the voter answers before composition", () => {
    const { id } = team.ok(user, "raise", { kind: "plan", body: { tasks: [{ title: "Review", acceptanceCriteria: ["Checked"] }], vote: true } }) as { id: string };
    const invitation = wake();
    team.start("T", invitation);
    team.end("T", ids(invitation));
    team.ok(mira, "vote", { decision: id, answer: "no" });
    team.tick();
    expect(team.deliveries("m")).toEqual([]);
  });

  it("carries an unanswered steered ballot forward as a notice with an attributable start", () => {
    team.start("running", null);
    const { id } = team.ok(user, "raise", { kind: "plan", body: { tasks: [{ title: "Review", acceptanceCriteria: ["Checked"] }], vote: true } }) as { id: string };
    const [steer] = team.deliveries("m");
    team.ok(host, "host.deliverySteered", { agent: "m", turnId: "running", dispatchId: steer!.dispatchId });
    team.end("running", ids(steer!));
    const notice = wake();
    expect(notice.items.map(item => item.text)).toEqual([`[Team notice: still open: vote on ${id}.]\n\n`]);
    team.start("vote", notice);
    team.end("vote", ids(notice));
    const reminder = wake();
    expect(reminder.items[0]!.text).toEqual(notice.items[0]!.text);
    team.start("reminder", reminder);
    team.end("reminder", ids(reminder));
    team.tick();
    expect(team.deliveries("m")).toEqual([]);
  });
});

describe("failed, interrupted and discarded turns", () => {
  it("backs off failed starts in active time, retains their form, and prevents another wake from bypassing backoff", () => {
    team.post(theo, "Passive context");
    team.post(theo, "@Mira?");
    const start = wake();
    team.start("failed", start);
    team.end("failed", ids(start), "failed");
    team.post(theo, "@Mira unrelated", "general", { needsReply: false });
    expect(wake().items.map(item => item.number)).toEqual([3]);
    team.tick(2999);
    expect(team.deliveries("m")).toEqual([]);
    team.tick(1);
    const [retry] = team.deliveries("m");
    expect(retry!.items.map(item => item.text)).toEqual(start.items.map(item => item.text));
    expect(ids(retry!)).not.toEqual(ids(start));
    team.start("again", retry!);
    team.end("again", ids(retry!), "failed");
    team.tick(9999);
    expect(team.deliveries("m")).toEqual([]);
    team.tick(1);
    expect(team.deliveries("m")).toMatchObject([{ mode: "wake", items: [{ kind: "message" }, { kind: "message" }] }]);
    expect(team.status().obligations).toEqual([{ ref: "#general 2", state: "open" }]);
  });

  it("releases interrupted items after the following private turn and lists only applied calls on the very next delivery", () => {
    team.post(theo, "Context");
    team.post(theo, "@Mira?");
    const start = wake();
    team.start("cut", start);
    const args = { thread: "general", text: "I already posted.", refs: ["#2"] };
    team.ok(mira, "messages.send", args, "once");
    team.ok(mira, "messages.send", args, "once");
    team.ok(mira, "messages.read", { thread: "general" });
    team.ok(mira, "threads.create", { name: "mine" });
    expect(team.call(mira, "threads.create", { name: "mine" }).ok).toBe(false);
    team.end("cut", ids(start), "interrupted");
    team.presence("idle");
    team.tick(30_000);
    expect(team.deliveries("m")).toEqual([]);
    team.start("user", null, "private");
    team.post(theo, "Incoming", "dm-mira");
    const [queued] = team.deliveries("m");
    expect(queued).toMatchObject({ mode: "queue", items: [
      { text: "[Team notice: Actions that took effect in the interrupted turn: messages.send #general (#3), threads.create mine.]\n\n" },
      { kind: "message", text: expect.stringContaining("Incoming") },
    ] });
    team.tick(30_000);
    expect(team.deliveries("m")).toEqual([]);
    team.end("user", [], "completed", "private");
    expect(wake().items.map(item => item.number)).toEqual([1, 2]);
    expect(team.status().obligations).toEqual([{ ref: "#general 2", state: "answered" }]);
  });

  it.each(["before", "after"])("retains Stop work when Hold arrives %s interruption until explicit resume", when => {
    team.post(theo, "@Mira?");
    const start = wake();
    team.start("cut", start);
    if (when === "before") team.presence("held");
    team.end("cut", ids(start), "interrupted");
    if (when === "after") team.presence("held");
    team.tick(30_000);
    expect(team.deliveries("m")).toEqual([]);
    team.presence("idle");
    expect(wake().items.map(item => item.text)).toEqual(start.items.map(item => item.text));
  });

  it("rewinds only the selected turn's open obligations, leaves replies in force and coalesces a clear into one notice", () => {
    team.ok(user, "threads.create", { name: "work", members: ["m", "t"] });
    team.post(theo, "FYI");
    team.post(theo, "@Mira answered?");
    team.post(theo, "@Mira open?", "work");
    const first = wake();
    team.start("one", first);
    team.post(mira, "Answered in General", "general", { refs: ["#2"] });
    team.end("one", ids(first));
    team.post(theo, "@Mira second?");
    const second = wake();
    team.start("two", second);
    team.end("two", ids(second));
    expect(team.status().obligations.map(row => row.state)).toEqual(["answered", "no_reply", "no_reply"]);
    team.ok(host, "host.turnDiscarded", { agent: "m", turnIds: ["two"] });
    const partial = wake();
    expect(partial.items.map(item => item.text)).toEqual(["[Team notice: still open: reply to Theo in #general (#4).]\n\n", discardedText]);
    team.start("three", partial);
    team.end("three", ids(partial));
    team.ok(host, "host.turnDiscarded", { agent: "m", turnIds: "all" }, "clear");
    team.ok(host, "host.turnDiscarded", { agent: "m", turnIds: "all" }, "clear");
    const clear = wake();
    expect(clear.items.map(item => item.text)).toEqual([
      "[Team notice: still open: reply to Theo in #work (#1).]\n\n", "[Team notice: still open: reply to Theo in #general (#4).]\n\n", discardedText,
    ]);
    expect(team.ok(mira, "messages.read", { thread: "general" })).toMatchObject([{ number: 1 }, { number: 2 }, { number: 3 }, { number: 4 }]);
  });

  it("discards retry bodies, answered ballots and answered steers while keeping one notice and open obligations", () => {
    const { id } = team.ok(user, "raise", { kind: "plan", body: { tasks: [{ title: "Review", acceptanceCriteria: ["Checked"] }], vote: true } }) as { id: string };
    team.post(theo, "Passive");
    const start = wake();
    team.start("cut", start);
    team.ok(mira, "vote", { decision: id, answer: "yes" });
    team.post(theo, "@Mira steered?");
    const steer = team.deliveries("m")[0]!;
    team.post(mira, "Yes.", "general", { refs: ["#" + steer.items[0]!.number] });
    team.end("cut", [...ids(start), ...ids(steer)], "interrupted");
    team.ok(host, "host.turnDiscarded", { agent: "m", turnIds: "all" });
    expect(wake().items.map(item => item.text)).toEqual([discardedText]);
    expect(team.status()).toMatchObject({ votes: [{ decision: id, answer: "yes", state: "open" }] });
  });

  it("persists a running turn, its applied actions and the remaining retry timer across restarts", () => {
    const dir = mkdtempSync(join(tmpdir(), "acf-turn-"));
    let id = 0;
    const options = { file: join(dir, "team.db"), ids: () => `id-${++id}` };
    let running = testTeam(options);
    try {
      running.add("m", "Mira");
      running.post(user, "@Mira?");
      running.tick();
      const [start] = running.deliveries();
      running.start("original", start!);
      running.ok(mira, "threads.create", { name: "saved" });
      running.kernel.close();
      running = testTeam(options);
      running.end("original", ids(start!), "interrupted");
      running.start("user", null, "private");
      running.end("user", [], "completed", "private");
      running.tick();
      const [retry] = running.deliveries();
      expect(retry!.items.map(item => item.text)).toContain("[Team notice: Actions that took effect in the interrupted turn: threads.create saved.]\n\n");
      running.start("failure", retry!);
      running.end("failure", ids(retry!), "failed");
      running.tick(4999);
      running.kernel.close();
      running = testTeam(options);
      running.tick(0);
      expect(running.deliveries()).toEqual([]);
      running.tick(1);
      expect(running.deliveries()).toMatchObject([{ items: [{ number: 1 }, { kind: "notice" }] }]);
    } finally {
      running.kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("binds host callbacks to existing agents and validates lifecycle arguments without side effects", () => {
    const start = { agent: "m", turnId: "T", kind: "fabric", dispatchId: null };
    const end = { ...start, outcome: "completed", startedWith: [] };
    for (const actor of [mira, user]) {
      for (const [op, args] of [["host.turnStarted", start], ["host.turnEnded", end], ["host.turnDiscarded", { agent: "m", turnIds: "all" }]] as const) {
        expect(team.call(actor, op, args)).toMatchObject({ error: { code: "forbidden" } });
      }
    }
    expect(team.call(host, "host.turnStarted", { ...start, agent: "missing" })).toMatchObject({ error: { code: "not_found" } });
    expect(team.call(host, "host.turnStarted", { ...start, kind: "invalid" })).toMatchObject({ error: { code: "invalid_args" } });
    team.ok(host, "host.turnStarted", start);
    team.ok(host, "host.turnStarted", start);
    expect(team.call(host, "host.turnStarted", { ...start, turnId: "conflict" })).toMatchObject({ error: { code: "turn_active" } });
    expect(team.call(host, "host.turnEnded", { ...end, startedWith: "T" })).toMatchObject({ error: { code: "invalid_args" } });
    expect(team.call(host, "host.turnDiscarded", { agent: "m", turnIds: [1] })).toMatchObject({ error: { code: "invalid_args" } });
    team.ok(host, "host.turnEnded", end);
    expect(team.deliveries()).toEqual([]);
  });
});
