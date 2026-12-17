import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SessionView } from "@terret/protocol";
import { describe, expect, it, vi } from "vitest";
import { ChildHistory, ChildItem } from "../src/renderer/transcript/ChildHistory.tsx";

const child: NonNullable<SessionView["children"]>[number] = {
  id: "thread", kind: "thread", title: "Inspect changes", parentId: "root", parentItemId: "spawn",
  parentTurnId: "turn", rootTurnId: "turn", status: "in_progress", forkId: "thread", stopId: "child-turn",
  agentRole: "explorer", agentNickname: "Maple", progress: "Inspecting changes",
  items: [
    { id: "msg", kind: "assistant_message", turnId: "child-turn", text: "Opening the file", status: "completed", startedAt: null, completedAt: null },
    { id: "file", kind: "tool", tool: "read", name: "Read", title: "one.ts", turnId: "child-turn", status: "completed", startedAt: null,
      completedAt: null, changes: [], durationMs: null, exitCode: null, output: "content" },
  ],
};

describe("child transcript rows", () => {
  it("makes a spawn with no tool output expandable and shows child status while collapsed", () => {
    const html = renderToStaticMarkup(createElement(ChildItem, { actions: {}, all: [child], work: [child],
      item: { id: "spawn", kind: "tool", tool: "subagent", name: "spawnAgent", title: "Inspect changes", turnId: "turn",
        status: "completed", startedAt: null, completedAt: null, changes: [], durationMs: null, exitCode: null, output: null } }));
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("Running");
    expect(html).not.toContain("disabled");
    expect(html).not.toContain("Opening the file");
  });

  it("shows native identity, progress, messages and the shared tool row inside the expanded history", () => {
    const actions = { stopChild: vi.fn(), forkChild: vi.fn() };
    const render = (work: typeof child) => renderToStaticMarkup(createElement(ChildHistory, { child: work, actions }));
    const html = render(child);
    for (const text of ["Maple", "explorer", "Inspecting changes", "Opening the file", "one.ts", "item-tool", ">Stop<", ">Fork<"])
      expect(html).toContain(text);
    expect(render({ ...child, detached: true, stopId: undefined })).toContain("Last reported running");
    const terminal = render({ ...child, kind: "terminal", forkId: undefined, stopId: undefined });
    expect(terminal).not.toContain(">Fork<");
    expect(terminal).not.toContain(">Stop<");
  });
});
