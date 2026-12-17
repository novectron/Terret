import { testToolHost } from "./tool-host.ts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Actor } from "../src/index.ts";
import { mira, testTeam, theo, user } from "./attention-fixture.ts";

let team: ReturnType<typeof testTeam>;
const agent = (id: string) => ({ kind: "agent", id } as const);
const work = { title: "Parser", acceptanceCriteria: ["Parses"] };
const criterion = { criterion: "Parses", passed: false, evidence: "Empty input throws.", findings: ["Handle empty input"] };
const deadline = 30 * 60_000;
beforeEach(() => {
  team = testTeam();
  team.add("m", "Mira");
  team.add("t", "Theo", "Reviewer");
});
afterEach(() => team.kernel.close());

function findingWithHistory() {
  team.add("former", "Former implementor");
  const { tasks: [task] } = team.ok(user, "raise", { kind: "new_task", body: work }) as { tasks: [string] };
  const target = { kind: "task", id: task };
  team.ok(agent("former"), "claim", target);
  team.ok(agent("former"), "release", target);
  team.ok(mira, "claim", target);
  team.ok(mira, "submit", { ...target, text: "Implemented" });
  const review = team.ok(theo, "claim", { kind: "review", id: task }) as { id: string };
  team.ok(theo, "submit", { kind: "review", id: review.id, criteria: [criterion] });
  const { findings: [finding] } = team.ok(user, "tasks.get", { id: task }) as { findings: [{ id: string; child: string }] };
  return { task, finding: finding.id, child: finding.child };
}
function open(finding: string, actor: Actor = mira) {
  return team.ok(actor, "raise", { kind: "dispute", body: { finding } }) as { id: string; thread: string };
}
function get(id: string) { return team.ok(user, "decisions.get", { id }); }
function claim(id: string, arb: string) { return team.informedCall(agent(arb), "claim", { kind: "dispute", id }); }
function vote(id: string, arb: string, answer: string) { return team.informedCall(agent(arb), "vote", { decision: id, answer, reason: "Evidence reviewed." }); }
function requests(id: string) {
  return team.kernel.drainOutbox().filter(e => e.kind === "approval.requested" && "decisionId" in e.payload && e.payload.decisionId === id);
}
function pending(arb: string) {
  return (team.ok(agent(arb), "my_status", {}, "status") as { decisions: { id: string }[] }).decisions.map(d => d.id);
}

describe("independent dispute arbitration", () => {
  it.each(["yes", "no"])("invites only independent agents, gives each side one post, and applies the first claimant's %s", answer => {
    const { task, finding, child } = findingWithHistory();
    team.add("raiser", "Raiser");
    team.add("only-implement", "Implementor", "Implementor");
    team.add("review", "Reviewer", "Reviewer");
    team.add("lead", "Supervisor", "Supervisor");
    team.tick();
    team.deliveries();
    const { id, thread } = open(finding, agent("raiser"));
    expect(get(id)).toMatchObject({ canDecide: ["review", "lead"], arbitrator: null, decidedBy: null, thread });
    expect(requests(id)).toEqual([]);
    expect(team.ok(user, "threads.list")).toContainEqual(expect.objectContaining({ name: thread, source: "decision", members: ["raiser", "m", "t"] }));
    team.tick();
    const invitations = team.deliveries().filter(d => d.items.some(i => i.text.includes(`Claim dispute ${id}`)));
    expect(invitations.map(d => d.agent).sort()).toEqual(["lead", "review"]);
    for (const outsider of ["raiser", "m", "t", "former", "only-implement"]) {
      expect(claim(id, outsider)).toMatchObject({ error: { code: "not_eligible" } });
      expect(pending(outsider)).toEqual([]);
    }
    expect(pending("review")).toEqual([id]);
    expect(pending("lead")).toEqual([id]);
    expect(vote(id, "lead", answer)).toMatchObject({ error: { code: "claim_required" } });
    const host = testToolHost(team.kernel);
    const target = { kind: "dispute", id };
    expect(host.callTool("lead", "claim", target)).toMatchObject({ isError: true, content: expect.stringContaining("unread_items") });
    const claimed = host.callTool("lead", "claim", target);
    expect(claimed.isError).toBe(false);
    expect(host.callTool("lead", "claim", target)).toEqual(claimed);
    expect(claim(id, "review")).toMatchObject({ error: { code: "occupied" } });
    expect(vote(id, "review", answer)).toMatchObject({ error: { code: "not_eligible" } });
    expect(pending("review")).toEqual([]);
    expect(pending("lead")).toEqual([id]);
    expect(get(id)).toMatchObject({ canDecide: ["lead"], arbitrator: "lead" });

    const statement = { thread, text: "The failing input is outside the criterion." };
    expect(team.informedCall(mira, "messages.send", { ...statement, refs: ["#99"] })).toMatchObject({ error: { code: "unknown_ref" } });
    const first = team.ok(mira, "messages.send", statement, "statement");
    expect(team.ok(mira, "messages.send", statement, "statement")).toEqual(first);
    for (const actor of [mira, agent("raiser")]) {
      expect(team.informedCall(actor, "messages.send", statement)).toMatchObject({ error: { code: "side_already_posted",
        message: expect.stringContaining("Wait for the ruling") } });
    }
    team.post(theo, "The empty input is in the fixture.", thread);
    expect(get(id)).toMatchObject({ statements: { challenge: 1, finding: 2 } });
    expect(team.informedCall(theo, "messages.send", statement)).toMatchObject({ error: { code: "side_already_posted" } });
    expect(team.ok(agent("lead"), "messages.read", { thread })).toHaveLength(2);
    expect(vote(id, "lead", answer)).toMatchObject({ ok: true });
    expect(vote(id, "lead", answer)).toMatchObject({ ok: true });
    expect(get(id)).toMatchObject({ state: answer === "yes" ? "approved" : "rejected", decidedBy: agent("lead"), canDecide: [], arbitrator: "lead" });
    expect(team.ok(user, "decisions.list")).toContainEqual(expect.objectContaining({ id, decidedBy: agent("lead"), arbitrator: "lead" }));
    expect(pending("lead")).toEqual([]);
    expect(team.ok(user, "tasks.get", { id: task })).toMatchObject({ state: answer === "yes" ? "in_review" : "complete",
      findings: [{ id: finding, state: answer === "yes" ? "open" : "dismissed" }] });
    expect(team.ok(user, "tasks.get", { id: child })).toMatchObject({ state: answer === "yes" ? "in_progress" : "dismissed" });
    expect(team.ok(user, "threads.list")).toContainEqual(expect.objectContaining({ name: thread, closed: true }));
    expect(team.informedCall(mira, "messages.send", statement)).toMatchObject({ error: { code: "thread_closed" } });
  });

  it("sends an unarbitrable finding to the user and lets the user rule directly even with a claimant", () => {
    const { finding } = findingWithHistory();
    const first = open(finding);
    expect(first).toMatchObject({ canDecide: ["user"], arbitrator: null });
    expect(requests(first.id)).toHaveLength(1);
    team.ok(user, "decisions.rule", { id: first.id, approve: true });
    team.add("lead", "Lead", "Supervisor");
    const second = open(finding);
    expect(claim(second.id, "lead").ok).toBe(true);
    expect(team.ok(user, "decisions.rule", { id: second.id, approve: false })).toMatchObject({ decidedBy: "user", canDecide: [], arbitrator: "lead" });
    expect(vote(second.id, "lead", "yes")).toMatchObject({ error: { code: "decision_closed" } });
  });

  it("gives co-raisers one hearing and one challenge statement, and retires it if corrective work resolves the finding", () => {
    const { finding, child } = findingWithHistory();
    team.add("second", "Second raiser");
    team.add("arb", "Arb", "Supervisor");
    const { id, thread } = open(finding);
    team.post(mira, "Here is our evidence.", thread);
    expect(open(finding, agent("second"))).toMatchObject({ id, thread, canDecide: ["arb"] });
    expect(claim(id, "second")).toMatchObject({ error: { code: "not_eligible" } });
    expect(team.informedCall(agent("second"), "messages.send", { thread, text: "Another round" }))
      .toMatchObject({ error: { code: "side_already_posted" } });
    expect(team.ok(agent("second"), "messages.read", { thread })).toHaveLength(1);
    expect(claim(id, "arb").ok).toBe(true);
    team.ok(mira, "submit", { kind: "task", id: child, text: "Now parses empty input." });
    const review = team.ok(theo, "claim", { kind: "review", id: child }) as { id: string };
    team.ok(theo, "submit", { kind: "review", id: review.id, criteria: [{ criterion: "Parses", passed: true, evidence: "Fixture passes." }] });
    expect(get(id)).toMatchObject({ state: "stale", canDecide: [], decidedBy: null });
    expect(vote(id, "arb", "no")).toMatchObject({ error: { code: "decision_closed" } });
    expect(requests(id)).toHaveLength(0);
  });

  it.each([true, false])("gives offline arbitrators the active-time deadline before asking the user (claimed %s)", claimed => {
    const { finding } = findingWithHistory();
    team.add("arb", "Arb", "Reviewer");
    team.add("other", "Other", "Reviewer");
    const { id } = open(finding);
    if (claimed) expect(claim(id, "arb").ok).toBe(true);
    else team.presence("offline", "other");
    team.presence("offline", "arb");
    team.tick(deadline - 1);
    expect(requests(id)).toEqual([]);
    team.tick(1);
    expect(requests(id)).toHaveLength(1);
    expect(get(id)).toMatchObject({ canDecide: ["user"], arbitrator: claimed ? "arb" : null });
    team.presence("idle", "arb");
    expect(claim(id, "arb")).toMatchObject({ error: { code: "not_eligible" } });
    expect(vote(id, "arb", "yes")).toMatchObject({ error: { code: "not_eligible" } });
    expect(team.deliveries().flatMap(d => d.items).some(i => i.text.includes(`Claim dispute ${id}`))).toBe(false);
    expect(team.ok(user, "decisions.rule", { id, approve: true })).toMatchObject({ decidedBy: "user" });
  });

  it("withdraws authority when the claimed arbitrator becomes involved or an agent escalates", () => {
    const { task, finding } = findingWithHistory();
    team.add("arb", "Arb");
    team.add("other", "Other", "Supervisor");
    const first = open(finding);
    expect(claim(first.id, "arb").ok).toBe(true);
    team.ok(user, "raise", { kind: "assign", body: { kind: "task", id: task, expectedOwner: "m", agent: "arb" } });
    expect(get(first.id)).toMatchObject({ canDecide: ["user"] });
    expect(requests(first.id)).toHaveLength(1);
    expect(vote(first.id, "arb", "no")).toMatchObject({ error: { code: "not_eligible" } });
    team.ok(user, "decisions.rule", { id: first.id, approve: true });
    const second = open(finding);
    expect(second).toMatchObject({ canDecide: ["other"] });
    team.ok(theo, "escalate", { id: second.id });
    expect(claim(second.id, "other")).toMatchObject({ error: { code: "not_eligible" } });
    expect(get(second.id)).toMatchObject({ canDecide: ["user"], escalated: true });
    expect(requests(second.id)).toHaveLength(1);
  });
});
