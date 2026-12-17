import { expect, it } from "vitest";
import { Turn, fileChange } from "../src/events.ts";
import { Permissions } from "../src/permissions.ts";

it.each(["allow", "deny", "cancel", "only-once"])("returns the offered option %s verbatim", async optionId => {
  let id = "";
  const permissions = new Permissions(event => {
    if (event.type === "request.opened") id = event.request.id;
  });
  const turn = new Turn(() => {}, { diff: fileChange, tool: (_, item) => item });
  const result = permissions.request(turn, {
    sessionId: "session", toolCall: { toolCallId: "call" },
    options: [{ optionId, name: "Choose", kind: "allow_once" }],
  }, new AbortController().signal);
  permissions.respond(id, { kind: "approval_choice", id: optionId });
  expect(await result).toEqual({ outcome: { outcome: "selected", optionId } });
});
