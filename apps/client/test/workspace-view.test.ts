import { NeedsYouItem, RpcError, TeamDecision, TeamDetail, TeamTask } from "@terret/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { DecisionCard } from "../src/renderer/teams/DecisionCard.tsx";
import { TaskFolder } from "../src/renderer/teams/TaskFolder.tsx";
import { reviewItems } from "../src/renderer/teams/review.ts";
import { canChooseWorkspace, estimateDisk, estimateWarning, folderBase, folderState, mergeableRevision, mergeConfirmation,
  mergeFailure, needsFolderEstimate, shortFolder, type Estimate } from "../src/renderer/teams/workspace-view.ts";

const team = TeamDetail.parse({ id: "team", projectId: "project", name: "Crew", createdAt: 0, state: "active",
  defaultWorkspace: "shared", teamMode: "normal", planningThreads: [], members: [], threads: [], goal: { text: "Ship", state: "active" } });
const task = TeamTask.parse({ id: "b", title: "Parser", workspace: "shared", workspaceOverride: null, workspaceTaskId: "b", workspaceLocked: false, parent: null, state: "open", thread: null, acceptanceCriteria: ["Works"],
  expectedPaths: [], requiredReviews: 1, implementors: [], implementedBy: [], dependencies: [], flaggedDependencies: [],
  baseline: null, baselineSubmission: null, defaultReviewer: null, submission: null, reviewCriteria: [], chunks: [], reviews: [], findings: [] });
const tree = { folder: "C:\\Terret\\worktrees\\project\\task-b", state: "ready", base: "base", branch: "terret/task-b-1",
  generation: 1, finalCheckpoint: null, baseTaskId: null } as const;
const estimate: Estimate = { folder: tree.folder, base: tree.base, prerequisites: [], trackedBytes: 1536,
  diskNote: "plus dependencies", longestPath: null, pathLength: null, allowed: true };

it("keeps the workspace choice editable until a task starts", () => {
  expect(canChooseWorkspace(task)).toBe(true);
  for (const locked of [{ parent: "a" }, { workspaceLocked: true }, { worktree: tree }]) {
    expect(canChooseWorkspace({ ...task, ...locked })).toBe(false);
  }
});

it("distinguishes an accepted revision from a previous generation's merge and a pending removal", () => {
  const active = { ...task, worktree: tree };
  const accepted = { ...active, acceptedRevision: "new", mergedRevision: "old" };
  expect(folderState(task)).toBeUndefined();
  expect(folderState(active)).toBe("active");
  expect(folderState(accepted)).toBe("accepted");
  expect(folderState({ ...accepted, mergedRevision: "new" })).toBe("merged");
  for (const state of ["creating", "removing", "removed"] as const) {
    expect(folderState({ ...accepted, worktree: { ...tree, state } })).toBe(state);
  }
  for (const state of ["creating", "removed"] as const) {
    expect(needsFolderEstimate({ ...task, workspace: "worktree", workspaceLocked: true, worktree: { ...tree, state } })).toBe(true);
  }
  expect(needsFolderEstimate({ ...active, workspace: "worktree" })).toBe(false);
  expect(needsFolderEstimate(task)).toBe(false);
  expect(needsFolderEstimate({ ...task, workspace: "worktree" })).toBe(true);
});

// Merge lives in the task inspector's action bar; the folder section owns removal.
it("offers removal and retry only on the owning task at the corresponding stage", () => {
  const render = (t: TeamTask) => renderToStaticMarkup(createElement(TaskFolder, {
    team, task: t, estimate: { needed: false, value: undefined, error: undefined, retry() {} },
  }));
  const accepted = { ...task, state: "complete" as const, worktree: tree, acceptedRevision: "rev" };
  const merged = { ...accepted, mergedRevision: "rev" };
  expect(render(accepted)).not.toContain("Remove folder");
  expect(mergeableRevision(accepted)).toBe("rev");
  expect(mergeableRevision({ ...accepted, parent: "owner" })).toBeNull();
  expect(render(merged)).toContain("Remove folder");
  expect(render({ ...task, worktree: tree, state: "dismissed" })).toContain("Checkpoint and remove");
  expect(render({ ...merged, parent: "owner" })).not.toContain("Remove folder");
  const inUse = render({ ...merged, worktree: { ...tree, state: "removing" } });
  expect(inUse).toContain("Folder in use. Close programs using it, then try again.");
  expect(inUse).toContain("Try again");
  expect(render({ ...merged, worktree: { ...tree, state: "removed" } })).not.toContain("Open in File Explorer");
});

it("shortens the display path and names the original accepted base even after the prerequisite reopens", () => {
  expect(shortFolder(tree.folder)).toBe("project\\task-b");
  expect(shortFolder("/data/worktrees/project/task-b/")).toBe("project/task-b");
  const dep = { ...task, id: "dep", workspaceTaskId: "dep", title: "Lexer", mergedRevision: tree.base };
  const root = { ...task, worktree: tree, dependencies: [dep.id] };
  expect(folderBase({ ...root, worktree: { ...tree, baseTaskId: dep.id } }, [{ ...dep, mergedRevision: "later" }])).toBe("From Lexer's accepted work");
  expect(folderBase({ ...root, worktree: { ...tree, baseTaskId: null } }, [root, dep])).toBe("From HEAD");
});

it("measures tracked bytes plus dependencies and explains the inclusive Windows path limit", () => {
  expect(estimateDisk(estimate)).toBe("About 1.5 KiB on disk, plus dependencies.");
  expect(estimateWarning({ ...estimate, pathLength: 259 })).toBeNull();
  const denied = { ...estimate, allowed: false, longestPath: tree.folder + "\\deep.ts", pathLength: 260 };
  expect(estimateWarning(denied)).toMatchObject({ path: denied.longestPath, message: expect.stringMatching(/261.*Windows limit is 260/) });
  expect(estimateWarning({ ...estimate, allowed: false, reason: "Merge A and C first." })).toEqual({ path: null, message: "Merge A and C first." });
});

it("names the checked-out destination and squash size and keeps refusal filenames intact", () => {
  const target = { branch: "release", head: "head" };
  expect(mergeConfirmation("Parser", { target, fileCount: 3 })).toBe("Creates one commit on release with Parser's changes (3 files).");
  expect(mergeConfirmation("Parser", { target: { ...target, branch: null }, fileCount: 1 })).toContain("on detached HEAD with Parser's changes (1 file).");
  expect(mergeConfirmation("Parser", { target, fileCount: 0 })).toContain("already contains these changes");
  const files = ["src/a, b.ts", "src/c.ts"];
  expect(mergeFailure(new RpcError(-32009, "Merge conflicts: " + files.join(", "), { files }))).toEqual({ message: "Merge conflicts", files });
  expect(mergeFailure(new Error("Checkout changed"))).toEqual({ message: "Checkout changed", files: [] });
});

it("counts live folder alerts once and keeps individual merges on the open finish card", () => {
  const unmerged = ["A", "C"].map(title => ({ id: title, title, revision: "revision-" + title }));
  const deps = NeedsYouItem.parse({ id: "deps", kind: "merge_first", teamId: team.id, taskId: task.id, sessionId: null, decisionId: null,
    summary: "Merge A and C first.", prerequisites: unmerged, createdAt: 2, resolvedAt: null });
  const main = { ...deps, id: "edits", kind: "main_copy", paths: ["src/a.ts"], createdAt: 1 };
  expect(reviewItems(team, [deps, deps, main, { ...main, id: "old", resolvedAt: 3 }, { ...deps, teamId: "other" }], []))
    .toMatchObject({ count: 2, needs: [{ kind: "folder", card: { kind: "main_copy", paths: main.paths } },
      { kind: "folder", card: { kind: "merge_first", prerequisites: unmerged } }] });
  const decision = TeamDecision.parse({ id: "finish", kind: "finish", state: "open", raiser: { kind: "user" }, body: { answer: "Ready" },
    reason: null, decidedBy: null, escalated: false, canDecide: ["user"], unmergedTasks: unmerged });
  const render = (d: TeamDecision) => renderToStaticMarkup(createElement(DecisionCard, { team, decision: d, openThread() {} }));
  expect(render(decision).match(/>Merge<\/button>/g)).toHaveLength(2);
  expect(render({ ...decision, unmergedTasks: [] })).not.toContain("awaiting merge");
  expect(render({ ...decision, state: "approved" })).not.toContain(">Merge</button>");
});
