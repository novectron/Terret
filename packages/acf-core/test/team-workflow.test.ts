import { testToolHost } from "./tool-host.ts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Actor } from "../src/index.ts";
import { host, mira, testTeam, theo, user } from "./attention-fixture.ts";

const taskBody = { title: "Research options", acceptanceCriteria: ["Compare options"] };
const newTask = { kind: "new_task", body: taskBody };
let team: ReturnType<typeof testTeam>;
const workCards = () => (team.ok(user, "work.approvals") as { work: unknown }[]).map(row => row.work);

beforeEach(() => {
  team = testTeam();
  team.add("m", "Mira");
});
afterEach(() => team.kernel.close());

function task(id: string) {
  return team.ok(user, "tasks.get", { id });
}

function finish() {
  return team.ok(mira, "raise", { kind: "finish", body: { answer: "Option A fits." } }) as { id: string; deliverTaskId: string };
}

function review(id: string, actor: Actor = theo, pass = true) {
  const claim = team.ok(actor, "claim", { kind: "review", id }) as { id: string; acceptanceCriteria: string[] };
  team.ok(actor, "submit", { kind: "review", id: claim.id, criteria: claim.acceptanceCriteria.map(criterion => ({
    criterion, passed: pass, evidence: "I checked the result.", ...(pass ? {} : { findings: ["Compare costs too"] }),
  })) });
}

describe("read before write", () => {
  it("shows concurrent work in full, and accepts an adapted retry with the same replay key", () => {
    team.add("t", "Theo");
    const one = team.ok(mira, "raise", newTask) as { id: string; tasks: string[] };
    expect(team.call(theo, "raise", newTask, "same-turn")).toMatchObject({
      ok: false, error: { code: "unread_items" },
      items: expect.arrayContaining([
        { kind: "task", item: expect.objectContaining({ id: one.tasks[0], ...taskBody }) },
        { kind: "decision", item: expect.objectContaining({ id: one.id, body: taskBody, state: "approved" }) },
      ]),
    });
    expect(team.ok(user, "tasks.list")).toHaveLength(1);
    const adapted = { kind: "new_task", body: { ...taskBody, title: "Summarize findings" } };
    const retry = team.call(theo, "raise", adapted, "same-turn");
    expect(retry).toMatchObject({ ok: true, value: { state: "approved" } });
    expect(team.call(theo, "raise", adapted, "same-turn")).toEqual(retry);
    expect(team.ok(user, "tasks.list")).toHaveLength(2);
  });

  it("never refuses twice in a row for messages alone, and exempts the user's writes", () => {
    team.add("t", "Theo");
    team.post(mira, "Investigate costs.");
    const reply = { thread: "general", text: "I'll take costs." };
    expect(team.call(theo, "messages.send", reply)).toMatchObject({ error: { code: "unread_items" },
      items: [{ kind: "message", item: { text: "Investigate costs." } }] });
    expect(team.call(user, "messages.send", { thread: "general", text: "Use the December figures." })).toMatchObject({ ok: true });
    expect(team.call(theo, "messages.send", reply)).toMatchObject({ ok: true });
    expect(team.call(user, "raise", newTask)).toMatchObject({ ok: true });
    expect(team.call(theo, "raise", newTask)).toMatchObject({ error: { code: "unread_items" } });
    team.ok(user, "raise", { ...newTask, body: { ...taskBody, title: "Find estimates" } });
    expect(team.call(theo, "raise", newTask)).toMatchObject({ error: { code: "unread_items" },
      items: expect.arrayContaining([{ kind: "task", item: expect.objectContaining({ title: "Find estimates" }) }]) });
  });

  it("keeps a subagent's refusal separate from unread attention and delivery", () => {
    team.add("t", "Theo");
    team.post(theo, "@Mira here's a split");
    const transport = testToolHost(team.kernel);
    expect(transport.callTool("m", "read", { kind: "thread", thread: "general" }).isError).toBe(false);
    const result = transport.callTool("m", "send_message", { thread: "general", text: "I have a proposal." });
    expect(result).toMatchObject({ isError: true, content: expect.stringMatching(/unread_items:.+They are now marked read, so retry the call[\s\S]+here's a split/) });
    expect(team.status()).toMatchObject({ unread: ["#general 1"], unreadCount: 1 });
    team.tick();
    expect(team.deliveries("m")).toMatchObject([{ items: [{ number: 1, needsReply: true }] }]);
    expect(team.status().unreadCount).toBe(0);
  });

  it("checks a claim or submission only against its own task, and a new task against the whole board", () => {
    team.add("t", "Theo");
    const { tasks: [mine] } = team.ok(user, "raise", newTask) as { tasks: [string] };
    const { tasks: [other] } = team.ok(user, "raise", { ...newTask, body: { ...taskBody, title: "Find estimates" } }) as { tasks: [string] };
    team.deliveries();
    team.ok(user, "raise", { kind: "change_task", body: { task: other, title: "Find cost estimates" } });
    team.post(mira, "Unrelated note");
    expect(team.call(theo, "claim", { kind: "task", id: mine })).toMatchObject({ ok: true });
    expect(team.call(theo, "submit", { kind: "task", id: mine, text: "Compared options" })).toMatchObject({ ok: true });
    expect(team.call(theo, "raise", { ...newTask, body: { ...taskBody, title: "Estimate costs" } })).toMatchObject({
      error: { code: "unread_items" }, items: expect.arrayContaining([{ kind: "task", item: expect.objectContaining({ title: "Find cost estimates" }) }]) });
    team.ok(mira, "claim", { kind: "task", id: other });
    team.ok(user, "raise", { kind: "change_task", body: { task: other, acceptanceCriteria: ["List three estimates"] } });
    expect(team.call(mira, "submit", { kind: "task", id: other, text: "Found estimates" })).toMatchObject({
      error: { code: "unread_items" }, items: [{ kind: "task", item: expect.objectContaining({ acceptanceCriteria: ["List three estimates"] }) }] });
  });

  it("requires only the target decision when voting", () => {
    team.add("t", "Theo");
    const { id } = team.ok(mira, "raise", { kind: "plan", body: { tasks: [taskBody], vote: true } }) as { id: string };
    team.post(mira, "For General only");
    team.ok(user, "raise", newTask);
    const ballot = { decision: id, answer: "yes" };
    expect(team.call(theo, "vote", ballot)).toMatchObject({ error: { code: "unread_items" },
      items: [{ kind: "decision", item: { id } }] });
    expect(team.call(theo, "vote", ballot)).toMatchObject({ ok: true });
  });

  it("waits for the delivery to start before a queued post counts as read", () => {
    team.start("private", null, "private");
    team.post(user, "@Mira this is for the team");
    const [queued] = team.deliveries("m");
    expect(queued?.mode).toBe("queue");
    expect(team.call(mira, "messages.send", { thread: "general", text: "Reply" })).toMatchObject({
      error: { code: "unread_items" }, items: [{ kind: "message", item: { text: "@Mira this is for the team" } }],
    });
    team.end("private", [], "completed", "private");
    team.start("delivery", queued!);
    expect(team.call(mira, "messages.send", { thread: "general", text: "Reply" })).toMatchObject({ ok: true });
  });
});

describe("dismiss task", () => {
  it("lets the unclaimed creator or a supervisor dismiss immediately, and restricts another raiser to a current implementor", () => {
    team.add("t", "Theo");
    team.add("s", "Sam", "Supervisor");
    const { tasks: [unused] } = team.ok(mira, "raise", newTask) as { tasks: [string] };
    const dismiss = (id: string) => ({ kind: "dismiss_task", body: { task: id, reason: "Already covered." } });
    expect(team.ok(mira, "raise", dismiss(unused))).toMatchObject({ state: "approved", decidedBy: mira });
    team.ok(user, "tasks.reopen", { id: unused });
    team.ok(theo, "claim", { kind: "task", id: unused });
    const { id, thread } = team.ok(mira, "raise", dismiss(unused)) as { id: string; thread: string };
    expect(team.ok(user, "decisions.get", { id })).toMatchObject({ state: "open", canDecide: ["t"] });
    expect(team.ok(user, "messages.read", { thread })).toMatchObject([{ text: "Already covered." }]);
    expect(team.ok(theo, "vote", { decision: id, answer: "yes" })).toMatchObject({ answer: "yes" });
    expect(task(unused)).toMatchObject({ state: "dismissed", implementors: [] });
    team.ok(user, "tasks.reopen", { id: unused });
    expect(team.ok({ kind: "agent", id: "s" }, "raise", dismiss(unused))).toMatchObject({ state: "approved" });
  });

  it("dismisses the work family, releases claims, withdraws offers, and flags dependents", () => {
    team.add("t", "Theo");
    team.add("third", "Third");
    const { tasks: [root] } = team.ok(user, "raise", newTask) as { tasks: [string] };
    const { tasks: [dependent] } = team.ok(user, "raise", { ...newTask, body: { ...taskBody, dependencies: [root] } }) as { tasks: [string] };
    team.ok(mira, "claim", { kind: "task", id: root });
    const { chunks: [chunk] } = team.ok(mira, "raise", { kind: "chunks", body: { task: root, chunks: [{ title: "Collect sources" }] } }) as { chunks: [string] };
    team.ok(mira, "claim", { kind: "chunk", id: chunk });
    team.ok(mira, "submit", { kind: "chunk", id: chunk, text: "Sources" });
    team.ok(mira, "submit", { kind: "task", id: root, text: "Comparison" });
    review(root, theo, false);
    const { findings: [{ child }] } = task(root) as { findings: [{ child: string }] };
    team.ok(mira, "submit", { kind: "task", id: child, text: "Added prices" });
    team.ok(theo, "claim", { kind: "review", id: child });
    expect(team.ok(user, "raise", { kind: "dismiss_task", body: { task: root, reason: "No longer needed." } })).toMatchObject({ state: "approved" });
    expect(task(root)).toMatchObject({ state: "dismissed", implementors: [], chunks: [{ dismissed: true, owner: null }] });
    expect(task(child)).toMatchObject({ state: "dismissed", implementors: [], reviews: [{ state: "released" }] });
    expect(task(dependent)).toMatchObject({ flaggedDependencies: [root] });
    expect(team.informedCall(theo, "raise", { kind: "change_task", body: { task: root, title: "New title" } })).toMatchObject({ error: { code: "task_closed" } });
    team.tick();
    expect(team.deliveries().flatMap(d => d.items).map(i => i.text)).not.toContainEqual(expect.stringContaining("[Team notice: Review "));
    expect(team.ok(user, "tasks.reopen", { id: root })).toMatchObject({ state: "open", chunks: [{ dismissed: false, submissionId: null }] });
  });
});

describe("deliver task", () => {
  it("goes straight to the user in a solo team and reopens with their reason on decline", () => {
    team.ok(user, "raise", { kind: "goal", body: { text: "Recommend an option" } });
    const { id, deliverTaskId } = finish();
    expect(task(deliverTaskId)).toMatchObject({ state: "complete", deliver: true, requiredReviews: 0, implementedBy: ["m"] });
    expect(team.ok(user, "decisions.get", { id })).toMatchObject({ readyForApproval: true, body: { answer: "Option A fits." } });
    expect(team.kernel.drainOutbox().map(e => e.kind)).not.toContain("vote.opened");
    team.ok(user, "decisions.rule", { id, approve: false, reason: "Explain cost." });
    expect(task(deliverTaskId)).toMatchObject({ state: "in_progress", implementors: ["m"] });
    expect(team.ok(user, "messages.read", { thread: "general" })).toMatchObject([{ sender: { kind: "user" }, text: "Explain cost." }]);
    team.ok(mira, "submit", { kind: "task", id: deliverTaskId, text: "Option A saves $20." });
    expect(team.ok(user, "decisions.get", { id })).toMatchObject({ readyForApproval: true, body: { answer: "Option A saves $20." } });
    team.ok(user, "decisions.rule", { id, approve: true });
    expect(team.ok(user, "team.status")).toMatchObject({ goal: { state: "done" } });
    team.ok(user, "tasks.reopen", { id: deliverTaskId });
    expect(team.ok(user, "decisions.get", { id })).toMatchObject({ state: "approved", body: { answer: "Option A saves $20." } });
    expect(team.ok(user, "decisions.list")).toContainEqual(expect.objectContaining({ id, body: { answer: "Option A saves $20." } }));
  });

  it("derives required reviewers after a member leaves and a different member joins", () => {
    team.add("t", "Theo");
    team.add("old", "Old");
    const { id, deliverTaskId } = finish();
    expect(task(deliverTaskId)).toMatchObject({ requiredReviews: 2, requiredReviewers: ["t", "old"], state: "in_review" });
    expect(team.call(user, "raise", { kind: "change_task", body: { task: deliverTaskId, requiredReviews: 1 } })).toMatchObject({ error: { code: "invalid_args" } });
    review(deliverTaskId);
    team.ok(host, "participants.remove", { id: "old" });
    expect(task(deliverTaskId)).toMatchObject({ requiredReviews: 1, requiredReviewers: ["t"], state: "complete" });
    expect(team.ok(user, "decisions.get", { id })).toMatchObject({ readyForApproval: true });
    team.add("new", "New");
    expect(task(deliverTaskId)).toMatchObject({ requiredReviews: 2, requiredReviewers: ["t", "new"], state: "in_review" });
    expect(team.ok(user, "decisions.get", { id })).toMatchObject({ readyForApproval: false });
    review(deliverTaskId, { kind: "agent", id: "new" });
    expect(team.ok(user, "decisions.get", { id })).toMatchObject({ readyForApproval: true });
  });

  it("waits for other work without canceling the deliver task", () => {
    team.add("t", "Theo");
    const { id, deliverTaskId } = finish();
    const { tasks: [extra] } = team.ok(user, "raise", newTask) as { tasks: [string] };
    review(deliverTaskId);
    expect(task(deliverTaskId)).toMatchObject({ state: "complete" });
    expect(team.call(user, "decisions.rule", { id, approve: true })).toMatchObject({ error: { code: "open_work" } });
    team.ok(user, "raise", { kind: "dismiss_task", body: { task: extra, reason: "Covered by the answer." } });
    expect(team.ok(user, "decisions.get", { id })).toMatchObject({ state: "open", readyForApproval: true });
  });

  it("requires a fresh review when the declined answer changes", () => {
    team.add("t", "Theo");
    const { id, deliverTaskId } = finish();
    review(deliverTaskId);
    team.ok(user, "decisions.rule", { id, approve: false, reason: "Add costs." });
    team.ok(mira, "submit", { kind: "task", id: deliverTaskId, text: "Option A costs $20." });
    expect(task(deliverTaskId)).toMatchObject({ state: "in_review", reviews: [{ stale: true }] });
    review(deliverTaskId);
    expect(team.ok(user, "decisions.get", { id })).toMatchObject({ readyForApproval: true });
  });

  it("lets the user cover unavailable peers while still requiring available peers' reviews", () => {
    team.add("t", "Theo");
    team.add("away", "Away");
    team.add("held", "Held");
    team.presence("offline", "away");
    team.presence("held", "held");
    const { id, deliverTaskId } = finish();
    expect(workCards()).toContainEqual(expect.objectContaining({ kind: "review_needed", missing: 2 }));
    review(deliverTaskId, user);
    expect(team.ok(user, "decisions.get", { id })).toMatchObject({ readyForApproval: false });
    review(deliverTaskId);
    expect(team.ok(user, "decisions.get", { id })).toMatchObject({ readyForApproval: true });
  });
});

describe("idle team", () => {
  function completeWake(turn: string) {
    const [wake] = team.deliveries("m");
    team.start(turn, wake!);
    team.end(turn, wake!.items.map(i => i.id));
  }

  it("re-offers the oldest open task after five idle minutes and posts one card after five more", () => {
    team.ok(user, "raise", { kind: "goal", body: { text: "Recommend an option" } });
    team.tick();
    completeWake("kickoff");
    const { tasks: [id] } = team.ok(user, "raise", newTask) as { tasks: [string] };
    team.tick();
    completeWake("offer");
    team.presence("held");
    team.tick(900_000);
    expect(team.deliveries()).toEqual([]);
    team.presence("idle");
    team.tick(299_999);
    expect(team.deliveries()).toEqual([]);
    team.tick(1);
    team.tick();
    const [reminder] = team.deliveries("m");
    expect(reminder?.items).toMatchObject([{ text: expect.stringMatching(/still open: Task offer/) }]);
    team.start("reminder", reminder!);
    team.tick(900_000);
    expect(workCards()).not.toContainEqual(expect.objectContaining({ kind: "idle_team" }));
    team.end("reminder", reminder!.items.map(i => i.id));
    team.tick(298_000);
    team.tick(900_000);
    expect(workCards()).toContainEqual({ kind: "idle_team", waitingOn: "someone to claim “Research options”" });
    expect(team.kernel.drainOutbox().filter(e => e.kind === "approval.requested" && "kind" in e.payload && e.payload.kind === "idle_team")).toHaveLength(1);
    team.ok(mira, "claim", { kind: "task", id });
    expect(workCards()).not.toContainEqual(expect.objectContaining({ kind: "idle_team" }));
  });

  it("waits while a member's subagents still run after its turn", () => {
    team.ok(user, "raise", { kind: "goal", body: { text: "Recommend an option" } });
    team.tick();
    completeWake("kickoff");
    team.ok(user, "raise", newTask);
    team.tick();
    completeWake("offer");
    team.presence("idle", "m", true);
    team.tick(900_000);
    team.tick();
    expect(team.deliveries()).toEqual([]);
    team.presence("idle", "m", false);
    team.tick(300_000);
    team.tick();
    expect(team.deliveries("m")[0]?.items).toMatchObject([{ text: expect.stringMatching(/still open: Task offer/) }]);
  });

  it("tells the implementor its task completed, then states where the Goal stands", () => {
    team.ok(user, "raise", { kind: "goal", body: { text: "Recommend an option" } });
    team.tick();
    completeWake("kickoff");
    const { tasks: [id] } = team.ok(user, "raise", newTask) as { tasks: [string] };
    team.tick();
    completeWake("offer");
    team.ok(mira, "claim", { kind: "task", id });
    team.ok(mira, "submit", { kind: "task", id, text: "Comparison" });
    review(id, user);
    team.tick();
    const [done] = team.deliveries("m");
    // The notice also carries the task's latest record, as other task notices do.
    const notice = done?.items.map(i => i.text).find(text => text.startsWith(`[Team notice: Task ${id} (“Research options”) is complete.]\n> `));
    expect(notice).toContain('"state":"complete"');
    team.start("done", done!);
    team.end("done", done!.items.map(i => i.id));
    team.tick(300_000);
    team.tick();
    const [check] = team.deliveries("m");
    expect(check?.items.map(i => i.text)).toEqual(["[Team notice: The Goal is still open. 1 of 1 task is complete. No decision is open.]\n\n"]);
  });
});
