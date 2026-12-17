import { ClaudeHarness } from "../../../packages/harness-claude/src/harness.ts";
import { todosFrom, toolItem } from "../../../packages/harness-claude/src/mapping.ts";
import { applySessionEvent, emptyView, Item, SessionView, type SessionEvent } from "@terret/protocol";
import { mapItem } from "../../../packages/harness-codex/src/mapping.ts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it } from "vitest";
import { setOpen, useTranscriptState } from "../src/renderer/state/transcript-state.ts";
import { TranscriptActionsContext, turnBoundaries } from "../src/renderer/transcript/actions.ts";
import { formatDuration } from "../src/renderer/ui/format-duration.ts";
import { activityLabel, callsInStartOrder, countsLabel, finishedLabel, turnDuration } from "../src/renderer/transcript/labels.ts";
import { buildRows, visibleRows, type Row } from "../src/renderer/transcript/model.ts";
import { Transcript } from "../src/renderer/transcript/Transcript.tsx";
import { ChildItem } from "../src/renderer/transcript/ChildHistory.tsx";

const settings = { mode: "ask", model: null, effort: null, planMode: false } as const;
const text = (text: string) => [{ type: "text", text }];
const item = (id: string, fields: object, turnId = "turn") =>
  Item.parse({ id, turnId, status: "completed", startedAt: 1000, completedAt: 5000, ...fields });
const prompt = (id: string, turnId?: string) => item(id, { kind: "user_message", input: text(id) }, turnId);
const answer = (id: string, turnId?: string, finalAnswer?: boolean) => item(id, { kind: "assistant_message", text: id, finalAnswer }, turnId);
const thought = (id: string, turnId?: string) => item(id, { kind: "reasoning", text: id }, turnId);
const call = (id: string, turnId?: string, fields = {}) =>
  item(id, { kind: "tool", name: "Bash", tool: "shell", title: id, output: "Output", ...fields }, turnId) as Extract<Item, { kind: "tool" }>;
const rows = (view: SessionView) => buildRows({ view, boundaries: turnBoundaries(view.items, view.activeTurnId), roots: view.children });
const names = (result: Row[]) => result.map(row => row.kind === "item" ? row.item.id : row.kind === "group" ? row.calls.map(c => c.id).join("+") : row.kind);
const show = (view: SessionView, transcriptId = "fixture") =>
  renderToStaticMarkup(createElement(Transcript, { view, transcriptId, sessionId: transcriptId }));
/** Tool rows open their detail on click; static renders open it through the chat's stored choice. */
const opened = (id: string, node: Parameters<typeof renderToStaticMarkup>[0]) => {
  setOpen("", "item:" + id, true);
  return renderToStaticMarkup(node);
};
afterEach(() => { useTranscriptState.setState({ chats: {} }); });

const compound = "dir; Start-Sleep -Seconds 4; Get-Date; Start-Sleep -Seconds 4; git --version";
it.each(["in_progress", "completed"])("folds background work with its turn once it settles (%s)", status => {
  const command = "Start-Sleep -Seconds 4";
  const notice = item("done", { kind: "notice", level: "info", text: "Background task completed: pause", turnDetail: true });
  const view = SessionView.parse({ ...emptyView(settings), items: [prompt("start"), call(command), answer("Finished"),
    ...(status === "completed" ? [notice] : [])], children: [{ id: "bg", kind: "task", title: "Pause",
    backgrounded: true, parentId: "root", parentItemId: command, parentTurnId: "turn", rootTurnId: "turn", status, items: [] }] });
  const html = renderToStaticMarkup(createElement(TranscriptActionsContext.Provider, { value: { fork() {} } },
    createElement(Transcript, { view, transcriptId: "background" })));
  expect(html).toContain("Finished");
  expect(html).toContain("Fork from here");
  expect(html.includes(command)).toBe(status === "in_progress");
  expect(html).not.toContain("Background task completed");
});

function commandView(running: boolean) {
  const command = mapItem({
    type: "commandExecution", id: "cmd", command: `powershell.exe -Command '${compound}'`, cwd: "C:/fixture",
    source: "unifiedExecStartup", processId: "6974", pluginId: null, scriptPath: null,
    commandActions: running ? [] : [{ type: "unknown", command: compound }],
    status: running ? "inProgress" : "completed", aggregatedOutput: running ? null : "git version 2",
    exitCode: running ? null : 0, durationMs: running ? null : 8000,
  }, "turn", running ? "in_progress" : "completed")!;
  return SessionView.parse({ ...emptyView(settings), activeTurnId: running ? "turn" : null,
    items: [prompt("start"), answer("Checking versions", "turn", false), command],
    children: [{ id: "terminal", kind: "terminal", title: compound.replaceAll(";", ""), processId: "6974",
      parentItemId: "cmd", parentTurnId: "turn", rootTurnId: "turn", parentId: "thread",
      status: command.status, stopId: running ? "6974" : undefined, items: [] }],
  });
}

it("shows a live Codex command once, says so in the live row, and lets its terminal stop", () => {
  const view = commandView(true);
  const html = show(view);
  expect(html).toContain("Checking versions");
  expect(html).toMatch(/class="live-activity"[^>]*>Running dir;/);
  expect(html.match(/class="item-tool"/g)).toHaveLength(1);
  const row = opened("cmd", createElement(ChildItem, { item: view.items[2]!, work: view.children,
    actions: { stopChild: async () => {} }, harness: "codex" }));
  expect(row).toContain(">Running</span>");
  expect(row).not.toContain("commandExecution");
  expect(row).toContain(">Stop</button>");
});

it("shows the native compound command once in the completed row", () => {
  const view = commandView(false);
  const html = opened("cmd", createElement(ChildItem, { item: view.items[2]!, work: view.children, actions: {}, harness: "codex" }));
  const visible = html.replace(/<[^>]+>/g, "");
  expect(visible.split(compound)).toHaveLength(2);
  expect(visible).not.toContain(compound.replaceAll(";", ""));
  expect(visible).toContain("Ran" + compound);
  expect(visible).toContain("git version 2");
});

it("folds each finished turn of the 168-item fixture to its prompt, a count line and its answer", () => {
  const items = Array.from({ length: 24 }, (_, index) => {
    const turn = String(index);
    return [prompt(turn + "-prompt", turn), thought(turn + "-think", turn), call(turn + "-read1", turn),
      thought(turn + "-think2", turn), call(turn + "-read2", turn), call(turn + "-read3", turn), answer(turn + "-answer", turn)];
  }).flat();
  expect(items).toHaveLength(168);
  const html = show({ ...emptyView(settings), items });
  expect(html.match(/role="listitem"/g)).toHaveLength(72);
  expect(html).toContain('data-key="item:23-answer"');
  expect(html.match(/class="work-toggle"[^>]*aria-expanded="false"/g)).toHaveLength(24);
  expect(html.match(/Worked · 5 steps/g)).toHaveLength(24);
  expect(html.match(/Ran 3 commands/g)).toHaveLength(24);
  expect(show({ ...emptyView(settings), items: [prompt("one"), answer("two")] })).not.toContain("Worked");
});

it.each(["completed", "in_progress"] as const)("renders a native Codex shell turn with a %s terminal record", status => {
  const turnId = "turn";
  const agent = (id: string, phase: "commentary" | "final_answer", text: string) =>
    mapItem({ type: "agentMessage", id, phase, text, moderation: null, memoryCitation: null, delivery: null, questions: null },
      turnId, "completed")!;
  const commentary = agent("commentary", "commentary", "I'll list the files in the current folder.");
  const final = agent("final", "final_answer", "Found alpha.txt.");
  const command = "Get-ChildItem -File -Force -Name";
  const shell = mapItem({
    type: "commandExecution", id: "shell", command, cwd: "C:/fixture", source: "unifiedExecStartup", status: "completed",
    processId: "6974", pluginId: null, scriptPath: null, commandActions: [{ type: "unknown", command }],
    aggregatedOutput: "alpha.txt\r\n", exitCode: 0, durationMs: 215,
  }, turnId, "completed")!;
  const view = SessionView.parse({ ...emptyView(settings),
    items: [prompt("opening"), commentary, shell, final],
    children: [{
      id: "terminal", kind: "terminal", title: command, processId: "6974", parentId: "thread", parentItemId: shell.id,
      parentTurnId: turnId, rootTurnId: turnId, status, stopId: status === "in_progress" ? "6974" : undefined, items: [],
    }],
    turnCompletions: { [turnId]: { outcome: "completed", durationMs: 8000 } },
  });
  const html = renderToStaticMarkup(createElement(TranscriptActionsContext.Provider, { value: { fork() {} } },
    createElement(Transcript, { view, harness: "codex", transcriptId: "codex-shell", sessionId: "codex-shell" })));
  expect(html).toContain("Worked for 8s");
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain("Found alpha.txt.");
  expect(html).not.toContain("I'll list");
  expect(html.includes(command)).toBe(status === "in_progress");
  expect(html).toContain("Fork from here");
});

it("keeps prompts, the answer and everything the user must read visible, and groups only adjacent steps", () => {
  const items = [prompt("opening"), call("one"), call("two", undefined, { status: "failed", exitCode: 1 }),
    answer("narration", undefined, false), call("read", undefined, { tool: "read" }), answer("final", undefined, true),
    prompt("steer"), call("more-work"), call("child"), call("end-actions"),
    item("error", { kind: "error", message: "Error" }),
    item("warning", { kind: "notice", level: "warning", text: "Warning" }),
    item("plan", { kind: "plan", text: "Plan" }),
    item("question", { kind: "question", delivery: "open", questions: [] }),
    item("compaction", { kind: "compaction" })];
  const result = rows({ ...emptyView(settings), items });
  expect(names(result)).toEqual(["opening", "work", "one+two", "narration", "read", "final", "steer", "more-work+child+end-actions",
    "error", "warning", "plan", "question", "compaction"]);
  expect(result.flatMap(row => "under" in row && row.under ? [names([row])[0]] : []))
    .toEqual(["one+two", "narration", "read", "more-work+child+end-actions"]);
  expect(result.find(row => row.kind === "item" && row.item.id === "steer")).toMatchObject({ steer: true });
  expect(names(visibleRows(result, () => undefined))).toEqual(["opening", "work", "final", "steer", "error", "warning", "plan", "question", "compaction"]);
  expect(countsLabel([items[1]!, items[2]!, call("a", undefined, { tool: "read" }), call("b", undefined, { tool: "read" }), call("c", undefined, { tool: "read" })]))
    .toBe("Ran 2 commands and read 3 files, 1 failed");
  expect(turnBoundaries(items, null).replies.get("turn")).toBe("final");
});

it("keeps a running turn open with its prose visible, and ends it with one live row", () => {
  const items = [prompt("opening"), answer("progress"), call("shell", undefined, { name: "Your shell", turnId: null }), thought("thought"),
    call("first"), call("second", undefined, { status: "in_progress", completedAt: null, title: "npm test" })];
  const view = { ...emptyView(settings), items, activeTurnId: "turn", status: "working" as const };
  const result = rows(view);
  expect(names(result)).toEqual(["opening", "progress", "shell", "thought+first+second", "live"]);
  expect(result.some(row => row.kind === "work")).toBe(false);
  expect(result.at(-1)).toMatchObject({ kind: "live", activity: "Running npm test", since: 1000 });
  expect(names(visibleRows(result, () => undefined))).toEqual(names(result));
  expect(activityLabel(items, [{ id: "r", kind: "command", turnId: "turn", itemId: null, command: "x", cwd: null, reason: null,
    defaultToNo: false, choices: [] }])).toBe("Waiting for your approval");
  expect(activityLabel([...items.slice(0, -1), { ...thought("live"), status: "in_progress" }], [])).toBe("Thinking");
});

it("keeps outcome and duration through the snapshot schema and keeps failed turns itemized", () => {
  const items = [prompt("opening"), call("work"), answer("last")];
  const active = { ...emptyView(settings), activeTurnId: "turn", status: "working" as const, items };
  const event: SessionEvent = { type: "turn.completed", turnId: "turn", outcome: "failed", error: "Tool failed", durationMs: 12000 };
  const view = SessionView.parse(applySessionEvent(active, event));
  expect(view.activeTurnId).toBeNull();
  expect(view.items.at(-1)?.kind).toBe("error");
  const html = show(view);
  expect(html).toContain("Failed after 12s");
  expect(html).toMatch(/class="work-toggle"[^>]*aria-expanded="true"/);
  expect(finishedLabel("interrupted", turnDuration(view.items, { outcome: "interrupted", durationMs: null }), 1)).toBe("Stopped after 4s");
  expect(finishedLabel(undefined, turnDuration(view.items), 1)).toBe("Worked · 1 step");
  expect(turnDuration([call("incomplete", undefined, { completedAt: null })], { outcome: "failed", durationMs: null })).toBeUndefined();
  expect([400, 45_000, 130_000, 120_000, 3_900_000, 7_200_000].map(formatDuration)).toEqual(["<1s", "45s", "2m 10s", "2m", "1h 5m", "2h"]);
});

it("keeps explicit open choices per chat over a turn's default", () => {
  const view = SessionView.parse({ ...emptyView(settings), items: [prompt("opening"), call("one"), call("two"), answer("last")] });
  expect(show(view, "chat-a")).not.toContain('data-key="group:one"');
  setOpen("chat-a", "work:turn", true);
  expect(show(view, "chat-a")).toContain('data-key="group:one"');
  expect(show(view, "chat-b")).not.toContain('data-key="group:one"');
  setOpen("chat-a", "group:one", true);
  expect(show(view, "chat-a")).toContain('data-item-id="two"');
});

it.each(["claude", "codex"])("groups native %s reads and reasoning, names targets and counts separate outcomes", harness => {
  const root = "C:/Atlas";
  const tool = (kind: "read" | "edit" | "shell", value: string) => {
    if (harness === "claude") return toolItem(value, "turn", { read: "Read", edit: "Edit", shell: "Bash" }[kind],
      kind === "shell" ? { command: value } : { file_path: root + "/" + value }, 1);
    const file = kind === "edit";
    const raw = file ? { type: "fileChange", changes: [{ path: root + "/" + value, kind: { type: "add" }, diff: "+line" }] } :
      { type: "commandExecution", cwd: root, command: kind === "read" ? "cat " + value : value,
        commandActions: kind === "read" ? [{ type: "read", path: root + "/" + value, name: value, command: "cat " + value }] : [] };
    return mapItem({ ...raw, id: value, status: "completed" } as Parameters<typeof mapItem>[0], "turn", "completed") as ReturnType<typeof call>;
  };
  const a = tool("read", "src/index.ts"), b = tool("read", "src/app.ts"), edit = { ...tool("edit", "src/app.ts"), status: "completed" as const },
    other = { ...tool("edit", "main.ts"), status: "completed" as const };
  const command = tool("shell", "npm test"), reasoning = thought("review") as Extract<Item, { kind: "reasoning" }>;
  expect(rows({ ...emptyView(settings), items: [a, reasoning, b, answer("done")] }).filter(r => r.kind === "group"))
    .toMatchObject([{ calls: [a, reasoning, b] }]);
  expect(countsLabel([reasoning])).toBe("Thought");
  expect(countsLabel([a], false, root)).toBe("Read src/index.ts");
  expect(countsLabel([edit, other], false, root)).toBe("Edited 2 files");
  expect(countsLabel([command])).toBe("Ran 1 command");
  expect(countsLabel([tool("shell", "git status")], true)).toBe("Running 1 command");
  const outcomes = ["failed", "declined", "interrupted"] as const;
  const commands = outcomes.map(status => ({ ...command, status }));
  expect(countsLabel([a, ...commands, edit, other], false, root)).toBe("Edited 2 files, ran 3 commands, and read 1 file, 1 failed, 1 declined, 1 stopped");
  for (const [i, c] of commands.entries()) expect(renderToStaticMarkup(createElement(ChildItem, { item: c, actions: {}, harness })))
    .toContain(">" + ["Failed", "Declined", "Stopped"][i] + "<");
});

it("orders replayed Codex commands by native start and keeps untimed details in place", () => {
  // The Dec 4 hands-on rollout submitted echo and git together. Git actually started first.
  const git = call("git --version", "turn", { startedAt: 1796402899908, completedAt: 1796402899991 });
  const echo = call("echo hello", "turn", { startedAt: 1796402900018, completedAt: 1796402900282 });
  const grouped = (items: Item[]) => {
    const group = rows({ ...emptyView(settings), items: [...items, answer("done")] }).find(row => row.kind === "group")!;
    return callsInStartOrder(group.kind === "group" ? group.calls : []).map(item => item.id);
  };
  expect(grouped([git, echo])).toEqual(["git --version", "echo hello"]);
  expect(grouped([echo, { ...git, completedAt: echo.completedAt! + 1 }])).toEqual(["git --version", "echo hello"]);
  expect(grouped([echo, thought("why"), git])).toEqual(["git --version", "why", "echo hello"]);
});

it("reopens a collapsed MCP call with opaque action arguments", () => {
  const raw = { type: "mcpToolCall", id: "mcp", server: "example", tool: "batch", status: "completed",
    arguments: { actions: [null] }, result: null, error: null, durationMs: 1 };
  const mapped = mapItem(raw as Parameters<typeof mapItem>[0], "turn", "completed")!;
  const view = SessionView.parse({ ...emptyView(settings), items: [prompt("start"), mapped, answer("done")] });
  expect(countsLabel([view.items[1]!])).toBe("Used 1 connected tool");
  expect(show(view)).toContain("done");
});

it("orders native read commands by start when the second read finishes first", () => {
  const read = (id: string, startedAtMs: number) => mapItem({ type: "commandExecution", id, startedAtMs,
    command: "cat " + id, commandActions: [{ type: "read", command: "cat " + id, path: id, name: id }] } as Parameters<typeof mapItem>[0], "turn", "completed") as ReturnType<typeof call>;
  expect(callsInStartOrder([read("second", 2), read("first", 1)]).map(i => i.id)).toEqual(["first", "second"]);
});

it("renders the Claude command once with its other arguments and identifies native PowerShell", () => {
  const command = "printf hello";
  const row = toolItem("cmd", "turn", "Bash", { command, timeout: 1500 }, 1);
  const html = opened("cmd", createElement(ChildItem, { item: row, actions: {}, harness: "claude" }));
  expect(html.split(">" + command + "<")).toHaveLength(2);
  expect(html).toContain("1500");
  expect(html).not.toContain("&quot;command&quot;");
  expect(commandView(false).items[2]).toMatchObject({ command: { text: compound, language: "powershell" } });
});

it("folds an imported completed background Agent after native child reconstruction", async () => {
  const harness = new ClaudeHarness({ log() {} }, {
    listSubagents: async () => ["child"], getSubagentMessages: async () => [{
      type: "assistant", uuid: "response", session_id: "saved", parent_tool_use_id: "agent", parent_agent_id: null,
      message: { content: [{ type: "text", text: "Child reply" }] },
    }],
  });
  const row = { ...toolItem("agent", "turn", "Agent", { description: "Background review", run_in_background: true }, 1), status: "completed" as const };
  const children = await harness.history.readChildren({ harness: "claude", nativeId: "saved", cwd: "C:/fixture" }, [row]);
  const html = show(SessionView.parse({ ...emptyView(settings), items: [prompt("start"), row, answer("done")], children }));
  expect(html).not.toContain("Background review");
  expect(children[0]?.backgrounded).toBe(true);
});

it.each([true, false])("reconstructs an imported background Agent without the argument (structured result: %s)", async structured => {
  const harness = new ClaudeHarness({ log() {} }, {
    getSessionMessages: async () => [
      { type: "assistant", uuid: "call", parent_tool_use_id: null, message: { content: [
        { type: "tool_use", id: "agent", name: "Agent", input: { description: "Background review" } },
      ] } },
      { type: "user", uuid: "receipt", parent_tool_use_id: null, ...(structured && { tool_use_result: { status: "async_launched", agentId: "child" } }),
        message: { content: [{ type: "tool_result", tool_use_id: "agent", content: structured ? "Launched" : [{ type: "text", text: "Async agent launched successfully. (This tool result is internal metadata)\nagentId: child" }] }] } },
    ],
    listSubagents: async () => ["child"], getSubagentMessages: async () => [{
      type: "assistant", uuid: "response", session_id: "saved", parent_tool_use_id: "agent", parent_agent_id: null,
      message: { content: [{ type: "text", text: "Child reply" }] },
    }],
  });
  const handle = { harness: "claude", nativeId: "saved", cwd: "C:/fixture" };
  const { items } = await harness.history.read(handle);
  const children = await harness.history.readChildren(handle, items.map(i => Item.parse(i)));
  expect(children[0]?.backgrounded).toBe(true);
});

it("titles a Claude command with the description Claude gave it and keeps the command in its details", () => {
  const described = { ...toolItem("bash", "turn", "Bash", { command: "rg -n scenario src", description: "Find where scenarios are declared" }, 1),
    status: "in_progress" as const };
  expect(described.summary).toBe("Find where scenarios are declared");
  expect(described.displayParameters).toBeUndefined();
  expect(described.input).toEqual({ command: "rg -n scenario src", description: "Find where scenarios are declared" });
  expect(activityLabel([prompt("opening"), described], [])).toBe("Find where scenarios are declared");
  setOpen("", "item:bash", true);
  const html = renderToStaticMarkup(createElement(ChildItem, { item: { ...described, status: "completed" } }));
  expect(html).toContain('<span class="tool-said">Find where scenarios are declared</span>');
  expect(html).toContain("Copy command");
  expect(html).toContain('<pre data-wrap="true"><code>rg -n scenario src</code></pre>');
  expect(html).not.toContain("Tool input");
  const agent = { ...toolItem("sub", "turn", "Agent", { description: "Audit helper", prompt: "Inspect modules" }, 1), status: "completed" as const };
  expect(agent.summary).toBeUndefined();
  expect(agent.displayParameters).toEqual({ prompt: "Inspect modules" });
  expect(agent.input).toEqual({ description: "Audit helper", prompt: "Inspect modules" });
});

it("shows the running turn's newest reasoning heading as its live activity", () => {
  const heading = { ...thought("plan"), text: "**Checking the site**\n\nFirst.\n\n**Finding today's featured article**\n\nThen." } as Extract<Item, { kind: "reasoning" }>;
  const search = call("search", undefined, { status: "in_progress", completedAt: null, tool: "web_search", title: "wikipedia featured article" });
  expect(activityLabel([prompt("opening"), heading, search], [])).toBe("Finding today's featured article");
  expect(activityLabel([prompt("opening"), { ...heading, status: "in_progress" }], [])).toBe("Finding today's featured article");
  expect(activityLabel([heading, prompt("next"), search], [])).toBe("Searching the web wikipedia featured article");
});

it("falls back to the active form of Claude's running task", () => {
  const list = { id: "todo-turn", turnId: "turn", kind: "todo" as const, status: "in_progress" as const, startedAt: 1, completedAt: null,
    explanation: null, entries: todosFrom({ todos: [{ content: "Run the tests", activeForm: "Running the tests", status: "in_progress" }] }) };
  const read = call("read", undefined, { status: "in_progress", completedAt: null, tool: "read", title: "a.ts" });
  expect(activityLabel([prompt("opening"), list, read], [])).toBe("Running the tests");
  expect(activityLabel([prompt("opening"), list, { ...thought("t"), text: "plain", status: "in_progress" }], [])).toBe("Running the tests");
});

it("uses the target instead of repeating the raw name of a categorized tool", () => {
  const read = call("read", "turn", { name: "read", tool: "read", status: "in_progress" });
  expect(activityLabel([read], [])).toBe("Reading");
  const row = (item: typeof read) => renderToStaticMarkup(createElement(ChildItem, { item }));
  expect(row(read)).not.toContain(">read<");
  const patch = call("patch", "turn", { name: "patch", tool: "edit", displayPaths: ["notes.md"] });
  expect(row(patch)).toContain(">notes.md<");
  expect(row(patch)).not.toContain(">patch<");
  expect(row(call("lookup", "turn", { name: "lookup", tool: "mcp" }))).toContain(">lookup<");
});

it("counts only completed edits and labels denied proposals without claiming a change", () => {
  const edit = call("patch", "turn", { name: "patch", tool: "edit", changes: [{ path: "notes.md", kind: "update", diff: "-a\n+b\n" }] });
  const pending = { ...edit, status: "in_progress" as const };
  const denied = { ...edit, status: "declined" as const };
  expect(countsLabel([pending])).toBe("Editing");
  expect(countsLabel([denied])).toBe("1 denied");
  expect(countsLabel([edit, denied])).toBe("Edited 1 file, 1 denied");
  expect(countsLabel([{ ...edit, status: "failed" }])).toBe("1 failed");
  const html = opened(edit.id, createElement(ChildItem, { item: denied }));
  expect(html).toContain(">Denied<");
  expect(html).not.toMatch(/Edited|Failed/);
});
