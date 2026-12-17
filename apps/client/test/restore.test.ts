import { buildInput, harnessInfo } from "./harness-fixture.ts";
import { compactedTurns, emptyView, type Item, type SessionSummary, type UserInput } from "@terret/protocol";
import type { TerretClient } from "@terret/client-sdk";
import React, { createElement, type MouseEvent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, onTestFinished, vi } from "vitest";
import { Transcript } from "../src/renderer/transcript/Transcript.tsx";
import { TranscriptActionsContext, turnBoundaries } from "../src/renderer/transcript/actions.ts";
import { FileOutcome } from "../src/renderer/shell/RewindSheet.tsx";
import { useConnection } from "../src/renderer/state/connection.ts";
import { restoreComposerInput, draftStore } from "../src/renderer/state/composer-drafts.ts";
import { useWorkspace } from "../src/renderer/state/workspace.ts";
import * as primitives from "../src/renderer/ui/primitives.tsx";

it.each([true, false])("offers file restore at the end of a checkpointed turn with working-turn availability (team=%s)", teamMember => {
  const view = emptyView({ model: null, effort: null, mode: "ask", planMode: false });
  view.items.push({ id: "message", turnId: "turn", kind: "assistant_message", status: "completed", startedAt: 1, completedAt: 2, text: "Done" });
  const render = (sessionId?: string) => renderToStaticMarkup(createElement(TranscriptActionsContext.Provider,
    { value: { rewind: vi.fn() } }, createElement(Transcript, { view, sessionId, teamMember })));
  const action = "Restore files…";
  expect(render("session")).not.toContain(action);
  view.turnChanges.turn = [{ kind: "update", path: "a.txt", movePath: null, added: 1, removed: 1 }];
  expect(render("session")).toContain(action);
  expect(render()).not.toContain(action);
  const expectWorking = () => {
    const html = render("session");
    if (teamMember) expect(html).toMatch(/<button[^>]*disabled[^>]*>Restore files/);
    else expect(html).not.toContain(action);
  };
  for (const status of ["working", "awaiting-input"] as const) {
    view.status = status;
    expectWorking();
  }
  view.status = "idle";
  view.activeTurnId = "later";
  expectWorking();
});

it.each(["claude", "codex"])("opens a files-only %s rewind with the opening prompt and its attachments", harness => {
  const view = emptyView({ model: null, effort: null, mode: "ask", planMode: false });
  const base = { turnId: "turn", status: "completed", startedAt: 1, completedAt: 2 } as const;
  const input: UserInput = [{ type: "file", path: "note.txt" }, { type: "text", text: "Review this" }];
  view.items.push({ ...base, id: "prompt", kind: "user_message", input },
    { ...base, id: "steer", kind: "user_message", input: [{ type: "text", text: "One more thing" }] },
    { ...base, id: "reply", kind: "assistant_message", text: "Done" });
  view.turnChanges.turn = [{ kind: "update", path: "note.txt", movePath: null, added: 1, removed: 1 }];
  const rewind = vi.fn();
  const buttons = vi.spyOn(primitives, "Button");
  try {
    for (const teamMember of [false, true]) {
      buttons.mockClear();
      rewind.mockClear();
      renderToStaticMarkup(createElement(TranscriptActionsContext.Provider, { value: { rewind } },
        createElement(Transcript, { view, sessionId: "session", harness, teamMember })));
      const restore = buttons.mock.calls.find(([props]) => props.children === "Restore files…")![0];
      restore.onClick!({} as MouseEvent<HTMLButtonElement>);
      if (teamMember) expect(rewind).not.toHaveBeenCalled();
      else expect(rewind).toHaveBeenCalledExactlyOnceWith("turn", input, { conversation: false, files: true });
    }
  } finally { buttons.mockRestore(); }
});

it.each([
  ["claude", "completed"], ["claude", "in_progress"], ["codex", "completed"], ["codex", "in_progress"],
] as const)("shows the available %s prompt and end-of-turn actions across a %s compaction", (harness, status) => {
  const workspace = useWorkspace.getState();
  const snapshot = vi.spyOn(React, "useSyncExternalStore").mockImplementation((_subscribe, read) => read());
  useWorkspace.setState({ harnesses: Object.values(harnessInfo) });
  onTestFinished(() => { useWorkspace.setState(workspace, true); snapshot.mockRestore(); });
  const view = emptyView({ model: null, effort: null, mode: "ask", planMode: false });
  const base = { status: "completed", startedAt: 1, completedAt: 2 } as const;
  function addTurn(turnId: string) {
    view.items.push({ ...base, kind: "user_message", turnId, id: turnId, input: [{ type: "text", text: turnId }] },
      { ...base, kind: "assistant_message", turnId, id: turnId + "-reply", text: "Done" },
      { ...base, kind: "notice", turnId, id: turnId + "-notice", level: "info", text: "End of turn" });
  }
  addTurn("first");
  view.turnChanges.first = [{ kind: "add", path: "a", movePath: null, added: 1, removed: 0 }];
  addTurn("read-only");
  view.turnChanges["read-only"] = [];
  view.items.push({ ...base, kind: "compaction", status, turnId: null, id: "compact" });
  addTurn("later");
  const render = (teamMember = false) => renderToStaticMarkup(createElement(TranscriptActionsContext.Provider,
    { value: { fork: teamMember ? undefined : vi.fn(), rewind: vi.fn() } },
    createElement(Transcript, { view, sessionId: "session", harness, teamMember, compacted: compactedTurns(harness === "claude", view.items) })));
  const [before, after] = render().split('class="item-divider"');
  const [changed, readOnly] = before!.split(">read-only</p>");
  expect(changed).toContain("Restore files…");
  expect(readOnly).not.toContain("Restore files…");
  expect(before!.includes("Fork from here")).toBe(harness === "codex");
  expect(before!.match(/aria-label="Prompt actions"/g) ?? []).toHaveLength(2);
  const showsLimit = harness === "claude";
  expect(after!.includes("Earlier turns")).toBe(showsLimit);
  expect(before).not.toContain("Restore files from before this turn…");
  expect(after).toContain('aria-label="Prompt actions"');
  expect(after).toMatch(/Copy reply.*Fork from here.*<time.*End of turn/s);
  expect(after).not.toContain("Restore files…");
  const [teamBefore, teamAfter] = render(true).split('class="item-divider"');
  expect(teamBefore).toContain("Restore files…");
  expect(teamBefore).not.toContain("Fork from here");
  expect(teamAfter).not.toContain("Fork from here");
  expect(teamAfter).toContain('aria-label="Prompt actions"');
  expect(teamAfter!.includes("Earlier turns")).toBe(showsLimit);
});

it("limits whole Claude turns through a running or completed compaction and releases them if it fails", () => {
  const base = { kind: "user_message", status: "completed", startedAt: 1, completedAt: 2, input: [{ type: "text", text: "hi" }] } as const;
  const prompt = (id: string): Item => ({ ...base, id, turnId: id, input: [...base.input] });
  const boundary = (id: string, status: Item["status"], turnId: string | null = null): Item =>
    ({ id, kind: "compaction", status, turnId, startedAt: 1, completedAt: 2 });
  const previous = [prompt("old"), boundary("manual", "completed"), prompt("middle"), boundary("auto", "completed", "middle"),
    { ...prompt("steer"), turnId: "middle" }, prompt("recent")];
  for (const status of ["in_progress", "completed", "failed", "declined", "interrupted"] as const) {
    const items = [...previous, boundary("latest", status, "recent"), prompt("later")];
    const limited = status === "in_progress" || status === "completed";
    expect([...compactedTurns(true, items)]).toEqual(limited ? ["old", "middle", "recent"] : ["old", "middle"]);
    expect([...compactedTurns(false, items)]).toEqual([]);
  }
});

it("places actions on the opening prompt and the final completed reply of each turn", () => {
  const base = { turnId: "one", status: "completed", startedAt: 1, completedAt: 2 } as const;
  const prompt: Item = { ...base, id: "prompt", kind: "user_message", input: [{ type: "text", text: "hi" }] };
  const reply: Item = { ...base, id: "reply", kind: "assistant_message", text: "hi" };
  const items: Item[] = [prompt, reply, { ...prompt, id: "steer" }, { ...reply, id: "final" },
    { ...base, kind: "compaction", id: "trailing-divider" },
    { ...reply, id: "two-text", turnId: "two" }, { ...reply, id: "outside", turnId: null },
    { ...reply, id: "intermediate", turnId: "three" }, { ...base, kind: "error", message: "Interrupted", turnId: "three", id: "failure" }];
  const { prompts, replies, ends } = turnBoundaries(items, "two");
  expect([...prompts.values()]).toEqual([prompt]);
  expect([...replies.values()]).toEqual(["final"]);
  expect([...ends.values()]).toEqual(["final", "two-text", "failure"]);
});

it.each(["codex", "claude"])("opens a first-prompt edit in the new %s composer with its text and attachments", async harness => {
  const child = { id: "child", harness, cwd: "C:/project" } as SessionSummary;
  const request = vi.fn().mockResolvedValue(child);
  useConnection.setState({ client: { request } as unknown as TerretClient });
  useWorkspace.setState({ selectedSessionId: "parent" });
  draftStore.setState({ drafts: {} });
  const input: UserInput = [{ type: "image", path: "C:/image.png" }, { type: "file", path: "C:/project/note.txt" }, { type: "text", text: "Review the note" }];
  try {
    const point = { position: "before", turnId: "first" } as const;
    await useWorkspace.getState().forkSession("parent", point, input);
    expect(request.mock.calls).toEqual([["session.fork", { sessionId: "parent", point }]]);
    expect(useWorkspace.getState().selectedSessionId).toBe(child.id);
    expect(buildInput(draftStore.getState().drafts[child.id]!, harness)).toEqual(input);
    expect(draftStore.getState().drafts.parent).toBeUndefined();
  } finally {
    draftStore.setState({ drafts: {} });
    useConnection.setState({ client: undefined });
    useWorkspace.setState({ selectedSessionId: null, sessions: {} });
  }
});

it("reports partial Claude restores as preview paths and shows the native error on failure", () => {
  const render = (outcome: Parameters<typeof FileOutcome>[0]["outcome"]) => renderToStaticMarkup(createElement(FileOutcome, { outcome }));
  const success = { source: "native" as const, canRewind: true, filesChanged: ["one.ts", "linked.ts"] };
  const complete = render(success);
  expect(complete).toContain("<li>one.ts</li><li>linked.ts</li>");
  expect(complete).not.toContain("Files restored");
  const partial = render({ ...success, skippedLinks: 1 });
  for (const label of ["restore preview", "one.ts", "linked.ts", "skipped 1 linked path"]) expect(partial).toContain(label);
  expect(partial).not.toContain("restored these files");
  expect(render({ ...success, canRewind: false, error: "No file checkpoint found for this message." })).toContain("No file checkpoint found for this message.");
});

it.each([{ teamMember: true } as const, { team: { held: false } }])("prepends a team rewind to the member's draft and keeps its attachments %#", membership => {
  const member = { id: "member", harness: "claude", cwd: "C:/project", ...membership };
  const draft = { text: "old draft", attachments: [{ id: "chip-1", part: { type: "image" as const, path: "draft.png" }, preview: "blob:draft" }],
    mentions: { "notes.md": "C:/project/notes.md" } };
  draftStore.setState({ drafts: { member: draft, other: draft } });
  try {
    restoreComposerInput(member, [{ type: "text", text: "original" }, { type: "file", path: "some.txt" }, { type: "text", text: "second line" }]);
    expect(draftStore.getState().drafts).toEqual({ member: { ...draft, text: "original\nsecond line\n\nold draft" }, other: draft });
    restoreComposerInput(member, [{ type: "file", path: "only-file.txt" }]);
    expect(draftStore.getState().drafts.member).toEqual({ ...draft, text: "original\nsecond line\n\nold draft" });
  } finally { draftStore.setState({ drafts: {} }); }
});
