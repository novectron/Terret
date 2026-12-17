import type { BrowserConversation } from "@terret/protocol";
import { expect, it } from "vitest";
import { actionFor, browserResults, reasonLabel } from "../src/renderer/shell/browser-results.ts";

function row(nativeId: string, harness: string, cwd: string, patch: Partial<BrowserConversation> = {}): BrowserConversation {
  return { nativeId, harness, cwd, title: nativeId, firstPrompt: null, updatedAt: 1, archived: false,
    branch: null, action: "Import", ...patch };
}

it("groups title and first-prompt matches together with native full-text hits", () => {
  const rows = [
    row("same", "claude", "A"), row("same", "codex", "B"),
    row("title", "claude", "B", { title: "Needle" }), row("first", "claude", "A", { firstPrompt: "First\nNEEDLE" }),
    row("codex-first", "codex", "B", { firstPrompt: "needle" }), row("Needle title", "codex", "A"),
  ];
  const search = (hits: string[] | null) => [...browserResults(rows, "nEeDlE", hits ? new Map([["codex", new Set(hits)]]) : undefined, "regular", 0).groups]
    .map(([cwd, group]) => [cwd, group.map(r => r.nativeId)]);
  expect(search(null)).toEqual([["A", ["first", "Needle title"]], ["B", ["codex-first", "title"]]]);
  expect(search([])).toEqual(search(null));
  expect(search(["same"])).toEqual([["A", ["first", "Needle title"]], ["B", ["codex-first", "same", "title"]]]);
});

it("pages several hundred rows across folders and includes removed conversations on request", () => {
  const rows = Array.from({ length: 370 }, (_, i) => row(String(i), "claude", i < 45 ? "A" : "B", { updatedAt: i }));
  rows.push(row("removed", "codex", "C", { action: "Bring back" }));
  const second = browserResults(rows, "", undefined, "regular", 1);
  expect([...second.groups].map(([cwd, group]) => [cwd, group.length])).toEqual([["A", 5], ["B", 35]]);
  expect(second.pages).toBe(10);
  const other = browserResults(rows, "", undefined, "other", 9);
  expect(other.page).toBe(9);
  expect(other.groups.get("C")).toMatchObject([{ nativeId: "removed" }]);
});

it("keeps archive hits out of the normal list and matches by harness and native id", () => {
  const rows = [
    row("shared", "claude", "A", { archived: true }),
    row("shared", "codex", "B", { archived: true }),
    row("shared", "fake", "C"),
  ];
  const archived = new Map([["codex", new Set(["shared"])]]);
  expect([...browserResults(rows, "", undefined, "regular", 0).groups.keys()]).toEqual(["C"]);
  expect([...browserResults(rows, "", undefined, "other", 0).groups.keys()]).toEqual(["C"]);
  const archive = browserResults(rows, "", undefined, "archived", 0).groups;
  expect([...archive.keys()]).toEqual(["A", "B"]);
  expect([...archive.values()].flat().map(actionFor)).toEqual(["Unarchive", "Unarchive"]);
  expect([...browserResults(rows, "needle", archived, "archived", 0).groups.keys()]).toEqual(["B"]);
});

it("shows the reason and recovery action for each row behind Show other conversations", () => {
  const rows = [
    row("temp", "claude", "A", { otherReason: "tempFolder" }),
    row("missing", "codex", "B", { otherReason: "missingFolder", canLocate: true }),
    row("removed", "codex", "C", { otherReason: "removed", folderMissing: true, canLocate: true, action: "Bring back" }),
    row("linked", "claude", "D", { otherReason: "hiddenFolder", projectToRevealId: "root" }),
  ];
  expect(browserResults(rows, "", undefined, "regular", 0).groups.size).toBe(0);
  expect(browserResults(rows, "", undefined, "archived", 0).groups.size).toBe(0);
  const other = [...browserResults(rows, "", undefined, "other", 0).groups.values()].flat();
  expect(other.map(r => [reasonLabel[r.otherReason!], actionFor(r)])).toEqual([
    ["Temporary folder", "Import"], ["Folder missing", "Locate folder…"],
    ["Removed", "Bring back"], ["Folder hidden", "Show folder"],
  ]);
});

it("pages message hits and native conversations together without repeated rows", () => {
  const hits = Array.from({ length: 41 }, (_, i) => ({
    sessionId: String(i), itemId: "m", title: "Result", harness: "codex", preview: "match",
  }));
  const search = (page: number) => browserResults([row("match", "codex", "C")], "match", undefined, "regular", page, hits);
  expect(search(0).messages).toHaveLength(40);
  expect(search(0).groups.size).toBe(0);
  expect(search(1).messages).toEqual([hits[40]]);
  expect(search(1).groups.get("C")).toHaveLength(1);
});
