import { describe, expect, it } from "vitest";
import { decisionsGuideText, decisionKinds, mapToolCall, teamGuideText, teamTools } from "../src/index.ts";

describe("team tool definitions", () => {
  it("exports the team tool descriptors as JSON", () => {
    expect(teamTools.map(tool => tool.name)).toEqual([
      "send_message", "read", "my_status", "set_attention", "create_thread", "raise", "vote", "escalate", "claim", "release", "submit",
    ]);
    for (const tool of teamTools) {
      expect(JSON.parse(JSON.stringify(tool))).toStrictEqual(tool);
      expect(Object.keys(tool).sort()).toEqual(["description", "inputSchema", "name"]);
      expect(tool.description.length).toBeGreaterThan(0);
      expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
      for (const field of tool.inputSchema.required) expect(Object.hasOwn(tool.inputSchema.properties, field)).toBe(true);
    }
  });

  it("advertises the two switch_mode bodies and forwards either through raise", () => {
    const raise = teamTools.find(tool => tool.name === "raise")!;
    const bodyHelp = raise.inputSchema.properties.body!.description;
    for (const shape of ["goal: { text }", "finish: { answer }", "switch_mode: { scope:", "new_task: { title, acceptanceCriteria: string[]",
      "on: true starts Planning and false ends it", "A body takes only its listed fields."]) {
      expect(bodyHelp).toContain(shape);
    }
    expect(raise.inputSchema).toMatchObject({
      if: { properties: { kind: { const: "switch_mode" } } },
      then: { properties: { body: { oneOf: [
        { properties: { scope: { const: "team" }, on: { type: "boolean" } }, required: ["scope", "on"] },
        { properties: { scope: { const: "thread" }, thread: { type: "string" }, on: { type: "boolean" } }, required: ["scope", "thread", "on"] },
      ] } } },
    });
    for (const body of [{ scope: "team", on: false }, { scope: "thread", thread: "design", on: true }]) {
      const args = { kind: "switch_mode", body };
      expect(mapToolCall("raise", args)).toStrictEqual({ op: "raise", args });
    }
  });

  it("names the submit field for a summary and where review findings go", () => {
    const submit = teamTools.find(tool => tool.name === "submit")!;
    expect(submit.description).toContain("a summary in text");
    expect(submit.description).toContain("Put review findings in each criterion.");
    expect(submit.inputSchema.properties.text).toEqual({ type: "string", description: "Summary of the submitted work." });
  });

  it("explains when to raise each kind in the catalog and the decisions guide", () => {
    const raise = teamTools.find(tool => tool.name === "raise")!;
    for (const kind of decisionKinds) {
      expect(raise.description).toContain(`\n${kind}: `);
      expect(decisionsGuideText).toContain(`raise ${kind}`);
    }
    expect(teamGuideText({})).toContain("Claim, implement and submit");
    expect(teamGuideText({})).toContain("peer review and user approval");
    expect(teamGuideText({})).toContain("New items reach you by delivery, even mid-turn, so don't call it to check for news.");
    expect(teamTools.find(tool => tool.name === "my_status")!.description).toContain("so don't call this to check for news");
    expect(decisionsGuideText).toContain("When your proposal crossed one sent earlier, the earlier one stands");
  });

  it("translates message fields and takes the starting threads only from the caller", () => {
    const fields = { text: "Thanks.", needs_reply: false, refs: ["#3", "path:notes.txt"] };
    expect(mapToolCall("send_message", fields, ["general"])).toStrictEqual({ op: "messages.send", args: {
      text: "Thanks.", needsReply: false, refs: ["#3", "path:notes.txt"], context: { turnThreads: ["general"] },
    } });
    for (const field of ["context", "actor", "key", "turnThreads"]) {
      expect(mapToolCall("send_message", { ...fields, [field]: "forged" })).toMatchObject({ error: { code: "invalid_args" } });
    }
  });

  it("uses the read kind to choose a single operation and its arguments", () => {
    expect(mapToolCall("read", { kind: "thread", thread: "general", after: 4, limit: 2 }))
      .toStrictEqual({ op: "messages.read", args: { thread: "general", after: 4, limit: 2 } });
    expect(mapToolCall("read", { kind: "decision", id: "plan-1" })).toStrictEqual({ op: "decisions.get", args: { id: "plan-1" } });
    expect(mapToolCall("read", { kind: "threads" })).toStrictEqual({ op: "threads.list", args: {} });
    for (const args of [{}, { kind: "diff" }, { kind: "host.advance" }, null, [], 1]) {
      expect(mapToolCall("read", args)).toMatchObject({ error: { code: "invalid_args" } });
    }
  });

  it.each(["terret_guide", "decisions.rule", "__proto__", "toString"])(
    "keeps %s outside the callable tool catalog", name => {
      expect(mapToolCall(name, {})).toMatchObject({ error: { code: "unknown_tool" } });
    },
  );
});
