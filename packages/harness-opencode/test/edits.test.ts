import { expect, test } from "vitest";
import { history, toolItem } from "../src/history.ts";
import { Turn } from "../src/events.ts";
import { editChanges } from "../src/edits.ts";

test("recognizes OpenCode patch calls as edits", () => {
  expect(toolItem("message", "call", "patch", "turn", 0).tool).toBe("edit");
  expect(editChanges({ patchText: "*** Begin Patch\n*** Update File: a\n@@\n-old\n+new\n*** Delete File: b\n*** End Patch" }))
    .toMatchObject([{ path: "a", kind: "update", diff: "-old\n+new\n" }, { path: "b", kind: "delete" }]);
  expect(editChanges({ filePath: "a", oldString: "old\n", newString: "new\n" }))
    .toMatchObject([{ path: "a", diff: expect.stringContaining("-old\n+new\n") }]);
  expect(editChanges({}, { filepath: "a", diff: "native" })).toMatchObject([{ path: "a", diff: "native" }]);
});

test.each([["The user declined this tool call", "declined"], ["Timed out", "failed"]])(
  "reports %s consistently in the stream and history", (message, status) => {
    const error = { type: "aborted", message };
    const turn = new Turn("u", () => {});
    const item = toolItem("a", "t", "patch", "u", 1);
    turn.publish(item);
    turn.consume({ type: "session.tool.failed", id: "e", created: 2, durable: { aggregateID: "s", seq: 1, version: 2 },
      data: { assistantMessageID: "a", id: "t", sessionID: "s", error, executed: false } });
    expect(turn.items.get(item.id)?.status).toBe(status);
    const snapshot = history([
      { type: "user", id: "u", time: { created: 0 }, text: "edit" },
      { type: "assistant", id: "a", time: { created: 1 }, agent: "build", model: { providerID: "p", id: "m" },
        content: [{ type: "tool", id: "t", name: "patch", time: { created: 1, completed: 2 },
          state: { status: "error", input: {}, error } }] },
    ]);
    expect(snapshot.items.at(-1)).toMatchObject({ id: item.id, status });
  });
