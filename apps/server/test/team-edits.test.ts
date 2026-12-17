import { basename, join } from "node:path";
import { expect, it, vi } from "vitest";
import { assistant, result, toolResult } from "../../../packages/harness-claude/test/fake-query.ts";
import { threadStartResponse, turn } from "../../../packages/harness-codex/test/fake-codex.ts";
import type { ThreadItem } from "../../../packages/harness-codex/src/generated/protocol.ts";
import { folder, setup } from "./fabric-fixture.ts";

it("records successful Claude child edits in the spawning turn, including late results, without publishing child items", async () => {
  const cwd = folder();
  const { member, deliver, sdk, repos, events } = setup(cwd);
  const id = await member();
  const { turnId } = await deliver(id, "delegate");
  const q = sdk.last();
  const tool = (id: string, name: string, input: object) => ({ type: "tool_use", id, name, input });
  const child = { parent_tool_use_id: "agent" };
  q.emit(assistant("spawn", [tool("agent", "Agent", {}), tool("top", "NotebookEdit", { notebook_path: "top.ipynb" })], { user_message_uuid: turnId }),
    toolResult("top", "saved"), assistant("nested", [
      { type: "text", text: "private child message" }, tool("e", "Edit", { file_path: "edit.ts" }),
      tool("w", "Write", { file_path: "write.ts" }), tool("n", "NotebookEdit", { notebook_path: "child.ipynb" }),
      tool("f", "Write", { file_path: "failed.ts" }), tool("s", "Bash", { command: "echo hi" }),
    ], child), toolResult("e", "saved", child), toolResult("w", "saved", child),
    toolResult("f", "", { ...child, message: { content: [{ type: "tool_result", tool_use_id: "f", is_error: true }] } }),
    toolResult("s", "hi", child), result());
  await vi.waitFor(() => expect(events.some(e => e.type === "turn.completed" && e.turnId === turnId)).toBe(true));
  await deliver(id, "next turn");
  q.emit(toolResult("n", "saved", child), assistant("late-child", [tool("late", "Edit", { file_path: "late.ts" })], child),
    toolResult("late", "saved", child));
  await vi.waitFor(() => expect(repos.checkpoints.editsInFolder(cwd, 0).map(e => [e.turnId, basename(e.path)]))
    .toEqual(["top.ipynb", "edit.ts", "write.ts", "child.ipynb", "late.ts"].map(path => [turnId, path])));
  const items = repos.items.listItems(id) as { id: string }[];
  expect(items.map(i => i.id)).toContain("agent");
  expect(items.find(i => i.id === "top")).toMatchObject({ changes: [{ path: "top.ipynb", kind: "update" }] });
  expect(JSON.stringify(items)).not.toMatch(/private child message|child\.ipynb|write\.ts|late\.ts/);
});

it("records only completed Codex file changes received from the parent's named receiver threads", async () => {
  const cwd = folder();
  const { member, deliver, rpc, repos } = setup(cwd);
  rpc.on("thread/start", () => ({ ...threadStartResponse(), cwd }));
  const id = await member("codex");
  const { turnId } = await deliver(id, "delegate");
  const threadId = "thr_1";
  rpc.notify("turn/started", { threadId, turn: turn(turnId!) });
  const collab: ThreadItem = { type: "collabAgentToolCall", id: "spawn", tool: "spawnAgent", status: "completed", senderThreadId: threadId,
    receiverThreadIds: ["owned"], prompt: null, model: null, reasoningEffort: null, agentsStates: {} };
  rpc.notify("item/started", { threadId, turnId, item: { ...collab, status: "inProgress", receiverThreadIds: [] } });
  rpc.notify("item/completed", { threadId: "unrelated", turnId: "other", item: { ...collab, id: "foreign", receiverThreadIds: ["foreign-child"] } });
  const item: ThreadItem = { type: "fileChange", id: "file", status: "completed", changes: [
    { path: "from.ts", kind: { type: "update", move_path: "to.ts" }, diff: "" },
  ] };
  for (const thread of ["owned", "foreign-child"]) rpc.notify("item/completed", { threadId: thread, turnId: "early", item: {
    ...item, id: "early", changes: [{ path: thread + ".txt", kind: { type: "add" }, diff: "" }],
  } });
  rpc.notify("item/completed", { threadId, turnId, item: collab });
  for (const thread of ["unrelated", "foreign-child", "owned", "owned"]) rpc.notify("item/completed", { threadId: thread, turnId: "child-turn", item });
  rpc.notify("item/completed", { threadId: "owned", turnId: "child-turn", item: { ...item, id: "failed", status: "failed" } });
  rpc.notify("item/completed", { threadId: "owned", turnId: "child-turn", item: { type: "agentMessage", id: "hidden", text: "private" } });
  rpc.notify("item/completed", { threadId, turnId, item: { ...item, id: "parent", changes: [{ path: "parent.ts", kind: { type: "add" }, diff: "" }] } });
  await vi.waitFor(() => expect(repos.checkpoints.editsInFolder(cwd, 0).map(e => [e.turnId, e.path]))
    .toEqual(["owned.txt", "from.ts", "to.ts", "parent.ts"].map(path => [turnId, join(cwd, path)])));
  expect(JSON.stringify(repos.items.listItems(id))).not.toMatch(/private|child-turn|from\.ts|foreign-child/);
});
