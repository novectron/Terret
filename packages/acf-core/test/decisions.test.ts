import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createKernel, type Actor, type Kernel } from "../src/index.ts";

const user: Actor = { kind: "user" };
const host: Actor = { kind: "host" };
const agent = (id: string): Actor => ({ kind: "agent", id });
const deadlineMs = 30 * 60 * 1000;
let kernel: Kernel;

beforeEach(() => {
  let sequence = 0;
  kernel = createKernel({ file: ":memory:", clock: () => 0, ids: () => `id-${++sequence}` });
});
afterEach(() => kernel.close());

function call(op: string, args: unknown, actor = user, key?: string) {
  const result = kernel.dispatch({ actor, op, args, key });
  return !result.ok && result.error.code === "unread_items" ? kernel.dispatch({ actor, op, args, key }) : result;
}

function ok(op: string, args: unknown, actor = user, key?: string) {
  const result = call(op, args, actor, key);
  if (!result.ok) throw new Error(`${op}: ${result.error.message}`);
  return result.value;
}

function add(id: string, role = "Contributor") {
  ok("participants.add", { id, displayName: `Agent ${id}`, userName: "User", role }, host);
}

function raise(kind: string, body: unknown, actor = user) {
  const { id } = ok("raise", { kind, body }, actor) as { id: string };
  return id;
}

function planVote(actor = user) {
  return raise("plan", { tasks: [{ title: "Review", acceptanceCriteria: ["Checked"] }], vote: true }, actor);
}

function vote(decision: string, voter: string, answer: string, reason?: string) {
  return ok("vote", { decision, answer, reason }, agent(voter));
}

function takeEffects() {
  const effects = kernel.drainOutbox();
  kernel.ackOutbox(effects.map(effect => effect.id));
  return effects;
}

function refused(code: string) {
  return { ok: false, error: { code } };
}

describe("decisions and the Goal", () => {
  it("applies a user or supervisor Goal immediately and sends a contributor's Goal to the user", () => {
    add("lead", "Administrator");
    add("writer");
    const first = raise("goal", { text: "First Goal" });
    expect(ok("decisions.get", { id: first })).toMatchObject({ state: "approved", decidedBy: "user", raiser: user });
    expect((ok("team.status", {}) as { goal: unknown }).goal).toMatchObject({ text: "First Goal", state: "active" });
    expect(takeEffects().map(e => e.kind)).toEqual(["decision.closed"]);

    const supervised = raise("goal", { text: "Supervisor Goal" }, agent("lead"));
    expect(ok("decisions.get", { id: supervised })).toMatchObject({ state: "approved", decidedBy: agent("lead"), canDecide: [] });
    expect(takeEffects().map(e => e.kind)).toEqual(["decision.closed"]);
    const proposed = raise("goal", { text: "Second Goal" }, agent("writer"));
    expect(takeEffects()).toMatchObject([{ kind: "approval.requested", payload: { decisionId: proposed } }]);
    expect((ok("team.status", {}, agent("lead")) as { goal: unknown }).goal).toMatchObject({ text: "Supervisor Goal" });
    expect(ok("decisions.rule", { id: proposed, approve: true, reason: "Ready" }))
      .toMatchObject({ state: "approved", decidedBy: "user", reason: "Ready" });
    expect((ok("team.status", {}) as { goal: unknown }).goal).toMatchObject({ text: "Second Goal", state: "active" });
    expect(ok("decisions.list", {})).toMatchObject([{ id: first }, { id: supervised }, { id: proposed }]);
  });

  it("refuses invalid bodies, kinds and actors without opening decisions", () => {
    add("a");
    const cycle: Record<string, unknown> = {};
    for (const body of [undefined, {}, { text: "Done" }, { answer: "" }]) {
      expect(call("raise", { kind: "finish", body }, agent("a"))).toMatchObject({
        ok: false, error: { code: "invalid_args", message: expect.stringContaining("finish needs body: { answer: string }") },
      });
    }
    cycle.self = cycle;
    for (const body of [undefined, cycle, 1n, { nested: [NaN] }, { lost: undefined }]) {
      expect(call("raise", { kind: "plan", body }, agent("a"))).toMatchObject(refused("invalid_args"));
    }
    for (const args of [{ kind: "goal", body: { text: "  " } }, { kind: "finish", body: { answer: 1 } },
      { kind: "toString", body: {} }]) {
      expect(call("raise", args, agent("a"))).toMatchObject(refused("invalid_args"));
    }
    expect(call("raise", { kind: "plan", body: null }, host)).toMatchObject(refused("forbidden"));
    expect(call("raise", { kind: "plan", body: {} }, agent("missing"))).toMatchObject(refused("not_member"));
    expect(ok("decisions.list", {})).toEqual([]);
    expect(takeEffects()).toEqual([]);
  });

  it("escalates an open decision once across participants and refuses escalation after a ruling", () => {
    add("a");
    add("b");
    const id = raise("goal", { text: "Revise the target" }, agent("a"));
    takeEffects();
    expect(call("escalate", { id }, host)).toMatchObject(refused("forbidden"));
    const escalated = ok("escalate", { id }, agent("b"));
    expect(escalated).toMatchObject({ state: "open", escalated: true });
    for (const actor of [agent("a"), user, agent("b")]) expect(ok("escalate", { id }, actor)).toEqual(escalated);
    expect(takeEffects()).toMatchObject([{ kind: "approval.requested", payload: { decisionId: id, escalated: true } }]);
    ok("decisions.rule", { id, approve: false });
    expect(call("escalate", { id }, agent("b"))).toMatchObject(refused("decision_closed"));
  });

  it("lets one agent raise and escalate successive decisions at the same instant", () => {
    add("a");
    for (let i = 0; i < 12; i++) {
      const id = raise("goal", { text: `Target ${i}` }, agent("a"));
      expect(ok("escalate", { id }, agent("a"))).toMatchObject({ id, escalated: true });
    }
    expect(ok("decisions.list", {})).toHaveLength(12);
  });
});

describe("unanimous plan votes", () => {
  it("freezes the electorate at opening and binds ballots to the actor", () => {
    add("removed");
    add("a");
    add("b", "Supervisor");
    ok("participants.remove", { id: "removed" });
    const id = planVote(agent("a"));
    add("later");
    const args = { decision: id, answer: "yes", agent: "a" };
    for (const actor of [user, host]) expect(call("vote", args, actor)).toMatchObject(refused("forbidden"));
    expect(call("vote", args, agent("later"))).toMatchObject(refused("not_eligible"));
    expect(call("vote", args, agent("removed"))).toMatchObject(refused("not_member"));
    expect(ok("vote", args, agent("b"))).toMatchObject({ agent: "b" });
    expect(ok("decisions.get", { id })).toMatchObject({
      vote: { state: "open", electorate: ["a", "b"], answers: [{ agent: "b", answer: "yes" }] },
    });
  });

  it.each([
    ["yes", "yes", "passed"], ["abstain", "yes", "passed"], ["yes", "no", "failed"], ["abstain", "abstain", "failed"],
  ])("counts %s with %s as %s", (first, second, outcome) => {
    add("a");
    add("b");
    const id = planVote();
    takeEffects();
    vote(id, "a", first);
    expect(ok("decisions.get", { id })).toMatchObject({ vote: { state: "open" } });
    vote(id, "b", second);
    expect(ok("decisions.get", { id })).toMatchObject({
      state: outcome === "passed" ? "open" : "rejected", decidedBy: null, vote: { state: outcome },
    });
    const effects = takeEffects().map(e => e.kind);
    expect(effects).toEqual([outcome === "passed" ? "approval.requested" : "decision.closed"]);
    ok("host.advance", { ms: deadlineMs }, host);
    expect(takeEffects()).toMatchObject(["a", "b"].map(agent => ({ kind: "deliver", payload: { agent, mode: "wake" } })));
  });

  it("lets voters change an answer and reason until close and replays identical ballots without a second notice", () => {
    add("a");
    add("b");
    const id = planVote();
    vote(id, "a", "no", "Unverified");
    const changed = vote(id, "a", "yes", "Verified");
    takeEffects();
    expect(vote(id, "a", "yes", "Verified")).toEqual(changed);
    expect(takeEffects()).toEqual([]);
    const last = vote(id, "b", "abstain");
    expect(ok("decisions.get", { id })).toMatchObject({
      vote: { state: "passed", answers: [{ agent: "a", answer: "yes", reason: "Verified" }, { agent: "b", answer: "abstain" }] },
    });
    takeEffects();
    expect(vote(id, "b", "abstain")).toEqual(last);
    expect(call("vote", { decision: id, answer: "no" }, agent("a"))).toMatchObject(refused("vote_closed"));
    expect(takeEffects()).toEqual([]);
  });

  it("closes immediately when only offline voters remain, preserving explicit ballots", () => {
    add("a");
    add("b");
    add("c");
    ok("host.setPresence", { agent: "c", state: "offline" }, host);
    const id = planVote();
    vote(id, "a", "yes");
    for (const state of ["idle", "working", "blocked", "held", "error"]) {
      ok("host.setPresence", { agent: "b", state }, host);
      expect(ok("decisions.get", { id })).toMatchObject({ vote: { state: "open" } });
    }
    const offline = { agent: "b", state: "offline" };
    for (const actor of [agent("b"), user]) expect(call("host.setPresence", offline, actor)).toMatchObject(refused("forbidden"));
    expect(call("host.setPresence", { ...offline, state: "away" }, host)).toMatchObject(refused("invalid_args"));
    expect(call("host.setPresence", { ...offline, agent: "missing" }, host)).toMatchObject(refused("not_found"));
    takeEffects();
    ok("host.setPresence", offline, host);
    expect(ok("decisions.get", { id })).toMatchObject({
      vote: { state: "passed", electorate: ["a", "b", "c"], answers: [{ agent: "a" }], tally: { yes: 1, no: 0, abstain: 2 } },
    });
    expect(takeEffects().map(e => e.kind)).toEqual(["approval.requested"]);
  });

  it("fails immediately when the electorate is empty or already offline", () => {
    for (const electorate of [[], ["a"]]) {
      for (const id of electorate) {
        add(id);
        ok("host.setPresence", { agent: id, state: "offline" }, host);
      }
      const id = planVote();
      expect(ok("decisions.get", { id })).toMatchObject({ state: "rejected", vote: { state: "failed", electorate, answers: [] } });
      expect(takeEffects().map(e => e.kind)).toEqual(["decision.closed"]);
    }
  });

  it("stales a removed raiser's decisions and counts a removed elector as offline", () => {
    add("a");
    add("b");
    add("c");
    const old = raise("plan", { tasks: [{ title: "Review", acceptanceCriteria: ["Checked"] }] }, agent("c"));
    ok("participants.remove", { id: "c" });
    expect(ok("decisions.get", { id: old })).toMatchObject({ state: "stale", decidedBy: null });
    const id = planVote(agent("a"));
    vote(id, "a", "yes");
    ok("participants.remove", { id: "b" });
    expect(ok("decisions.get", { id })).toMatchObject({ state: "open", vote: { state: "passed", electorate: ["a", "b"] } });
    ok("participants.remove", { id: "a" });
    expect(ok("decisions.get", { id })).toMatchObject({ state: "stale" });
    expect(call("decisions.rule", { id, approve: true })).toMatchObject(refused("decision_closed"));
  });


});
