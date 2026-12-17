import type { TerretClient } from "@terret/client-sdk";
import { NeedsYouItem, TeamDecision, TeamDetail, TeamMessage, TeamTask } from "@terret/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { queuedRefresh } from "../src/renderer/state/queued-refresh.ts";
import { bindTeams, useTeams } from "../src/renderer/state/teams.ts";
import { useWorkspace } from "../src/renderer/state/workspace.ts";
import { insertMention, mentionChoices } from "../src/renderer/teams/mentions.ts";
import { ThreadPane } from "../src/renderer/teams/ThreadPane.tsx";
import { PostRefs } from "../src/renderer/teams/PostRefs.tsx";
import { ActionCenter } from "../src/renderer/teams/ActionCenter.tsx";
import { ThreadList } from "../src/renderer/teams/ThreadList.tsx";
import { refreshTurnPage } from "../src/renderer/teams/TurnActivity.tsx";
import { TeamComposer } from "../src/renderer/teams/TeamComposer.tsx";
import { awaitsRuling, reviewItems } from "../src/renderer/teams/review.ts";
import { arbitration, planReview, planningBanner, ruledBy, voteSummary, whoCanDecide } from "../src/renderer/teams/decision-view.ts";

const agents = ["Mira", "Mira Lee", "C++", "Éloïse"].map((displayName, i) => ({
  sessionId: "s" + i, harness: "claude", displayName, presence: "idle", held: false,
}));
const team = TeamDetail.parse({
  id: "team", projectId: "project", name: "Team", createdAt: 1, state: "active", goal: { text: "A goal", state: "active" },
  defaultWorkspace: "shared", teamMode: "normal", members: agents,
  threads: [{ name: "general", source: "user", creatorId: null, dm: false, closed: false, planning: false,
    members: ["s0", "s1", "s2", "s3"], unreadCount: 0 }],
});
const general = team.threads[0]!;
const names = team.members.map(m => m.displayName);

describe("team composer", () => {
  it("explains mentions without promising who will be notified", () => {
    const markup = renderToStaticMarkup(createElement(TeamComposer, { team, thread: general, draft: "An untagged post", replyRef: null,
      input: { current: null }, change() {}, reply() {},
    }));
    expect(markup).toContain("@mention an agent to ask for a reply.");
  });
  it("offers the roster at the caret and completes a name without losing trailing text", () => {
    expect(mentionChoices("Ask @mIr", 8, names)).toEqual({ start: 4, choices: ["Mira", "Mira Lee"] });
    expect(mentionChoices("@Mira L", 7, names)?.choices).toEqual(["Mira Lee"]);
    expect(mentionChoices("Hi @ / next", 4, names)?.choices).toEqual([...names, "everyone"]);
    expect(mentionChoices("a@m", 3, names)).toBeNull();
    expect(mentionChoices("@Mi now", 7, names)).toBeNull();
    expect(insertMention("Ask @Mira, please", 4, 7, "Mira")).toEqual({ text: "Ask @Mira, please", caret: 9 });
    expect(insertMention("@mi today", 0, 3, "Mira Lee")).toEqual({ text: "@Mira Lee today", caret: 10 });
  });
});

const decision = (id: string, state = "open") => TeamDecision.parse({
  id, kind: "goal", body: { text: id }, raiser: { kind: "user" }, state, decidedBy: null, reason: null, escalated: false, canDecide: ["user"],
});
const card = (id: string, createdAt: number, resolvedAt: number | null = null): NeedsYouItem => ({
  id, decisionId: id, teamId: team.id, sessionId: null, kind: "goal", summary: id, createdAt, resolvedAt,
});

describe("decision presentation", () => {
  const roster = { ...team, formerNames: { old: "Theo" } };
  const vote = { state: "open", electorate: ["s0", "old"], answers: [{ agent: "s0", answer: "yes", reason: null }],
    tally: { yes: 1, no: 0, abstain: 0 } } satisfies NonNullable<TeamDecision["vote"]>;

  it("uses the current approvers, the frozen vote, and the recorded ruler in their respective states", () => {
    const d = decision("d");
    expect(whoCanDecide(roster, d)).toBe("You");
    expect(whoCanDecide(roster, { ...d, canDecide: ["s0", "old"] })).toBe("Mira, Theo");
    expect(whoCanDecide(roster, { ...d, vote, canDecide: ["s0", "old"] })).toBe("Vote: Mira, Theo");
    expect(whoCanDecide(roster, { ...d, vote: { ...vote, state: "passed" }, canDecide: ["user"] })).toBe("You");
    expect(whoCanDecide(roster, { ...d, state: "approved" })).toBeNull();
    expect(ruledBy(roster, { ...d, state: "approved", decidedBy: { kind: "agent", id: "old" } })).toBe("Theo");
    expect(ruledBy(roster, { ...d, state: "approved", decidedBy: "user" })).toBe("You");
    expect(ruledBy(roster, { ...d, state: "stale" })).toBeNull();
  });

  it("uses the kernel tally and keeps a missing answer distinct from an explicit abstention", () => {
    expect(voteSummary(roster, vote)).toEqual({ tally: "1 yes · 0 no · 0 abstain", unanswered: ["Theo"] });
    expect(voteSummary(roster, { ...vote, state: "passed", tally: { yes: 1, no: 0, abstain: 1 } }))
      .toEqual({ tally: "1 yes · 0 no · 1 abstain", unanswered: ["Theo"] });
  });

  it("offers direct rulings on agent approvals and respects the kernel's vote gates", () => {
    const d = { ...decision("d"), canDecide: ["s0"] };
    expect(awaitsRuling(d)).toBe(true);
    for (const kind of ["plan", "join"]) {
      expect(awaitsRuling({ ...d, kind, vote })).toBe(false);
      expect(awaitsRuling({ ...d, kind, vote: { ...vote, state: "canceled" }, escalated: true })).toBe(true);
    }
    expect(awaitsRuling({ ...d, kind: "finish", readyForApproval: false, escalated: true })).toBe(false);
    expect(awaitsRuling({ ...d, kind: "plan", vote: { ...vote, state: "passed" } })).toBe(true);
  });

  it("reviews titles, criteria and forward or existing dependencies before tasks have ids", () => {
    const d = TeamDecision.parse({ ...decision("p"), kind: "plan", body: { text: "Proposed sequence", tasks: [
      { title: "Write draft", acceptanceCriteria: ["Checks pass"], dependencies: ["draft", "existing"] },
      { key: "draft", title: "Write draft", acceptanceCriteria: ["Include examples", "Cover edge cases"] },
    ] } });
    const existing = TeamTask.parse({ id: "existing", title: "Write draft", workspace: "shared", workspaceOverride: null, workspaceTaskId: "existing", workspaceLocked: false, acceptanceCriteria: [], expectedPaths: [],
      requiredReviews: 1, state: "open", parent: null, thread: null, implementors: [], implementedBy: [], dependencies: [], flaggedDependencies: [],
      baseline: null, baselineSubmission: null, defaultReviewer: null, submission: null, reviewCriteria: [], chunks: [], reviews: [], findings: [] });
    expect(planReview(d, [existing])).toEqual({ text: "Proposed sequence", tasks: [
      { title: "Write draft", criteria: ["Checks pass"], dependencies: [{ step: 2 }, { title: "Write draft" }] },
      { title: "Write draft", criteria: ["Include examples", "Cover edge cases"], dependencies: [] },
    ] });
    expect(planReview({ ...d, body: { text: "Earlier narrative plan" } }, [])).toBeNull();
  });

  it("uses the team Planning period for the banner, including its approved decision link", () => {
    expect(planningBanner({ ...team, planDecisionId: "old" })).toBeNull();
    const planning = { ...team, teamMode: "planning" as const };
    expect(planningBanner({ ...planning, planStatus: "missing" })).toEqual({ label: "No plan yet", decisionId: undefined });
    expect(planningBanner({ ...planning, planStatus: "open", planDecisionId: "p" })).toEqual({ label: "Plan proposed", decisionId: "p" });
    expect(planningBanner({ ...planning, planStatus: "approved", planDecisionId: "p" })).toEqual({ label: "Approved", decisionId: "p" });
  });

  it("distinguishes an invitation, fallback to the user and claimed arbitration", () => {
    const d = { ...decision("dispute"), arbitrator: null };
    expect(arbitration(roster, { ...d, canDecide: ["s0"] })).toBe("Waiting for an arbitrator");
    expect(arbitration(roster, { ...d, canDecide: ["user"] })).toBe("Comes to you");
    expect(arbitration(roster, { ...d, arbitrator: "old", canDecide: ["old"] })).toBe("Arbitrator: Theo");
  });
});

describe("thread references", () => {
  it("renders the local author's first line and gives each chip its own destination", () => {
    const original = TeamMessage.parse({ thread: "general", number: 42, sender: { kind: "agent", id: "s0" },
      text: "First line\r\nPrivate detail on the next line", needsReply: false, tagged: [], refs: [], createdAt: 1 });
    const post = { ...original, number: 43, refs: ["#42", "decision:7", "#design", "path:src/index.ts"] };
    const open = vi.fn();
    const props = { post, messages: new Map([[42, original]]), team, decisions: [decision("7", "approved")], open };
    const html = renderToStaticMarkup(createElement(PostRefs, props));
    expect(html).toContain('class="post-reply-header"');
    expect(html).toContain("Mira: </strong>First line");
    expect(html).not.toContain("Private detail");
    expect(html.match(/post-ref-chip/g)).toHaveLength(3);
    for (const label of ["approved", "design", "src/index.ts"]) expect(html).toContain(label);
    for (const button of PostRefs(props)) button?.props.onClick();
    expect(open.mock.calls.map(([ref]) => ref)).toEqual([
      { kind: "message", number: 42 }, { kind: "decision", id: "7" }, { kind: "thread", name: "design" }, { kind: "file", path: "src/index.ts" },
    ]);
  });
});

describe("Action center", () => {
  it("opens a linked join vote in Activity with the takeover control", () => {
    const join: TeamDecision = { ...decision("join"), kind: "join", canDecide: ["s0"], vote: {
      state: "open", electorate: ["s0"], answers: [], tally: { yes: 0, no: 0, abstain: 0 },
    } };
    const review = reviewItems(team, [], [join]);
    const rendered = renderToStaticMarkup(createElement(ActionCenter, { team, review, focus: join.id,
      openTask() {}, openDecision() {}, openThread() {}, openGeneral() {}, openTurn() {}, openSubmission() {}, openChanges() {}, openAgent() {},
    }));
    expect(rendered).toContain('aria-expanded="true"');
    expect(rendered).toContain("Take over decision");
    expect(rendered).toContain('role="status" aria-live="polite"');
  });
  it("counts each outstanding Planning flag even though it has no decision id", () => {
    const flag = NeedsYouItem.parse({ ...card("flag", 3), decisionId: null, kind: "planning_changes", sessionId: "s0",
      planning: { periodId: "p", concurrent: true, files: ["src/index.ts"], turns: [] } });
    expect(reviewItems(team, [flag, flag, { ...flag, id: "old", resolvedAt: 5 }], []))
      .toMatchObject({ needs: [{ kind: "planning", card: flag }], count: 1 });
  });
  it("shows the approved Final answer once in General and retires it when the Goal reopens", () => {
    const done = { ...team, goal: { ...team.goal, state: "done" as const } };
    const finish = { ...decision("final", "approved"), kind: "finish", body: { answer: "One agreed answer." } } as TeamDecision;
    const render = (detail: TeamDetail, decisions: TeamDecision[]) => renderToStaticMarkup(createElement(ThreadPane, {
      team: detail, thread: general, decisions, draft: "", change() {}, openThread() {}, openDecision() {}, openFile() {}, composerRef: { current: null },
    }));
    expect(render(done, [finish]).match(/One agreed answer\./g)).toHaveLength(1);
    expect(render(team, [finish])).not.toContain("One agreed answer.");
    expect(render(done, [{ ...finish, state: "rejected" }])).not.toContain("One agreed answer.");
  });

  it("keeps a Final answer in progress until the deliver task and other work close", () => {
    const finish = TeamDecision.parse({ ...decision("final"), kind: "finish", deliverTaskId: "deliver", readyForApproval: false });
    const waiting = [card("final", 1)];
    expect(reviewItems(team, waiting, [finish])).toMatchObject({ count: 0, open: [finish] });
    expect(reviewItems(team, waiting, [{ ...finish, readyForApproval: true }]).count).toBe(1);
  });

  it("orders outstanding decisions oldest first and counts every member request exactly once", () => {
    const cards = [card("second", 4), card("old", 1, 2), card("first", 3), card("second", 5),
      { ...card("elsewhere", 1), teamId: "other" }];
    const decisions = [decision("old", "approved"), decision("first"), decision("second"), decision("vote"), decision("last", "rejected")];
    const member = { ...team.members[1]!, requests: [{ id: "r1", title: "Read notes", kind: "summary" as const }, { id: "r2", title: "Save notes", kind: "summary" as const }] };
    const review = reviewItems({ ...team, members: [member] }, cards, decisions);
    expect(review.needs.map(n => n.kind === "request" ? n.request.id : n.card.id)).toEqual(["first", "second", "r1", "r2"]);
    expect(review.count).toBe(4);
    expect(review.open.map(d => d.id)).toEqual(["first", "second", "vote"]);
    expect(review.recent.map(d => d.id)).toEqual(["last", "old"]);
    expect(reviewItems(team, [], decisions).count).toBe(0);
  });
});

it("keeps New thread outside the navigation hidden on narrow layouts", () => {
  const markup = renderToStaticMarkup(createElement(ThreadList, { team, threads: team.threads, selected: "general", select() {}, clear() {} }));
  expect(markup.indexOf('aria-label="New thread"')).toBeLessThan(markup.indexOf('class="thread-links"'));
});

it("keeps a contiguous cursor when refreshed turn activity overlaps or replaces its previous page", () => {
  const page = (newest: number, oldest: number, nextBefore: number | null) => ({
    turns: Array.from({ length: newest - oldest + 1 }, (_, i) => ({ sessionId: "s", turnId: String(newest - i), cursor: newest - i, outcome: "completed" as const })),
    nextBefore,
  });
  const current = page(10, 6, 6);
  const overlap = refreshTurnPage(current, page(11, 7, 7));
  expect(overlap).toEqual(page(11, 6, 6));
  const gap = refreshTurnPage(overlap, page(19, 15, 15));
  expect(gap).toEqual(page(19, 15, 15));
});

describe("live team state", () => {
  it("coalesces concurrent changes and retries after a rejected read", async () => {
    let release!: () => void;
    const first = new Promise<void>(resolve => { release = resolve; });
    const read = vi.fn().mockReturnValueOnce(first).mockRejectedValueOnce(new Error("disconnected")).mockResolvedValue(undefined);
    const error = vi.fn();
    const queue = queuedRefresh(read, error);
    const pending = queue.refresh();
    await Promise.all([queue.refresh(), queue.refresh()]);
    release();
    await pending;
    expect(read).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledWith("disconnected");
    await queue.refresh();
    queue.dispose();
    await queue.refresh();
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("replaces team snapshots, removes a deleted project and clears its selection", async () => {
    let listed = [team], detail = team;
    const events = new Map<string, (p: unknown) => void>();
    const client = { state: "open", on: (name: string, cb: (p: unknown) => void) => {
      events.set(name, cb); return () => events.delete(name);
    }, request: vi.fn(async (method: string) => method === "team.list" ? listed : method === "team.get" ? detail : []) };
    const unbind = bindTeams(client as unknown as TerretClient);
    try {
      await vi.waitFor(() => expect(useTeams.getState().teams.team?.detail.name).toBe("Team"));
      const sessionId = team.members[0]!.sessionId;
      client.request.mockClear();
      const activity = (activity: string | null) => events.get("team.memberActivity")!({ teamId: team.id, sessionId, activity });
      activity("Reading");
      await vi.waitFor(() => expect(useTeams.getState().teams.team?.detail.members[0]?.activity).toBe("Reading"));
      activity(null);
      await vi.waitFor(() => expect(useTeams.getState().teams.team?.detail.members[0]?.activity).toBeUndefined());
      expect(client.request).not.toHaveBeenCalled();
      useWorkspace.getState().selectTeam(team.id);
      detail = { ...team, teamMode: "planning" };
      events.get("team.updated")!({ teamId: team.id });
      await vi.waitFor(() => expect(useTeams.getState().teams.team?.detail.teamMode).toBe("planning"));
      listed = [];
      events.get("project.updated")!({});
      await vi.waitFor(() => expect(useWorkspace.getState().selectedTeamId).toBeNull());
      expect(useTeams.getState().teams).toEqual({});
    } finally { unbind(); }
  });
});
