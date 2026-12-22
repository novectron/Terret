import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { host, mira, testTeam, theo, user } from "./attention-fixture.ts";

const sam = { kind: "agent", id: "s" } as const;
const threadMode = (on: boolean, thread = "work") => ({ kind: "switch_mode", body: { scope: "thread", thread, on } });
const teamMode = (on: boolean) => ({ kind: "switch_mode", body: { scope: "team", on } });

describe("Planning", () => {
  let team: ReturnType<typeof testTeam>;
  beforeEach(() => {
    team = testTeam();
    team.add("m", "Mira");
    team.add("t", "Theo");
    team.add("s", "Sam", "Supervisor");
    team.ok(user, "threads.create", { name: "work", members: ["m", "t"] });
  });
  afterEach(() => team.kernel.close());

  it("applies member switches immediately and posts an attributed notice for each change", () => {
    const enabled = team.ok(mira, "raise", threadMode(true), "enable");
    expect(enabled).toMatchObject({ state: "approved", raiser: mira, decidedBy: mira });
    expect(team.ok(mira, "raise", threadMode(true), "enable")).toEqual(enabled);
    expect(team.status(theo)).toMatchObject({ teamMode: "normal", planningThreads: ["work"] });
    expect(team.status(sam)).toMatchObject({ teamMode: "normal", planningThreads: [] });
    expect(team.ok(theo, "raise", threadMode(false))).toMatchObject({ state: "approved", decidedBy: theo });
    team.ok(user, "raise", threadMode(false));
    expect(team.status()).toMatchObject({ planningThreads: [] });
    expect(team.ok(user, "messages.read", { thread: "work" })).toMatchObject([
      { kind: "notice", number: 1, sender: mira, text: "Mira turned Planning on in #work.", needsReply: false },
      { kind: "notice", number: 2, sender: theo, text: "Theo turned Planning off in #work.", needsReply: false },
    ]);
    expect(team.kernel.drainOutbox().map(effect => effect.kind)).not.toContain("approval.requested");
    expect(team.kernel.drainOutbox().map(effect => effect.kind)).not.toContain("team.modeChanged");
    team.tick();
    const notices = team.deliveries().flatMap(delivery => delivery.items.filter(item => item.thread === "work"));
    expect(notices).toHaveLength(2);
    expect(notices).toContainEqual(expect.objectContaining({ kind: "notice", number: 1, text: "[Team notice: Mira turned Planning on in #work.]\n\n" }));
    expect(notices).toContainEqual(expect.objectContaining({ kind: "notice", number: 2, text: "[Team notice: Theo turned Planning off in #work.]\n\n" }));
  });

  it("refuses invalid requests and non-members before opening a decision, including a supervisor observing a DM", () => {
    team.post(mira, "Private", "dm-theo");
    const pair = "dm-mira--theo";
    team.deliveries();
    expect(team.informedCall(host, "raise", threadMode(true))).toMatchObject({ error: { code: "forbidden" } });
    expect(team.informedCall(sam, "raise", threadMode(true))).toMatchObject({ error: { code: "not_found" } });
    expect(team.ok(sam, "messages.read", { thread: pair })).toHaveLength(1);
    expect(team.informedCall(sam, "raise", threadMode(true, pair))).toMatchObject({ error: { code: "forbidden" } });
    for (const body of [null, [], {}, { scope: "team", on: 1 }, { scope: "thread", on: true },
      { scope: "team", thread: "work", on: true }, { scope: "global", on: false }]) {
      expect(team.informedCall(mira, "raise", { kind: "switch_mode", body })).toMatchObject({ error: { code: "invalid_args" } });
    }
    expect(team.ok(user, "decisions.list")).toEqual([]);
    expect(team.kernel.drainOutbox()).toEqual([]);
    expect(team.ok(user, "raise", threadMode(true, pair))).toMatchObject({ state: "approved", decidedBy: "user" });
    expect(team.status()).toMatchObject({ planningThreads: [pair] });
    expect(team.status(sam)).toMatchObject({ planningThreads: [] });
    expect(team.ok(mira, "messages.read", { thread: "dm-theo", after: 1 })).toMatchObject([
      { kind: "notice", sender: user, text: "User (the user) turned Planning on in #dm-mira--theo." },
    ]);
    team.ok(user, "participants.remove", { id: "t" });
    expect(team.status()).toMatchObject({ planningThreads: [] });
  });

  it("ends thread Planning on close and keeps its history", () => {
    team.ok(theo, "raise", threadMode(true));
    expect(team.ok(user, "threads.close", { thread: "work" })).toMatchObject({ closed: true, planning: false });
    expect(team.status()).toMatchObject({ planningThreads: [] });
    expect(team.informedCall(user, "raise", threadMode(true))).toMatchObject({ error: { code: "thread_closed" } });
    expect(team.ok(mira, "messages.read", { thread: "work" })).toMatchObject([{ kind: "notice" }]);
  });

  it("requires a user ruling on team proposals and overrides wait for both working and idle recipients", () => {
    const propose = (on: boolean) => {
      const decision = team.ok(sam, "raise", teamMode(on)) as { id: string };
      expect(decision).toMatchObject({ state: "open", decidedBy: null });
      expect(team.kernel.drainOutbox()).toContainEqual(expect.objectContaining({ kind: "approval.requested", payload: { decisionId: decision.id } }));
      return decision.id;
    };
    for (const actor of [mira, theo]) team.ok(actor, "set_attention", { thread: "work", preference: "wait" });
    const first = propose(true);
    for (const actor of [sam, host]) {
      expect(team.informedCall(actor, "decisions.rule", { id: first, approve: true })).toMatchObject({ error: { code: "forbidden" } });
    }
    team.ok(user, "decisions.rule", { id: first, approve: false });
    expect(team.status()).toMatchObject({ teamMode: "normal", planningThreads: [] });
    const id = propose(true);
    team.presence("working");
    team.post(user, "Waiting for approval", "work");
    expect(team.deliveries("m")).toEqual([]);
    team.ok(user, "decisions.rule", { id, approve: true });
    expect(team.kernel.drainOutbox()).toContainEqual(expect.objectContaining({ kind: "team.modeChanged", payload: { decisionId: id, mode: "planning" } }));
    expect(team.deliveries("m")).toMatchObject([{ mode: "steer", items: [{ thread: "work", number: 1 }] }]);
    expect(team.status(sam)).toMatchObject({ teamMode: "planning", planningThreads: [] });
    team.post(user, "Planning continues", "work");
    expect(team.deliveries()).toMatchObject([{ agent: "m", mode: "steer", items: [{ number: 2 }] }]);
    team.tick();
    const wakes = team.deliveries();
    expect(wakes.find(wake => wake.agent === "t")).toMatchObject({ mode: "wake", items: [{ number: 1 }, { number: 2 }] });
    expect(wakes.flatMap(wake => wake.agent === "s" ? wake.items : []).some(item => item.thread === "work")).toBe(false);
    team.post(theo, "General is in scope too");
    expect(team.deliveries("m")).toMatchObject([{ mode: "steer", items: [{ thread: "general" }] }]);
    const off = propose(false);
    expect(team.status()).toMatchObject({ teamMode: "planning" });
    team.ok(user, "decisions.rule", { id: off, approve: true });
    team.post(theo, "Back to waiting", "work");
    expect(team.deliveries("m")).toEqual([]);
    expect(team.status()).toMatchObject({ teamMode: "normal", attention: [{ preference: "wait" }] });
  });

  it("keeps the two scopes independent when the user switches the team directly", () => {
    team.ok(user, "raise", threadMode(true));
    expect(team.ok(user, "raise", teamMode(true))).toMatchObject({ state: "approved", decidedBy: "user" });
    team.ok(mira, "raise", threadMode(false));
    expect(team.status()).toMatchObject({ teamMode: "planning", planningThreads: [] });
    team.ok(theo, "raise", threadMode(true));
    team.ok(user, "raise", teamMode(false));
    expect(team.status()).toMatchObject({ teamMode: "normal", planningThreads: ["work"] });
    expect(team.kernel.drainOutbox().map(effect => effect.kind)).not.toContain("approval.requested");
  });

  it("ends team Planning when the plan is approved and lets members start the work", () => {
    team.ok(user, "raise", teamMode(true));
    const plan = { kind: "plan", body: { tasks: [{ title: "Build", acceptanceCriteria: ["Tests pass"] }] } };
    expect(team.informedCall(mira, "raise", { kind: "finish", body: { answer: "Done" } })).toMatchObject({ error: { code: "plan_required" } });
    const rejected = team.ok(mira, "raise", plan) as { id: string };
    team.ok(user, "decisions.rule", { id: rejected.id, approve: false });
    expect(team.status()).toMatchObject({ teamMode: "planning" });
    const { id } = team.ok(mira, "raise", plan) as { id: string };
    team.kernel.drainOutbox();
    team.ok(user, "decisions.rule", { id, approve: true });
    expect(team.kernel.drainOutbox()).toContainEqual(expect.objectContaining({ kind: "team.modeChanged", payload: { decisionId: id, mode: "normal" } }));
    expect(team.status()).toMatchObject({ teamMode: "normal", planningThreads: [] });
    expect(team.ok(user, "team.planStatus", {})).toEqual({ planStatus: "missing" });
    expect(team.informedCall(mira, "raise", { kind: "new_task", body: { title: "Extra", acceptanceCriteria: ["Checked"] } })).not.toHaveProperty("error");
  });

  it("leaves the team's plan vote open when a thread switches locally", () => {
    const { id } = team.ok(user, "raise", { kind: "plan", body: { tasks: [{ title: "Review", acceptanceCriteria: ["Checked"] }], vote: true } }) as { id: string };
    team.ok(theo, "raise", threadMode(true));
    team.ok(mira, "raise", threadMode(false));
    expect(team.ok(user, "decisions.get", { id })).toMatchObject({ state: "open", vote: { state: "open" } });
  });

  it("keeps a mode notice from answering a delivered question, including after a rewind", () => {
    team.post(user, "@Mira ready?", "work");
    team.tick();
    const [wake] = team.deliveries("m");
    team.start("question", wake!);
    team.ok(mira, "raise", threadMode(true));
    expect(team.status().obligations).toEqual([{ ref: "#work 1", state: "open" }]);
    team.end("question", wake!.items.map(item => item.id));
    expect(team.status().obligations).toEqual([{ ref: "#work 1", state: "no_reply" }]);
    team.ok(host, "host.turnDiscarded", { agent: "m", turnIds: ["question"] });
    expect(team.status().obligations).toEqual([{ ref: "#work 1", state: "open" }]);
  });
});
