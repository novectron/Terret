import type { TerretClient } from "@terret/client-sdk";
import { emptyView, type FileRewindOutcome, type RewindResult, type SessionSummary } from "@terret/protocol";
import React, { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Main } from "../src/renderer/shell/Main.tsx";
import { RewindResultSheet, RewindSheet } from "../src/renderer/shell/RewindSheet.tsx";
import { rewindResultTitle, updateRewinds, type RewindRequest } from "../src/renderer/shell/rewind.ts";
import { useConnection } from "../src/renderer/state/connection.ts";
import { useSessionView } from "../src/renderer/state/session-view.ts";
import { useWorkspace } from "../src/renderer/state/workspace.ts";
import { restoreSelectedFiles } from "../src/renderer/transcript/RestoreFiles.tsx";
import * as primitives from "../src/renderer/ui/primitives.tsx";

// Render the modal in place so the test can inspect what a returning session displays.
vi.mock("react-dom", async original => ({ ...await original<typeof import("react-dom")>(), createPortal: (body: ReactNode) => body }));
vi.mock("../src/renderer/shell/Composer.tsx", () => ({ Composer: () => null }));
vi.mock("../src/renderer/ui/Popover.tsx", async original => ({
  ...await original<typeof import("../src/renderer/ui/Popover.tsx")>(),
  Popover: ({ children }: { children(close: () => void): ReactNode }) => children(() => {}),
}));
beforeEach(() => vi.stubGlobal("document", { body: {} }));
afterEach(() => vi.unstubAllGlobals());

const restored: FileRewindOutcome = { source: "native", canRewind: true, filesChanged: ["one.txt"] };
const failed = { ...restored, canRewind: false, error: "Backup could not be read" };
const request: RewindRequest = { turnId: "first", input: [{ type: "text", text: "hi" }],
  choices: { conversation: false, files: true }, status: "confirm" };

function renderSheet(pending: RewindRequest, options: Partial<Parameters<typeof RewindSheet>[0]> = {}) {
  return renderToStaticMarkup(createElement(RewindSheet, { request: pending, teamMember: false, fileSource: "native",
    compacted: false, available: true, turnRunning: false, onChoose: vi.fn(), onClose: vi.fn(), onSubmit: vi.fn(), focusComposer: vi.fn(), ...options }));
}

it.each(["claude", "codex"])("offers restores and conversation rewind only while idle and forks at settled %s turns", harness => {
  const workspace = useWorkspace.getState(), connection = useConnection.getState(), sessionView = useSessionView.getState();
  // The renderer uses the client snapshot. Let the static render see the same store updates.
  const snapshot = vi.spyOn(React, "useSyncExternalStore").mockImplementation((_subscribe, read) => read());
  try {
    const view = emptyView({ model: null, effort: null, mode: "ask", planMode: false });
    const session = { id: "s", harness, settings: view.settings } as SessionSummary;
    useConnection.setState({ state: "open", client: {} as TerretClient });
    useWorkspace.setState({ selectedSessionId: session.id, sessions: { s: session }, harnesses: [{ id: harness, displayName: harness,
      capabilities: { rewindConversation: true, fork: true }, terminalCommands: { login: [], interactive: [] } }] });
    for (const turnId of ["previous", "current"]) {
      const base = { turnId, status: "completed", startedAt: 1, completedAt: 2 } as const;
      view.items.push({ ...base, id: turnId, kind: "user_message", input: [{ type: "text", text: turnId }] },
        { ...base, id: turnId + "-reply", kind: "assistant_message", text: "Reply" });
      view.turnChanges[turnId] = [{ kind: "add", path: "a.txt", added: 1, removed: 0, movePath: null }];
    }
    const render = (status: typeof view.status, activeTurnId: string | null) => {
      useSessionView.setState({ sessionId: session.id, view: { ...view, status, activeTurnId } });
      return renderToStaticMarkup(createElement(Main));
    };
    for (const status of ["working", "awaiting-input"] as const) {
      const html = render(status, null);
      expect(html).not.toContain("Rewind to here…");
      expect(html).not.toContain("Restore files…");
    }
    const busy = render("idle", "current");
    expect(busy).not.toContain("Rewind to here…");
    expect(busy).not.toContain("Restore files…");
    const [previous, current] = busy.split(">current</p>");
    for (const action of ["Edit in a new session", "Fork from here"]) {
      expect(previous).toContain(action);
      expect(current).not.toContain(action);
    }
    // The changes card closes a finished turn; the running one shows it when it ends.
    expect(previous).toContain("file changed");
    expect(current).not.toContain("file changed");
    const idle = render("idle", null);
    expect(idle.match(/Rewind to here…/g)).toHaveLength(2);
    expect(idle.match(/Restore files…/g)).toHaveLength(2);
  } finally {
    snapshot.mockRestore();
    useWorkspace.setState(workspace, true);
    useConnection.setState(connection, true);
    useSessionView.setState(sessionView, true);
  }
});

it.each([
  { fileSource: "native", note: "Undoes the agent&#x27;s file changes in this turn and every later turn." },
  { fileSource: "checkpoint", note: "This can replace your edits as well as the agent’s changes." },
] as const)("offers both choices with the confirmation for $fileSource", ({ fileSource, note }) => {
  const sheet = renderSheet(request, { fileSource });
  expect(sheet.match(/type="checkbox"/g)).toHaveLength(2);
  expect(sheet).toContain(note);
});

it("keeps an unavailable files-only restore from becoming a conversation rewind", () => {
  const sheet = renderSheet(request, { fileSource: null });
  expect(sheet).toContain("This turn has no available file checkpoint.");
  expect(sheet).not.toContain(">Rewind</button>");
});

it.each([
  { conversation: true, files: false, title: "Rewind to this prompt?" },
  { conversation: true, files: true, title: "Rewind to this prompt?" },
  { conversation: false, files: true, title: "Restore files from before this turn?" },
])("titles the selected choices and keeps both notes readable (conversation=$conversation, files=$files)", ({ conversation, files, title }) => {
  const sheet = renderSheet({ ...request, choices: { conversation, files } });
  expect(sheet).toContain(`aria-label="${title}"`);
  expect(sheet.match(/class="sheet-text sheet-note"/g)).toHaveLength(2);
  expect(sheet).not.toContain("data-dimmed");
});

it("explains why confirmation is disabled while a turn runs with the sheet already open", () => {
  const message = "Wait for the current turn to finish.";
  const waiting = renderSheet(request, { turnRunning: true });
  expect(waiting).toMatch(/<button[^>]* disabled=""[^>]*>Restore files<\/button>/);
  expect(waiting.split(message)).toHaveLength(2);
  expect(renderSheet(request)).not.toContain(message);
  expect(renderSheet(request, { available: false })).not.toContain(message);
});

it.each([
  { compacted: true, teamMember: false, action: "Restore files", note: "Undoes the agent&#x27;s file changes in this turn and every later turn." },
  { compacted: false, teamMember: true, action: "Rewind", note: "The prompt returns to the composer for editing." },
])("enables the sole $action action even if neither choice was selected", ({ compacted, teamMember, action, note }) => {
  const sheet = renderSheet({ ...request, choices: { conversation: false, files: false } }, { compacted, teamMember });
  expect(sheet).not.toContain('type="checkbox"');
  expect(sheet).toContain(note);
  expect(sheet).toContain(`>${action}</button>`);
  expect(sheet).toContain(`aria-label="${compacted ? "Restore files from before this turn?" : "Rewind to this prompt?"}"`);
  expect(sheet).not.toContain("disabled");
});

it("offers files alone for a checkpointed turn without a recorded prompt", () => {
  const sheet = renderSheet({ ...request, input: undefined }, { fileSource: "checkpoint" });
  expect(sheet).toContain('aria-label="Restore files from before this turn?"');
  expect(sheet).toContain(">Restore files</button>");
  expect(sheet).not.toContain('type="checkbox"');
});

it.each([
  { teamMember: false, conversation: true }, { teamMember: true, conversation: true }, { teamMember: false, conversation: false },
])("focuses the composer after dismissing a conversation rewind (team=$teamMember, conversation=$conversation)", ({ teamMember, conversation }) => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  const sheet = vi.spyOn(primitives, "Sheet");
  const onClose = vi.fn(), focusComposer = vi.fn();
  try {
    renderSheet({ ...request, status: "done", result: { ok: true, conversation, files: conversation ? undefined : restored } },
      { teamMember, onClose, focusComposer });
    expect(frames).toHaveLength(0);
    sheet.mock.lastCall![0].onClose();
    expect(onClose).toHaveBeenCalledOnce();
    expect(focusComposer).not.toHaveBeenCalled();
    for (const callback of frames) callback(0);
    expect(focusComposer).toHaveBeenCalledTimes(conversation ? 1 : 0);
  } finally { sheet.mockRestore(); }
});

it.each([
  { ...restored, filesChanged: [] }, restored, failed,
])("names Git checkpoints only for a checkpoint result %#", outcome => {
  const render = (source: FileRewindOutcome["source"]) => renderSheet({ ...request, status: "done",
    result: { ok: true, conversation: false, files: { ...outcome, source } } });
  expect(render("checkpoint")).toContain("Git checkpoints");
  expect(render("claude")).not.toContain("Git checkpoints");
});

it("shows the team checkpoint result and its restored paths", async () => {
  const call = vi.fn().mockResolvedValue({ ok: true, filesChanged: ["b.txt"] });
  const paths = ["a.txt", "b.txt"];
  const result = await restoreSelectedFiles({ request: call } as unknown as TerretClient, "team-session", "turn", paths);
  expect(call).toHaveBeenCalledExactlyOnceWith("session.restoreFromCheckpoint", { sessionId: "team-session", turnId: "turn", paths });
  const sheet = renderToStaticMarkup(createElement(RewindResultSheet, { result, onClose: vi.fn() }));
  expect(sheet).toContain('aria-label="Files restored"');
  expect(sheet).toContain("Terret restored these files from its Git checkpoints.");
  expect(sheet.match(/<li>.*?<\/li>/g)).toEqual(["<li>b.txt</li>"]);
});

it.each<[Omit<RewindResult, "ok">, string]>([
  [{ conversation: true }, "Conversation rewound"],
  [{ conversation: false, files: restored }, "Files restored"],
  [{ conversation: true, files: restored }, "Conversation rewound and files restored"],
  [{ conversation: false, files: failed }, "File restore failed"],
  [{ conversation: true, files: failed }, "Conversation rewound, file restore failed"],
  [{ conversation: false, conversationError: "Unavailable", files: restored }, "Files restored, conversation rewind failed"],
  [{ conversation: false, conversationError: "Unavailable", files: failed }, "Rewind failed"],
  [{ conversation: true, conversationError: "Could not remove the discarded checkpoints." }, "Conversation rewound, checkpoint cleanup failed"],
])("titles the rewind outcome %#", (result, title) => {
  expect(rewindResultTitle({ ok: true, ...result })).toBe(title);
});

it("confirms a file restore separately when the title reports a checkpoint cleanup failure", () => {
  const conversationError = "Could not remove the discarded checkpoints.";
  const sheet = renderSheet({ ...request, status: "done", result: { ok: true, conversation: true, conversationError, files: restored } });
  expect(sheet).toContain(">Conversation rewound, checkpoint cleanup failed</span>");
  expect(sheet).toContain(conversationError);
  expect(sheet).toContain("The CLI restored these files.");
  expect(sheet).toContain("<li>one.txt</li>");
});

it("keeps the pending choices and the finished result with the session that requested them", () => {
  let sessions = updateRewinds({}, { sessionId: "one", request });
  const render = (id: string) => renderSheet(sessions[id]!);
  expect(render("one")).toContain("Restore files from before this turn?");
  expect(render("one")).toContain(">Restore files</button>");
  sessions = updateRewinds(sessions, { sessionId: "one", request: { ...request, status: "working" } });
  sessions = updateRewinds(sessions, { sessionId: "two", request: { ...request, turnId: "other" } });
  expect(render("two")).toContain("Restore files from before this turn?");
  expect(render("one")).toContain("Working…");
  sessions = updateRewinds(sessions, { sessionId: "one", request: { ...request, status: "done", result: { ok: true, conversation: false, files: restored } } });
  sessions = updateRewinds(sessions, { sessionId: "two", request: null });
  const sheet = render("one");
  expect(sheet).toContain('aria-label="Files restored"');
  expect(sheet).toContain("<li>one.txt</li>");
  expect(sheet).toContain("The CLI restored these files.");
  expect(sheet).toMatch(/class="sheet-actions"><button[^>]*>Done<\/button>/);
  expect(sheet).not.toContain("Rewind to this prompt?");
  expect(sessions.two).toBeUndefined();
});
