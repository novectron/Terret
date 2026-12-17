import { testToolHost } from "./tool-host.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHost, type Actor, type Criterion, type WorkSnapshot } from "../src/index.ts";
import { host, mira, testTeam, theo, user } from "./attention-fixture.ts";

let team: ReturnType<typeof testTeam>;
const sam = { kind: "agent", id: "s" } as const;
const definition = { title: "Parser", acceptanceCriteria: ["Parses input"], expectedPaths: ["parser.ts"] };
const pass: Criterion[] = [{ criterion: "Parses input", passed: true, evidence: "The parser fixture passes." }];
const target = (kind: string, id: string) => ({ kind, id });
const refused = (code: string) => ({ ok: false, error: { code } });

beforeEach(() => {
  team = testTeam();
  team.add("m", "Mira");
  team.add("t", "Theo");
});
afterEach(() => team.kernel.close());

function raise(actor: Actor, kind: string, body: object) {
  return team.ok(actor, "raise", { kind, body }) as { id: string; state: string; tasks: string[]; chunks: string[] };
}
function task(extra = {}) { return raise(user, "new_task", { ...definition, ...extra }).tasks[0]!; }
function claim(actor: Actor, kind: string, id: string) { return team.ok(actor, "claim", target(kind, id)) as { kind: string; id: string }; }
function read(id: string) { return team.ok(user, "tasks.get", { id }) as {
  state: string; implementors: string[]; findings: { id: string; child: string; state: string; evidence: string }[];
  reviews: { id: string; stale: boolean }[];
}; }
function snap(revisionId: string, tree = revisionId, files = ["parser.ts"]): WorkSnapshot {
  return { revisionId, tree, files, undeclared: [], overlaps: [] };
}
function submitWork(id: string, snapshot?: WorkSnapshot, actor: Actor = mira, kind = "task") {
  return team.ok(actor, "submit", { kind, id, text: "Parser implemented.", files: snapshot?.files ?? [], snapshot }) as { id: string };
}
function review(actor: Actor, task: string, criteria = pass) {
  return team.ok(actor, "submit", { kind: "review", id: claim(actor, "review", task).id, criteria }) as { id: string };
}
function cards(teamInstance = team) {
  return (teamInstance.ok(user, "work.approvals") as { work: unknown }[]).map(row => row.work);
}
function approvals() { return team.kernel.drainOutbox().filter(e => e.kind === "approval.requested").map(e => e.payload); }
function finish() { return team.informedCall(user, "raise", { kind: "finish", body: { answer: "Ready" } }); }

describe("tasks, implementors and chunks", () => {
  it("applies an implementor?s or supervisor?s task and creates plan tasks atomically with forward dependencies", () => {
    team.add("s", "Sam", "Supervisor");
    const immediate = raise(sam, "new_task", definition);
    expect(immediate).toMatchObject({ state: "approved", decidedBy: sam });
    expect(read(immediate.tasks[0]!)).toMatchObject({ ...definition, state: "open", requiredReviews: 1 });
    const proposed = raise(mira, "new_task", definition);
    expect(proposed).toMatchObject({ state: "approved", tasks: [expect.any(String)], decidedBy: mira });
    const plan = (deps: string[]) => ({ tasks: [{ ...definition, title: "Use parser", key: "use", dependencies: ["parse"] },
      { ...definition, key: "parse", dependencies: deps }] });
    expect(team.informedCall(mira, "raise", { kind: "plan", body: plan(["use"]) })).toMatchObject(refused("invalid_args"));
    const draft = raise(mira, "plan", plan([]));
    expect(draft.tasks).toEqual([]);
    const { tasks: [use, parse] } = team.ok(user, "decisions.rule", { id: draft.id, approve: true }) as { tasks: [string, string] };
    expect(read(use)).toMatchObject({ dependencies: [parse] });
    expect(team.informedCall(mira, "claim", target("task", use))).toMatchObject(refused("dependencies_pending"));
    claim(mira, "task", parse);
    submitWork(parse);
    review(theo, parse);
    claim(mira, "task", use);
    team.ok(user, "tasks.reopen", { id: parse });
    expect(read(use)).toMatchObject({ flaggedDependencies: [parse] });
    expect(team.informedCall(mira, "submit", { kind: "task", id: use, text: "Already started" }).ok).toBe(true);
  });

  it("freezes a join electorate, sends a failed vote to the user, and creates one task thread for the implementors", () => {
    team.add("s", "Sam");
    const id = task(), other = task();
    const initial = claim(mira, "task", id);
    expect(claim(mira, "task", id)).toEqual(initial);
    expect(team.informedCall(mira, "claim", target("task", other))).toMatchObject(refused("task_limit"));
    const join = claim(theo, "task", id);
    expect(claim(theo, "task", id).id).toBe(join.id);
    expect(team.ok(user, "decisions.get", { id: join.id })).toMatchObject({ vote: { electorate: ["m"] } });
    expect(team.informedCall(theo, "vote", { decision: join.id, answer: "yes" })).toMatchObject(refused("not_eligible"));
    expect(team.informedCall(user, "decisions.rule", { id: join.id, approve: true })).toMatchObject(refused("vote_pending"));
    team.ok(mira, "vote", { decision: join.id, answer: "yes" });
    expect(read(id)).toMatchObject({ implementors: ["m", "t"], thread: "task-1" });
    const later = raise(sam, "join", { task: id });
    team.ok(mira, "vote", { decision: later.id, answer: "no" });
    team.ok(theo, "vote", { decision: later.id, answer: "yes" });
    expect(approvals()).toContainEqual({ decisionId: later.id });
    team.ok(user, "decisions.rule", { id: later.id, approve: true });
    expect(team.ok(user, "threads.list")).toContainEqual(expect.objectContaining({ name: "task-1", source: "task", members: ["m", "t", "s"] }));
    expect(read(id).implementors).toEqual(["m", "t", "s"]);
  });

  it("requires expected-owner assignments, rechecks a pending transfer, and releases claims on a role loss", () => {
    team.add("s", "Sam", "Supervisor");
    const id = task();
    const assign = (agent: string | null, expectedOwner: string | null) => ({ kind: "task", id, agent, expectedOwner });
    expect(raise(sam, "assign", assign("m", null))).toMatchObject({ state: "approved" });
    const pending = raise(theo, "assign", assign("t", "m"));
    expect(pending.state).toBe("open");
    expect(createHost(team.kernel).userAction({ type: "assign", kind: "task", id, agent: "t", expectedOwner: "m" }).ok).toBe(true);
    expect(team.informedCall(user, "decisions.rule", { id: pending.id, approve: true })).toMatchObject(refused("owner_changed"));
    expect(read(id).implementors).toEqual(["t"]);
    const chunk = raise(theo, "chunks", { task: id, chunks: [{ title: "Cases" }] }).chunks[0]!;
    claim(theo, "chunk", chunk);
    team.ok(user, "raise", { kind: "role", body: { agent: "t", role: "Reviewer" } });
    expect(read(id)).toMatchObject({ implementors: [], chunks: [{ owner: null }] });
    claim(mira, "task", id);
    expect(claim(mira, "chunk", chunk)).toMatchObject({ agent: "m" });
  });

  it("splits only for an implementor, claims and releases one chunk owner, and reviews a separate final union snapshot", () => {
    const id = task();
    claim(mira, "task", id);
    const split = { task: id, chunks: [{ title: "Code", expectedPaths: ["parser.ts"] }, { title: "Fixture" }] };
    expect(team.informedCall(theo, "raise", { kind: "chunks", body: split })).toMatchObject(refused("forbidden"));
    const chunks = raise(mira, "chunks", split).chunks;
    const [code, fixture] = chunks as [string, string];
    expect(finish()).toMatchObject({ error: { code: "open_work", message: expect.stringContaining(`chunk (${code})`) } });
    const join = claim(theo, "task", id);
    team.ok(mira, "vote", { decision: join.id, answer: "yes" });
    claim(mira, "chunk", code);
    expect(team.informedCall(theo, "claim", target("chunk", code))).toMatchObject(refused("occupied"));
    team.ok(mira, "release", target("chunk", code));
    team.ok(mira, "release", target("chunk", code));
    claim(theo, "chunk", code);
    submitWork(code, snap("code"), theo, "chunk");
    expect(team.informedCall(theo, "submit", { kind: "task", id, text: "Done" })).toMatchObject(refused("chunks_pending"));
    claim(mira, "chunk", fixture);
    submitWork(fixture, snap("test", "test-tree", ["test.ts"]), mira, "chunk");
    expect(team.informedCall(theo, "claim", target("review", id))).toMatchObject(refused("not_reviewable"));
    expect(team.informedCall(mira, "submit", { kind: "task", id, snapshot: snap("partial") })).toMatchObject(refused("incomplete_scope"));
    submitWork(id, snap("union", "whole", ["parser.ts", "test.ts"]));
    expect(read(id)).toMatchObject({ state: "in_review", submission: { revisionId: "union" } });
    expect(team.informedCall(theo, "claim", target("review", id))).toMatchObject(refused("not_independent"));
    expect(cards()).toContainEqual(expect.objectContaining({ kind: "review_needed", missing: 1 }));
  });

  it("applies implementor edits immediately and sends changed acceptance criteria to the user", () => {
    const id = task(); claim(mira, "task", id);
    expect(raise(mira, "change_task", { task: id, title: "New title" }).state).toBe("approved");
    const change = raise(mira, "change_task", { task: id, acceptanceCriteria: ["Rejects bad input"] });
    expect(read(id)).toMatchObject({ title: "New title", acceptanceCriteria: definition.acceptanceCriteria });
    team.ok(user, "decisions.rule", { id: change.id, approve: true });
    expect(read(id)).toMatchObject({ acceptanceCriteria: ["Rejects bad input"] });
  });
});

describe("offers, declines and stuck claims", () => {
  it("offers only to free implementors, waits for every attributable decline, and reopens the obligation on rewind", () => {
    team.add("s", "Sam", "Reviewer");
    const busy = task();
    claim(mira, "task", busy);
    const id = task(); team.tick();
    const wakes = team.deliveries();
    expect(wakes).toMatchObject([{ agent: "t", items: [{ kind: "notice", text: expect.stringContaining(id) }] }]);
    const wake = wakes[0]!;
    const facade = createHost(team.kernel);
    facade.turnStarted("t", "mixed", wake.dispatchId, "fabric");
    facade.turnEnded("t", "mixed", "completed", "mixed", [wake.items[0]!.id]);
    expect(cards()).toEqual([]);
    team.tick();
    const notice = team.deliveries("t")[0]!;
    expect(notice.items[0]!.text).toContain("still open");
    facade.turnStarted("t", "decline", notice.dispatchId, "fabric");
    facade.turnEnded("t", "decline", "completed", "fabric", [notice.items[0]!.id]);
    expect(cards()).toEqual([{ kind: "all_declined", taskId: id }]);
    team.tick(60_000);
    expect(approvals().filter(a => "kind" in a && a.kind === "all_declined")).toHaveLength(1);
    facade.turnDiscarded("t", ["decline"]);
    expect(cards()).toEqual([]);
    expect(team.status(theo).obligations).toContainEqual({ ref: `offer ${id}`, state: "open" });
  });

  it.each([["private", "completed"], ["other", "completed"], ["fabric", "interrupted"], ["fabric", "failed"]])(
    "infers no decline for %s/%s", (kind, outcome) => {
      const id = task(); team.tick();
      const wake = team.deliveries("m")[0]!;
      team.start("turn", wake);
      team.end("turn", wake.items.map(i => i.id), outcome, kind);
      expect(team.status().obligations).toContainEqual({ ref: `offer ${id}`, state: "open" });
      expect(cards()).toEqual([]);
    });

  it("ignores steers and omitted start receipts, then counts both agents' confirmed starts", () => {
    team.start("running", null);
    const id = task();
    const steer = team.deliveries("m")[0]!;
    expect(steer.mode).toBe("steer");
    team.ok(host, "host.deliverySteered", { agent: "m", turnId: "running", dispatchId: steer.dispatchId });
    team.end("running", steer.items.map(i => i.id));
    team.tick();
    const wakes = team.deliveries();
    const m = wakes.find(w => w.agent === "m")!, t = wakes.find(w => w.agent === "t")!;
    team.start("omitted", m); team.end("omitted", []);
    const facade = createHost(team.kernel);
    facade.turnStarted("t", "theo", t.dispatchId, "fabric");
    facade.turnEnded("t", "theo", "completed", "fabric", t.items.map(i => i.id));
    expect(cards()).toEqual([]);
    team.tick(); const retry = team.deliveries("m")[0]!;
    team.start("mira", retry); team.end("mira", retry.items.map(i => i.id));
    expect(cards()).toEqual([{ kind: "all_declined", taskId: id }]);
  });

  it("only counts active blocked/offline time and skips a held owner; a transfer invalidates the old card", () => {
    const id = task(); claim(mira, "task", id);
    const facade = createHost(team.kernel);
    facade.setPresence("m", "blocked"); team.tick(599_999);
    facade.setPresence("m", "offline"); expect(cards()).toEqual([]);
    team.tick(1);
    expect(cards()).toEqual([{ kind: "stuck_claim", target: "task", taskId: id, id, agent: "m", actions: ["release", "reassign"] }]);
    team.tick(600_000);
    expect(approvals().filter(a => "kind" in a && a.kind === "stuck_claim")).toHaveLength(1);
    facade.setPresence("m", "held"); team.tick(2_000_000);
    expect(cards()).toEqual([]);
    facade.setPresence("m", "idle"); facade.setPresence("m", "offline"); team.tick(600_000);
    facade.userAction({ type: "assign", kind: "task", id, expectedOwner: "m", agent: "t" });
    expect(cards()).toEqual([]);
    expect(read(id).implementors).toEqual(["t"]);
  });

  it("preserves the last millisecond of a claim's grace across downtime and its card across outbox acknowledgment", () => {
    const dir = mkdtempSync(join(tmpdir(), "acf-work-"));
    let sequence = 0, now = 1;
    const options = { file: join(dir, "team.db"), clock: () => now, ids: () => `persistent-${++sequence}` };
    let id: string;
    try {
      const original = testTeam(options);
      try {
        original.add("m", "Mira");
        const decision = original.ok(user, "raise", { kind: "new_task", body: definition }) as { tasks: [string] };
        id = decision.tasks[0];
        original.ok(mira, "claim", target("task", id));
        original.presence("offline"); original.tick(599_999);
      } finally { original.kernel.close(); }
      now += 86_400_000;
      const resumed = testTeam(options);
      try {
        resumed.tick(0);
        expect(resumed.ok(user, "work.approvals")).toEqual([]);
        resumed.tick(1);
        resumed.kernel.ackOutbox(resumed.kernel.drainOutbox().map(e => e.id));
      } finally { resumed.kernel.close(); }
      const restored = testTeam(options);
      try {
        expect(cards(restored)).toMatchObject([{ kind: "stuck_claim", taskId: id, agent: "m" }]);
        expect(restored.kernel.drainOutbox()).toEqual([]);
      } finally { restored.kernel.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("submissions, evidence and acceptance", () => {
  it("stores snapshots by submission id and shows certain and possible overlaps; tool arguments cannot forge host fields", () => {
    const facade = testToolHost(team.kernel);
    team.add("s", "Sam");
    const id = task();
    claim(mira, "task", id);
    const args = { kind: "task", id, text: "Ready", files: ["parser.ts"] };
    const snapshot: WorkSnapshot = { ...snap("commit", "tree", ["parser.ts", "fixture.ts"]), undeclared: ["fixture.ts"],
      overlaps: [{ agent: "t", path: "parser.ts", certainty: "certain" }, { agent: "s", path: "fixture.ts", certainty: "possible" }] };
    for (const forged of [{ snapshot }, { checksState: {} }, { revisionId: "fake" }, { overlaps: [] }]) {
      expect(facade.callTool("m", "submit", { ...args, ...forged }).isError).toBe(true);
    }
    const result = facade.callTool("m", "submit", args, { snapshot });
    expect(result.isError).toBe(false);
    const submission = JSON.parse(result.content);
    expect(submission).toMatchObject({ ...snapshot, declared: ["parser.ts"], author: "m" });
    expect(team.ok(user, "submissions.get", { id: submission.id })).toEqual(submission);
    expect(facade.callTool("m", "submit", args, { snapshot })).toEqual(result);
    team.ok(mira, "release", target("task", id));
    for (const actor of [mira, theo]) expect(team.informedCall(actor, "claim", target("review", id))).toMatchObject(refused("not_independent"));
    expect(team.informedCall(sam, "submit", { kind: "review", id, criteria: pass })).toMatchObject(refused("claim_required"));
    const current = claim(sam, "review", id);
    expect(current).toMatchObject({ submission });
    expect(finish()).toMatchObject({ error: { code: "open_work", message: expect.stringContaining(`review (${current.id})`) } });
    const checksState = { tree: "checks-tree", otherChangedFiles: ["other.ts"] };
    expect(facade.callTool("s", "submit", { kind: "review", id: current.id, criteria: pass }, { checksState }).isError).toBe(false);
    expect(read(id)).toMatchObject({ state: "complete", reviews: [{ checksState }] });
    expect(finish().ok).toBe(true);
    facade.userAction({ type: "reopen", id });
    expect(team.ok(user, "decisions.list")).toContainEqual(expect.objectContaining({ kind: "finish", state: "open", readyForApproval: false }));
  });

  it("keeps reviews and claims across a new revision id of the same tree and expires them on a different tree", () => {
    team.add("s", "Sam");
    const id = task({ requiredReviews: 2 });
    claim(mira, "task", id); submitWork(id, snap("c1", "A"));
    const a = review(theo, id);
    const b = claim(sam, "review", id);
    expect(team.informedCall(theo, "claim", target("review", id))).toMatchObject(refused("review_covered"));
    submitWork(id, snap("c2", "A"));
    expect(read(id)).toMatchObject({ state: "in_review", reviews: [{ id: a.id, stale: false }, { id: b.id, stale: false, state: "claimed" }] });
    submitWork(id, snap("c3", "B"));
    expect(read(id).reviews.map(r => r.stale)).toEqual([true, true]);
    expect(team.informedCall(sam, "submit", { kind: "review", id: b.id, criteria: pass })).toMatchObject(refused("claim_required"));
    review(theo, id);
    expect(read(id).state).toBe("in_review");
    review(sam, id);
    expect(read(id).state).toBe("complete");
  });

  it("sends a single reviewer shortage card and accepts a user's review of text-only work", () => {
    team.ok(user, "raise", { kind: "role", body: { agent: "t", role: "Reviewer" } });
    team.presence("offline", "t");
    const id = task(); claim(mira, "task", id);
    const s = submitWork(id);
    expect(team.ok(user, "submissions.get", { id: s.id })).toMatchObject({ text: "Parser implemented.", revisionId: null, tree: null });
    expect(cards()).toEqual([{ kind: "review_needed", taskId: id, missing: 1, submissionId: s.id, canWait: true }]);
    const facade = createHost(team.kernel);
    const userClaim = facade.userAction({ type: "claimReview", id });
    if (!userClaim.ok) throw new Error(userClaim.error.message);
    const reviewId = (userClaim.value as { id: string }).id;
    team.presence("idle", "t");
    team.tick();
    expect(team.deliveries("t").flatMap(d => d.items).some(i => i.text.includes("[Team notice: Review "))).toBe(false);
    expect(facade.userAction({ type: "submitReview", id: reviewId, criteria: pass }).ok).toBe(true);
    expect(cards()).toEqual([]);
    expect(read(id).state).toBe("complete");
    expect(team.kernel.drainOutbox().some(e => e.kind === "work.acceptanceRequested")).toBe(false);
  });

  it.each([false, true])("offers the pending review once when its independent reviewer returns (wait = %s)", wait => {
    team.presence("blocked", "t");
    const id = task(); claim(mira, "task", id);
    const s = submitWork(id);
    expect(cards()).toMatchObject([{ kind: "review_needed", submissionId: s.id, canWait: true }]);
    if (wait) {
      expect(createHost(team.kernel).userAction({ type: "waitForAgent", id, submissionId: s.id }).ok).toBe(true);
      team.presence("held", "t");
      expect(cards()).toEqual([]);
    }
    team.presence("idle", "t");
    expect(cards()).toEqual([]);
    team.tick();
    const offers = () => team.deliveries("t").flatMap(d => d.items).filter(i => i.text.includes("[Team notice: Review "));
    expect(offers()).toHaveLength(1);
    team.presence("working", "t");
    team.presence("idle", "t");
    team.tick();
    expect(offers()).toEqual([]);
    review(theo, id);
    expect(read(id).state).toBe("complete");
  });

  it.each(["remove", "lose permission"])("restores a deferred review when the only independent reviewer can no longer review (%s)", reason => {
    team.presence("blocked", "t");
    const id = task(); claim(mira, "task", id);
    const s = submitWork(id);
    team.ok(user, "work.waitForAgent", { id, submissionId: s.id });
    team.presence("offline", "t");
    expect(cards()).toEqual([]);
    if (reason === "remove") team.ok(host, "participants.remove", { id: "t" });
    else team.ok(user, "raise", { kind: "role", body: { agent: "t", role: "Implementor" } });
    expect(cards()).toMatchObject([{ kind: "review_needed", submissionId: s.id, canWait: false }]);
  });

  it("updates the same corrective child on re-review and applies the user's dispute ruling", () => {
    const id = task(), other = task();
    claim(mira, "task", id);
    const s = submitWork(id, snap("bad", "bad-tree"));
    const failure = [{ criterion: "Parses input", passed: false, evidence: "Input 0 throws.", findings: ["Zero throws"] }];
    review(theo, id, failure);
    const finding = read(id).findings[0]!;
    expect(read(finding.child)).toMatchObject({ parent: id, implementors: ["m"], baseline: "bad", baselineSubmission: s.id, defaultReviewer: "t" });
    expect(claim(mira, "task", finding.child)).toMatchObject({ id: finding.child });
    expect(team.informedCall(mira, "claim", target("task", other))).toMatchObject(refused("task_limit"));
    const incoming = [{ ...failure[0]!, evidence: "Zero still throws (rerun)." }];
    review(theo, id, incoming);
    expect(read(id).findings).toMatchObject([{ id: finding.id, child: finding.child, evidence: incoming[0]!.evidence }]);
    submitWork(finding.child, snap("attempt"));
    review(theo, finding.child, incoming);
    expect(read(finding.child).findings).toEqual([]);
    expect(read(id).state).toBe("in_review");
    const uphold = raise(mira, "dispute", { finding: finding.id });
    team.ok(user, "decisions.rule", { id: uphold.id, approve: true });
    expect(read(id).findings[0]!.state).toBe("open");
    const dismiss = raise(mira, "dispute", { finding: finding.id });
    expect(team.informedCall(theo, "decisions.rule", { id: dismiss.id, approve: false })).toMatchObject(refused("forbidden"));
    team.ok(user, "decisions.rule", { id: dismiss.id, approve: false });
    expect(read(finding.child).state).toBe("dismissed");
    expect(read(id)).toMatchObject({ state: "complete", findings: [{ id: finding.id, state: "dismissed" }] });
  });

  it("routes a user's finding back to the user and requires a fresh child snapshot when its parent baseline changes", () => {
    const id = task(); claim(mira, "task", id); submitWork(id, snap("v1"));
    const failure = [{ criterion: "Parses input", passed: false, evidence: "Empty input throws", findings: ["Handle empty input"] }];
    review(user, id, failure);
    const finding = read(id).findings[0]!;
    submitWork(finding.child, snap("first-fix"));
    expect(cards()).toContainEqual(expect.objectContaining({ kind: "review_needed", taskId: finding.child }));
    const held = claim(user, "review", finding.child);
    submitWork(id, snap("v2"));
    review(theo, id, [{ ...failure[0]!, findings: [finding.id] }]);
    expect(read(finding.child)).toMatchObject({ baseline: "v2", submission: null });
    expect(team.informedCall(user, "submit", { kind: "review", id: held.id, criteria: pass })).toMatchObject(refused("not_reviewable"));
    submitWork(finding.child, snap("rebased-fix"));
    review(user, finding.child);
    expect(read(id).state).toBe("complete");
  });

  it("rejects malformed criteria atomically and keeps a failure without a finding open after another fix passes", () => {
    const id = task({ acceptanceCriteria: ["A", "B"] }); claim(mira, "task", id); submitWork(id);
    const reviewId = claim(theo, "review", id).id;
    const a = { criterion: "A", passed: false, evidence: "fails", findings: ["A issue"] };
    const refusals: [unknown[], string][] = [
      [[a], 'Submit one judgment for each of the 2 acceptance criteria. The criteria are: "A", "B".'],
      [[a, a], 'Criterion "A" is judged twice.'],
      [[a, { criterion: "B", passed: true, evidence: "" }], 'Give evidence for "B".'],
      [[a, { criterion: "b", passed: true, evidence: "ok" }], 'Unknown criterion "b". Copy each criterion exactly. The criteria are: "A", "B".'],
      [[a, { criterion: "B", passed: true, evidence: "ok", findings: ["x"] }], '"B" passed, so it can\'t have findings. Fail it, or drop the findings.'],
    ];
    for (const [criteria, message] of refusals) {
      expect(team.informedCall(theo, "submit", { kind: "review", id: reviewId, criteria })).toMatchObject({ ok: false, error: { code: "invalid_args", message } });
    }
    expect(read(id)).toMatchObject({ findings: [], reviews: [{ state: "claimed" }] });
    team.ok(theo, "submit", { kind: "review", id: reviewId, criteria: [a, { criterion: "B", passed: false, evidence: "No B." }] });
    const child = read(id).findings[0]!.child;
    submitWork(child); review(theo, child, [{ criterion: "A", passed: true, evidence: "fixed" }]);
    expect(read(id).state).toBe("in_review");
  });
});
