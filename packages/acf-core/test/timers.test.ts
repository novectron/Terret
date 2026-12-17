import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { createKernel, type Actor, type Kernel } from "../src/index.ts";
import { Store } from "../src/store.ts";
import { advanceTimers, startTimer } from "../src/timers.ts";

const host: Actor = { kind: "host" };
const user: Actor = { kind: "user" };
const mira: Actor = { kind: "agent", id: "mira" };
const deadlineMs = 30 * 60 * 1000;

function ok(kernel: Kernel, actor: Actor, op: string, args: unknown, key?: string) {
  const result = kernel.dispatch({ actor, op, args, key });
  if (!result.ok) throw new Error(`${op}: ${result.error.message}`);
  return result.value;
}

describe("active-time timers", () => {
  it("accepts only whole, nonnegative active milliseconds from the host", () => {
    const kernel = createKernel({ file: ":memory:" });
    try {
      ok(kernel, user, "participants.add", { id: "mira", displayName: "Mira", userName: "User" });
      const { id } = ok(kernel, mira, "raise", { kind: "plan", body: { tasks: [{ title: "Review", acceptanceCriteria: ["Checked"] }], vote: true } }) as { id: string };
      for (const actor of [mira, user]) {
        expect(kernel.dispatch({ actor, op: "host.advance", args: { ms: deadlineMs } })).toMatchObject({ error: { code: "forbidden" } });
      }
      for (const ms of [-1, 1.5, "1", NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
        expect(kernel.dispatch({ actor: host, op: "host.advance", args: { ms } })).toMatchObject({ error: { code: "invalid_args" } });
      }
      ok(kernel, host, "host.advance", { ms: 0 });
      expect(ok(kernel, user, "decisions.get", { id })).toMatchObject({ state: "open", vote: { state: "open" } });
      ok(kernel, host, "host.advance", { ms: deadlineMs });
      expect(ok(kernel, user, "decisions.get", { id })).toMatchObject({
        state: "rejected", vote: { state: "failed", answers: [], tally: { yes: 0, no: 0, abstain: 1 } },
      });
      expect(kernel.drainOutbox().map(e => e.kind)).toEqual([
        "decision.closed", "deliver",
      ]);
    } finally {
      kernel.close();
    }
  });

  it("fires in order of remaining time with stable ties and rolls back the whole advance if a handler fails", () => {
    let sequence = 0;
    const store = new Store({ file: ":memory:", clock: () => 7, ids: () => `effect-${++sequence}` });
    try {
      store.transaction(() => {
        startTimer(store, "notice", "z", 10);
        startTimer(store, "notice", "later", 20);
        startTimer(store, "notice", "a", 10);
        startTimer(store, "notice", "first", 5);
      });
      let fail = true;
      const advance = advanceTimers({
        notice(store, subject) {
          if (fail && subject === "z") throw new Error("Delivery effect failed");
          store.emit("approval.requested", { decisionId: subject });
        },
      });
      const tick = (ms: number) => store.transaction(() => advance(store, host, { ms }));
      expect(() => tick(10)).toThrow("Delivery effect failed");
      expect(store.drainOutbox()).toEqual([]);
      fail = false;
      expect(tick(4)).toMatchObject({ value: { fired: [] } });
      tick(6);
      const approval = (decisionId: string) => ({ kind: "approval.requested", payload: { decisionId } });
      expect(store.drainOutbox()).toMatchObject(["first", "a", "z"].map(approval));
      expect(tick(9)).toMatchObject({ value: { fired: [] } });
      tick(1);
      expect(store.drainOutbox()).toMatchObject(["first", "a", "z", "later"].map(approval));
    } finally {
      store.db.close();
    }
  });

  it("resumes a vote with exactly one active millisecond remaining after downtime", () => {
    const dir = mkdtempSync(join(tmpdir(), "acf-vote-"));
    const file = join(dir, "team.sqlite3");
    let now = 10;
    let sequence = 0;
    const options = { file, clock: () => now, ids: () => `id-${++sequence}` };
    try {
      let id: string;
      const kernel = createKernel(options);
      try {
        for (const other of ["mira", "theo", "sam"]) ok(kernel, user, "participants.add", { id: other, displayName: other, userName: "User" });
        ok(kernel, host, "host.setPresence", { agent: "sam", state: "offline" });
        ({ id } = ok(kernel, mira, "raise", { kind: "plan", body: { tasks: [{ title: "Review", acceptanceCriteria: ["Checked"] }], vote: true } }) as { id: string });
        ok(kernel, mira, "vote", { decision: id, answer: "yes", reason: "Checked" });
        const tick = { ms: deadlineMs - 1 };
        ok(kernel, host, "host.advance", tick, "first tick");
        ok(kernel, host, "host.advance", tick, "first tick");
        expect(ok(kernel, user, "decisions.get", { id })).toMatchObject({ vote: { state: "open" } });
        expect(kernel.drainOutbox().map(e => e.kind)).toEqual(["deliver", "deliver"]);
        kernel.ackOutbox(kernel.drainOutbox().map(e => e.id));
      } finally {
        kernel.close();
      }

      now += 90 * 24 * 60 * 60 * 1000;
      const reopened = createKernel(options);
      try {
        ok(reopened, host, "host.advance", { ms: 0 });
        expect(ok(reopened, user, "decisions.get", { id })).toMatchObject({
          state: "open", vote: { state: "open", electorate: ["mira", "theo", "sam"], answers: [{ agent: "mira", reason: "Checked" }] },
        });
        expect(reopened.drainOutbox()).toEqual([]);
        ok(reopened, host, "host.advance", { ms: 1 });
        expect(reopened.drainOutbox()).toMatchObject([
          { kind: "approval.requested", payload: { decisionId: id } },
        ]);
        ok(reopened, user, "decisions.rule", { id, approve: true });
        expect(ok(reopened, user, "decisions.get", { id })).toMatchObject({ state: "approved" });
      } finally {
        reopened.close();
      }
      const saved = new DatabaseSync(file);
      try {
        expect(saved.prepare("SELECT state FROM presence WHERE agent = 'sam'").get()).toEqual({ state: "offline" });
        expect(saved.prepare("SELECT remaining_ms FROM timers WHERE kind = 'vote.deadline'").all()).toEqual([]);
      } finally {
        saved.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
