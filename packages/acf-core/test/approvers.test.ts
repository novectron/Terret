import { testToolHost } from "./tool-host.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Actor } from "../src/index.ts";
import { host, mira, testTeam, theo, user } from "./attention-fixture.ts";

const lead = { kind: "agent", id: "lead" } as const;
const admin = { kind: "agent", id: "admin" } as const;
const task = { title: "Parser", acceptanceCriteria: ["Parses"], expectedPaths: ["parser.ts"] };
const deadline = 30 * 60_000;
let team: ReturnType<typeof testTeam>;
beforeEach(() => {
  team = testTeam();
  team.add("m", "Mira");
  team.add("t", "Theo");
});
afterEach(() => team.kernel.close());

function raise(actor: Actor, kind: string, body: object) {
  return team.ok(actor, "raise", { kind, body }) as { id: string; tasks: string[] };
}
function get(id: string) { return team.ok(user, "decisions.get", { id }); }
function vote(actor: Actor, decision: string, answer: string, reason?: string) {
  return team.informedCall(actor, "vote", { decision, answer, reason });
}
function waiting(actor: Actor) {
  return (team.ok(actor, "my_status", {}, "status") as { decisions: { id: string }[] }).decisions.map(d => d.id);
}
function requests(id: string) {
  return team.kernel.drainOutbox().filter(e => e.kind === "approval.requested" && "decisionId" in e.payload && e.payload.decisionId === id);
}

it("cancels an in-flight join vote on takeover while keeping the ballots already cast", () => {
  team.add("requester", "Requester");
  const taskId = raise(user, "new_task", task).tasks[0]!;
  team.ok(mira, "claim", { kind: "task", id: taskId });
  const { id: first } = team.ok(theo, "claim", { kind: "task", id: taskId }) as { id: string };
  vote(mira, first, "yes");
  const { id } = team.ok({ kind: "agent", id: "requester" }, "claim", { kind: "task", id: taskId }) as { id: string };
  expect(vote(mira, id, "yes")).toMatchObject({ ok: true });
  expect(team.ok(user, "escalate", { id })).toMatchObject({ state: "open", canDecide: ["user"],
    vote: { state: "canceled", answers: [{ agent: "m", answer: "yes" }] } });
  expect(vote(theo, id, "yes")).toMatchObject({ error: { code: "vote_closed" } });
  team.tick(deadline);
  expect(get(id)).toMatchObject({ state: "open" });
  expect(team.ok(user, "tasks.get", { id: taskId })).toMatchObject({ implementors: ["m", "t"] });
  expect(team.ok(user, "decisions.rule", { id, approve: false })).toMatchObject({ state: "rejected" });
});

describe("a single uninvolved approver", () => {
  it.each(["yes", "no"])("settles a task change on the first eligible %s and reports the ruling across reads", answer => {
    team.add("lead", "Lead", "Supervisor");
    team.add("admin", "Admin", "Administrator");
    team.add("subject", "Subject", "Supervisor");
    const target = raise(user, "new_task", task).tasks[0]!;
    const { id } = raise(mira, "change_task", { task: target, acceptanceCriteria: ["Handles empty input"], subjects: ["subject"] });
    const status = { id, state: "open", canDecide: ["lead", "admin"], decidedBy: null };
    const list = () => team.ok(user, "decisions.list", {}, "list");
    const read = () => JSON.parse(testToolHost(team.kernel).callTool("t", "read", { kind: "decision", id }, { key: "read" }).content.split("\n")[0]!);
    expect(list()).toContainEqual(expect.objectContaining(status));
    expect(read()).toMatchObject(status);
    expect(requests(id)).toEqual([]);
    expect(waiting(lead)).toEqual([id]);
    expect(waiting(admin)).toEqual([id]);
    for (const actor of [mira, theo, { kind: "agent", id: "subject" } as const]) {
      expect(waiting(actor)).toEqual([]);
      expect(vote(actor, id, answer)).toMatchObject({ error: { code: "not_eligible" } });
    }
    expect(vote(admin, id, "abstain")).toMatchObject({ error: { code: "invalid_args" } });
    const first = vote(lead, id, answer, "Reviewed.");
    expect(first).toMatchObject({ ok: true, value: { decision: id, agent: "lead", answer } });
    expect(vote(lead, id, answer, "Reviewed.")).toEqual(first);
    expect(vote(admin, id, answer)).toMatchObject({ error: { code: "decision_closed" } });
    const ruling = { id, state: answer === "yes" ? "approved" : "rejected", decidedBy: lead, canDecide: [], reason: "Reviewed." };
    expect(list()).toContainEqual(expect.objectContaining(ruling));
    expect(read()).toMatchObject(ruling);
    expect(get(id)).toMatchObject(ruling);
    expect(team.kernel.drainOutbox().filter(e => e.kind === "decision.closed" && e.payload.decisionId === id)).toMatchObject([{ payload: { decisionId: id, decidedBy: lead } }]);
    expect(waiting(admin)).toEqual([]);
    team.tick(deadline);
    expect(requests(id)).toEqual([]);
  });

  it("uses other current implementors and supervisors for a task change, excluding the raiser and named subjects", () => {
    team.add("lead", "Lead", "Supervisor");
    const id = raise(user, "new_task", task).tasks[0]!;
    const target = { kind: "task", id };
    team.ok(mira, "claim", target);
    const join = team.ok(theo, "claim", target) as { id: string };
    expect(get(join.id)).toMatchObject({ canDecide: ["m"], vote: { electorate: ["m"] } });
    expect(vote(mira, join.id, "yes").ok).toBe(true);
    expect(get(join.id)).toMatchObject({ canDecide: [], vote: { tally: { yes: 1, no: 0, abstain: 0 } } });
    expect(raise(mira, "change_task", { task: id, requiredReviews: 2 })).toMatchObject({ state: "approved", decidedBy: mira });
    const body = { task: id, acceptanceCriteria: ["Handles empty input"] };
    const first = raise(mira, "change_task", body);
    expect(first).toMatchObject({ canDecide: ["t", "lead"] });
    expect(vote(mira, first.id, "yes")).toMatchObject({ error: { code: "not_eligible" } });
    expect(vote(theo, first.id, "no")).toMatchObject({ ok: true });
    expect(team.ok(user, "tasks.get", { id })).toMatchObject({ acceptanceCriteria: task.acceptanceCriteria });
    const second = raise(mira, "change_task", { ...body, subjects: ["t"] });
    expect(second).toMatchObject({ canDecide: ["lead"] });
    expect(vote(theo, second.id, "yes")).toMatchObject({ error: { code: "not_eligible" } });
    expect(vote(lead, second.id, "yes").ok).toBe(true);
    expect(team.ok(user, "tasks.get", { id })).toMatchObject({ acceptanceCriteria: body.acceptanceCriteria });
    const outside = raise(lead, "change_task", { task: id, title: "New name" });
    expect(outside).toMatchObject({ canDecide: ["m", "t"] });
    team.ok(mira, "release", target);
    expect(vote(mira, outside.id, "yes")).toMatchObject({ error: { code: "not_eligible" } });
    team.ok(theo, "release", target);
    expect(get(outside.id)).toMatchObject({ canDecide: ["user"] });
    expect(requests(outside.id)).toHaveLength(1);
  });

  it("routes a task change to the user without authority or after its offline approver?s deadline", () => {
    const id = raise(user, "new_task", task).tasks[0]!;
    team.ok(mira, "claim", { kind: "task", id });
    const kind = "change_task";
    const body = { task: id, acceptanceCriteria: ["Empty input"] };
    const absent = raise(mira, kind, body);
    expect(absent).toMatchObject({ canDecide: ["user"] });
    expect(requests(absent.id)).toHaveLength(1);
    team.add("lead", "Lead", "Supervisor");
    expect(waiting(lead)).toEqual([]);
    team.presence("offline", "lead");
    const offline = raise(mira, kind, body);
    expect(offline).toMatchObject({ canDecide: ["lead"] });
    team.tick(deadline - 1);
    expect(requests(offline.id)).toEqual([]);
    team.tick(1);
    expect(requests(offline.id)).toHaveLength(1);
    expect(get(offline.id)).toMatchObject({ state: "open", canDecide: ["user"] });
    team.presence("idle", "lead");
    expect(waiting(lead)).toEqual([]);
    expect(vote(lead, offline.id, "no")).toMatchObject({ error: { code: "not_eligible" } });
    expect(team.ok(user, "decisions.rule", { id: offline.id, approve: true })).toMatchObject({ decidedBy: "user", canDecide: [] });
    team.tick(deadline);
    expect(requests(offline.id)).toHaveLength(1);
  });

  it("keeps an online approver at the deadline, rechecks authority, and sends an agent's escalation to the user", () => {
    team.add("lead", "Lead", "Supervisor");
    const target = raise(user, "new_task", task).tasks[0]!;
    const body = { task: target, acceptanceCriteria: ["Handles empty input"] };
    const first = raise(theo, "change_task", body);
    team.tick(deadline);
    expect(requests(first.id)).toEqual([]);
    expect(get(first.id)).toMatchObject({ canDecide: ["lead"] });
    team.ok(user, "raise", { kind: "role", body: { agent: "m", role: "Administrator" } });
    team.ok(user, "participants.remove", { id: "lead" });
    expect(get(first.id)).toMatchObject({ canDecide: ["m"] });
    const escalated = team.ok(theo, "escalate", { id: first.id });
    expect(escalated).toMatchObject({ canDecide: ["user"], escalated: true });
    expect(requests(first.id)).toMatchObject([{ payload: { escalated: true } }]);
    expect(vote(mira, first.id, "yes")).toMatchObject({ error: { code: "not_eligible" } });
    const second = raise(theo, "change_task", body);
    expect(team.ok(user, "decisions.rule", { id: second.id, approve: false })).toMatchObject({ state: "rejected", decidedBy: "user" });
    expect(waiting(mira)).toEqual([]);
  });

  it("persists the remaining approval deadline and recovers once after downtime", () => {
    const dir = mkdtempSync(join(tmpdir(), "acf-decider-"));
    let sequence = 0, now = 0;
    const options = { file: join(dir, "team.db"), ids: () => `p-${++sequence}`, clock: () => now };
    try {
      team.kernel.close();
      team = testTeam(options);
      team.add("m", "Mira");
      team.add("lead", "Lead", "Supervisor");
      const target = raise(user, "new_task", task).tasks[0]!;
      const { id } = raise(mira, "change_task", { task: target, title: "Parse dates" });
      team.tick(deadline - 1);
      team.presence("offline", "lead");
      team.kernel.close();
      now += 86_400_000;
      team = testTeam(options);
      team.tick(0);
      expect(get(id)).toMatchObject({ canDecide: ["lead"] });
      team.ok(host, "host.advance", { ms: 1 }, "last millisecond");
      team.ok(host, "host.advance", { ms: 1 }, "last millisecond");
      expect(requests(id)).toHaveLength(1);
      expect(get(id)).toMatchObject({ canDecide: ["user"] });
    } finally {
      team.kernel.close();
      team = testTeam();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("plan votes and role decisions", () => {
  const tasks = [{ ...task, title: "Use parser", dependencies: ["parser"] }, { ...task, key: "parser" }];
  it("freezes the requested plan electorate, then creates the tasks and their dependencies on user approval", () => {
    const { id } = raise(mira, "plan", { tasks, vote: true });
    team.add("late", "Late");
    expect(get(id)).toMatchObject({ state: "open", canDecide: ["m", "t"], tasks: [], vote: { electorate: ["m", "t"] } });
    expect(requests(id)).toEqual([]);
    expect(team.informedCall(user, "decisions.rule", { id, approve: true })).toMatchObject({ error: { code: "vote_pending" } });
    expect(vote({ kind: "agent", id: "late" }, id, "yes")).toMatchObject({ error: { code: "not_eligible" } });
    expect(waiting(mira)).toEqual([id]);
    expect(vote(mira, id, "yes").ok).toBe(true);
    expect(waiting(mira)).toEqual([]);
    expect(waiting(theo)).toEqual([id]);
    expect(vote(theo, id, "abstain").ok).toBe(true);
    expect(get(id)).toMatchObject({ canDecide: ["user"], tasks: [], vote: { state: "passed", tally: { yes: 1, no: 0, abstain: 1 } } });
    expect(requests(id)).toHaveLength(1);
    const approved = team.ok(user, "decisions.rule", { id, approve: true }) as { tasks: [string, string] };
    expect(approved).toMatchObject({ state: "approved", decidedBy: "user", canDecide: [] });
    const [dependent, parser] = approved.tasks;
    expect(team.ok(user, "tasks.get", { id: dependent })).toMatchObject({ dependencies: [parser], expectedPaths: task.expectedPaths });
    expect(team.ok(user, "tasks.get", { id: parser })).toMatchObject(task);
    expect(waiting(theo)).toEqual([]);
  });

  it("sends an unvoted plan directly to the user and records the result of a failed requested ballot", () => {
    const direct = raise(theo, "plan", { tasks });
    expect(direct).toMatchObject({ canDecide: ["user"], tasks: [] });
    expect(direct).not.toHaveProperty("vote");
    expect(requests(direct.id)).toHaveLength(1);
    const failed = raise(theo, "plan", { tasks, vote: true });
    expect(vote(mira, failed.id, "no").ok).toBe(true);
    team.tick(deadline);
    expect(get(failed.id)).toMatchObject({ state: "rejected", canDecide: [], tasks: [], vote: { state: "failed", tally: { yes: 0, no: 1, abstain: 1 } } });
    expect(requests(failed.id)).toEqual([]);
  });

  it.each(["Supervisor", "Administrator"])("lets a %s change lower roles and releases incompatible work in the same ruling", role => {
    team.add("lead", "Lead", role);
    const id = raise(user, "new_task", task).tasks[0]!;
    team.ok(mira, "claim", { kind: "task", id });
    const change = (actor: Actor, agent: string, role: string) => raise(actor, "role", { agent, role });
    expect(change(lead, "m", "Reviewer")).toMatchObject({ state: "approved", decidedBy: lead, canDecide: [] });
    expect(team.ok(user, "tasks.get", { id })).toMatchObject({ implementors: [] });
    expect(team.ok(mira, "my_status")).toMatchObject({ role: "Reviewer", assignments: [] });
    const peer = change(mira, "t", "Implementor");
    const appoint = change(lead, "t", "Supervisor");
    const remove = change(lead, "lead", "Contributor");
    for (const proposal of [peer, appoint, remove]) {
      expect(proposal).toMatchObject({ state: "open", canDecide: ["user"] });
      expect(vote(lead, proposal.id, "yes")).toMatchObject({ error: { code: "not_eligible" } });
      expect(requests(proposal.id)).toHaveLength(1);
    }
    team.ok(user, "decisions.rule", { id: appoint.id, approve: true });
    team.ok(user, "decisions.rule", { id: remove.id, approve: true });
    expect(team.ok(user, "participants.get", { id: "t" })).toMatchObject({ role: "Supervisor" });
    expect(team.ok(user, "participants.get", { id: "lead" })).toMatchObject({ role: "Contributor" });
  });

  it("keeps agent assignment requests, team mode and add-agent proposals with the user", () => {
    team.add("lead", "Lead", "Supervisor");
    const id = raise(user, "new_task", task).tasks[0]!;
    const assign = { kind: "task", id, expectedOwner: null, agent: "m" };
    for (const proposal of [raise(theo, "assign", assign), raise(lead, "switch_mode", { scope: "team", on: true }),
      raise(theo, "goal", { text: "A new goal" })]) {
      expect(proposal).toMatchObject({ canDecide: ["user"], decidedBy: null });
      expect(vote(lead, proposal.id, "yes")).toMatchObject({ error: { code: "not_eligible" } });
    }
    expect(raise(lead, "assign", assign)).toMatchObject({ canDecide: [], decidedBy: lead });
    expect(raise(user, "assign", { ...assign, expectedOwner: "m", agent: "t" })).toMatchObject({ canDecide: [], decidedBy: "user" });
    expect(raise(theo, "chunks", { task: id, chunks: [{ title: "Cases" }] })).toMatchObject({ canDecide: [], decidedBy: theo });
    expect(raise(theo, "switch_mode", { scope: "thread", thread: "general", on: true })).toMatchObject({ canDecide: [], decidedBy: theo });
  });
});
