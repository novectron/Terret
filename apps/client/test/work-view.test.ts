import { TeamDecision, TeamDetail, TeamTask, type NeedsYouItem } from "@terret/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { reviewItems } from "../src/renderer/teams/review.ts";
import { SwarmView } from "../src/renderer/teams/SwarmView.tsx";
import { TasksView } from "../src/renderer/teams/TaskBoard.tsx";
import { editJudgment, linkedTask, reviewCriteria } from "../src/renderer/teams/work-view.ts";

const task = (id: string, parent: string | null = null) => TeamTask.parse({ id, title: id, parent, state: "open", workspace: "shared", workspaceOverride: null, workspaceTaskId: parent ?? id, workspaceLocked: false,
  acceptanceCriteria: ["A"], expectedPaths: [], requiredReviews: 1, implementors: [], implementedBy: [], dependencies: [],
  flaggedDependencies: [], thread: null, defaultReviewer: null, baseline: null, baselineSubmission: null, submission: null, reviewCriteria: [],
  chunks: [], reviews: [], findings: [] });

it("finds the task behind a linked thread or approved plan", () => {
  const parent = { ...task("p"), thread: "task-4" }, child = task("fix", "p"), second = task("other");
  const tasks = [child, parent, second];
  const plan = TeamDecision.parse({ id: "plan", kind: "plan", state: "approved", raiser: { kind: "user" }, body: {}, decidedBy: "user",
    escalated: false, canDecide: [], reason: null, tasks: ["p"] });
  expect(linkedTask({ kind: "thread", name: "task-4" }, tasks, [plan])).toBe(parent);
  expect(linkedTask({ kind: "decision", id: "plan" }, tasks, [plan])).toBe(parent);
  expect(linkedTask({ kind: "decision", id: "missing" }, tasks, [plan])).toBeUndefined();
});

it("requires an explicit judgment and evidence for every criterion and submits findings only on failures", () => {
  const names = ["UTC", "Blank input"];
  const first = editJudgment({}, { criterion: "UTC", patch: { passed: true, evidence: " UTC fixture passes. " } });
  expect(reviewCriteria(names, first)).toBeNull();
  const partial = editJudgment(first, { criterion: "Blank input", patch: { passed: false, finding: "Reject blanks" } });
  expect(reviewCriteria(names, partial)).toBeNull();
  const failed = editJudgment(partial, { criterion: "Blank input", patch: { evidence: " Empty input throws. " } });
  expect(reviewCriteria(names, failed)).toEqual([{ criterion: "UTC", passed: true, evidence: "UTC fixture passes." },
    { criterion: "Blank input", passed: false, evidence: "Empty input throws.", findings: ["Reject blanks"] }]);
  const fixed = editJudgment(failed, { criterion: "Blank input", patch: { passed: true, evidence: "Blank fixture passes." } });
  expect(reviewCriteria(names, fixed)?.[1]).toEqual({ criterion: "Blank input", passed: true, evidence: "Blank fixture passes." });
  expect(reviewCriteria(["__proto__"], {})).toBeNull();
});

it("counts live work approvals independently of decisions and collapses repeat notifications", () => {
  const team = TeamDetail.parse({ id: "team", projectId: "project", name: "Crew", createdAt: 0, state: "active",
    goal: { text: "", state: "active" }, members: [], threads: [], defaultWorkspace: "shared", teamMode: "normal", planningThreads: [] });
  const card: NeedsYouItem = { id: "team/review_needed/p", decisionId: null, teamId: team.id, sessionId: null,
    kind: "review_needed", summary: "Review date handling", createdAt: 5, resolvedAt: null,
    work: { kind: "review_needed", taskId: "p", submissionId: "s", missing: 1, canWait: true } };
  const state = reviewItems(team, [card, { ...card }, { ...card, id: "old", resolvedAt: 7 }], []);
  expect(state).toMatchObject({ count: 1, needs: [{ kind: "work", work: card.work }] });
});

it("puts every task in the column for its stage, corrective work included", () => {
  const tasks = [task("todo"), { ...task("doing"), state: "in_progress" }, { ...task("sent"), state: "in_review" }, { ...task("fix", "sent"), state: "complete" },
    { ...task("dropped"), state: "dismissed" }];
  const team = TeamDetail.parse({ id: "team", projectId: "project", name: "Crew", createdAt: 0, state: "active", tasks,
    goal: { text: "", state: "active" }, members: [], threads: [], defaultWorkspace: "shared", teamMode: "normal" });
  const markup = renderToStaticMarkup(createElement(TasksView, { team, decisions: [], selectedTask: "fix", selectedDecision: null, openThread() {}, selectTask() {} }));
  const columns = markup.split('class="task-column"').slice(1).map(column => [...column.matchAll(/data-task="(\w+)"/g)].map(m => m[1]));
  expect(columns).toEqual([["todo"], ["doing"], ["sent"], ["fix", "dropped"]]);
  expect(markup).toContain('data-task="fix" aria-current="true"');
});

it("puts each agent on its first open task and the rest in the break room", () => {
  const member = (sessionId: string, presence: string) => ({ sessionId, harness: "claude", displayName: sessionId, presence, held: false });
  const tasks = [{ ...task("done"), state: "complete", implementors: ["busy"] }, { ...task("first"), state: "in_progress", implementors: ["busy"] },
    { ...task("second"), state: "in_progress", implementors: ["busy"] }];
  const team = TeamDetail.parse({ id: "team", projectId: "project", name: "Crew", createdAt: 0, state: "active", tasks, goal: { text: "", state: "active" },
    members: [member("busy", "working"), member("free", "idle")], threads: [], defaultWorkspace: "shared", teamMode: "normal" });
  const markup = renderToStaticMarkup(createElement(SwarmView, { team, openTask() {}, openThread() {}, openAgent() {} }));
  const agents = (section: string) => [...(markup.split(`aria-label="${section}"`)[1] ?? "").matchAll(/swarm-name">(\w+)/g)].map(m => m[1]);
  expect(markup.match(/swarm-name">busy/g)).toHaveLength(1);
  expect(agents("Break room")).toEqual(["free"]);
  expect(markup.indexOf('swarm-name">busy')).toBeGreaterThan(markup.indexOf(">first<"));
  expect(markup.indexOf('swarm-name">busy')).toBeLessThan(markup.indexOf(">second<"));
});
