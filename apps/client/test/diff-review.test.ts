import { buildInput } from "./harness-fixture.ts";
import { createElement } from "react";
import { SessionSummary } from "@terret/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ChangedFiles } from "../src/renderer/panels/ChangedFiles.tsx";
import { ReviewAction } from "../src/renderer/panels/ReviewAction.tsx";
import { parseDiffLines, reviewComment, splitDiffLines } from "../src/renderer/ui/diff-lines.ts";
import { addReviewComment, draftStore, setDrafts } from "../src/renderer/state/composer-drafts.ts";
import { emptyDraft } from "../src/renderer/shell/composer-input.ts";

const patch = "--- a/old.ts\n+++ b/new.ts\n@@ -3,3 +7,4 @@\n same\n--- deleted\n+++ added\n+  indented  \n tail\n@@ -20 +30 @@\n-last\n+end\n\\ No newline at end of file\n";
const { lines, added, removed } = parseDiffLines(patch);

it.each(["claude", "codex"])("shows Review only for a supported, writable %s conversation", harness => {
  const session = SessionSummary.parse({ id: "s", projectId: "p", harness, cwd: "C:/work", title: "Test", status: "idle",
    settings: { model: null, effort: null, mode: "ask", planMode: false }, nativeId: "n", pendingRequests: 0,
    createdAt: 1, updatedAt: 1, archived: false });
  const render = (available?: boolean, patch?: Partial<SessionSummary>) => renderToStaticMarkup(createElement(ReviewAction, {
    available, reviewTargets: ["baseBranch"], session: { ...session, ...patch }, base: "", refs: [], againstBase: false,
  }));
  expect(render(true)).toContain(">Review</button>");
  expect(render(true, { status: "working" })).toContain("disabled");
  expect(render(false)).toBe("");
  expect(render(undefined)).toBe("");
  expect(render(true, { teamMember: true })).toBe("");
  expect(render(true, { nativeGone: true })).toBe("");
});

it("keeps signed source lines in CLI file approvals without hunk headers", () => {
  const added = parseDiffLines("+++ added\n+ordinary\n+\n");
  expect(added.added).toBe(3);
  expect(added.lines.map(line => [line.new, line.text])).toEqual([[1, "++ added"], [2, "ordinary"], [3, ""]]);
  const removed = parseDiffLines("--- removed\n");
  expect(removed.removed).toBe(1);
  expect(removed.lines[0]).toMatchObject({ old: 1, text: "-- removed" });
});

it("numbers both sides across hunks and aligns uneven replacements in the split view", () => {
  expect([added, removed]).toEqual([3, 2]);
  expect(splitDiffLines(lines).map(r => [r.old?.old, r.new?.new, r.heading?.kind])).toEqual([
    [undefined, undefined, "hunk"], [3, 7, undefined], [4, 8, undefined], [undefined, 9, undefined], [5, 10, undefined],
    [undefined, undefined, "hunk"], [20, 30, undefined], [undefined, undefined, undefined],
  ]);
  expect(reviewComment(lines, { side: "old", anchor: 2, end: 1 }, "old.ts", "new.ts")).toEqual({
    label: "old.ts:3–4", paths: ["old.ts"], text: "Review comment on old.ts:3–4 (before)\n> 3: same\n> 4: -- deleted",
  });
  expect(reviewComment(lines, { side: "unified", anchor: 2, end: 3 }, "old.ts", "new.ts")).toEqual({
    label: "old.ts:4 → new.ts:8", paths: ["old.ts", "new.ts"], text: "Review comment on old.ts:4 → new.ts:8\n> old 4: -- deleted\n> new 8: ++ added",
  });
  expect(reviewComment(lines, { side: "unified", anchor: 0, end: 0 }, "old.ts")).toBeNull();
});

it.each(["claude", "codex"])("sends the selected range as numbered review text in the %s draft", harness => {
  const comment = reviewComment(lines, { side: "new", anchor: 4, end: 3 }, "old.ts", "src/new.ts")!;
  setDrafts({ one: { ...emptyDraft, text: "Check this" }, two: emptyDraft });
  addReviewComment("one", comment);
  const draft = draftStore.getState().drafts.one!;
  expect(draft.reviewComments?.[0]?.label).toBe("src/new.ts:8–9");
  expect(buildInput(draft, harness)).toEqual([{ type: "text", text: "Check this" },
    { type: "text", review: { id: draft.reviewComments![0]!.id, paths: ["src/new.ts"] }, text: "Review comment on src/new.ts:8–9 (after)\n> 8: ++ added\n> 9:   indented  " }]);
  expect(draftStore.getState().drafts.two).toBe(emptyDraft);
});

it.each(["unified", "split"] as const)("paginates the file list without rendering any initial diffs in the %s view", layout => {
  const diff = "@@ -0,0 +1,100 @@\n" + Array.from({ length: 100 }, (_, i) => "+added-" + i).join("\n");
  const files = Array.from({ length: 12 }, (_, i) => ({ path: "file-" + i, movePath: null, kind: "add" as const, diff }));
  const html = renderToStaticMarkup(createElement(ChangedFiles, { files, cwd: "", layout, sessionId: "s" }));
  expect(html).toContain("file-0");
  expect(html).not.toContain("review-body");
  expect(html).not.toContain("added-0");
  expect(html).not.toContain("added-99");
  expect(html).not.toContain("file-10");
  expect(html).toContain("Show more files");
  expect(html).not.toContain("review-pair");
});
