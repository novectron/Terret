import { testToolHost } from "./tool-host.ts";
import { renderToolResult, teamTools, type TeamToolName } from "@terret/acf-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createKernel, type Kernel } from "../src/index.ts";

describe("host tool dispatch", () => {
  let kernel: Kernel;
  beforeEach(() => {
    let seq = 0;
    kernel = createKernel({ file: ":memory:", clock: () => 1, ids: () => `id-${++seq}` });
    for (const id of ["mira", "theo"]) expect(kernel.dispatch({ actor: { kind: "user" }, op: "participants.add",
      args: { id, displayName: id, userName: "User" } }).ok).toBe(true);
  });
  afterEach(() => kernel.close());

  it("dispatches every advertised tool to its registered operation once as the bound agent", () => {
    const dispatch = vi.fn(kernel.dispatch);
    const host = testToolHost({ dispatch });
    const task = kernel.dispatch({ actor: { kind: "user" }, op: "raise", args: { kind: "new_task",
      body: { title: "Parser", acceptanceCriteria: ["Parses"] } } });
    if (!task.ok) throw new Error(task.error.message);
    const taskId = (task.value as { tasks: string[] }).tasks[0]!;
    const target = { kind: "task", id: taskId };
    expect(host.callTool("mira", "claim", target)).toMatchObject({ isError: true, content: expect.stringContaining("They are now marked read, so retry the call") });
    expect(host.callTool("mira", "claim", target).isError).toBe(false);
    const claimJoin = () => kernel.dispatch({ actor: { kind: "agent", id: "theo" }, op: "claim", args: target });
    expect(claimJoin()).toMatchObject({ error: { code: "unread_items" } });
    const join = claimJoin();
    if (!join.ok) throw new Error(join.error.message);
    const { id } = join.value as { id: string };
    const propose = () => testToolHost(kernel).callTool("theo", "raise", { kind: "goal", body: { text: "Improve the parser" } });
    const first = propose();
    const goal = JSON.parse((first.isError ? propose() : first).content) as { id: string };
    dispatch.mockClear();
    const cases: [TeamToolName, Record<string, unknown>, string][] = [
      ["send_message", { text: "Hello" }, "messages.send"],
      ["read", { kind: "thread", thread: "general" }, "messages.read"],
      ["read", { kind: "threads" }, "threads.list"],
      ["my_status", {}, "my_status"],
      ["set_attention", { thread: "general", follow: true }, "set_attention"],
      ["create_thread", { name: "design", members: ["theo"] }, "threads.create"],
      ["read", { kind: "decision", id }, "decisions.get"],
      ["vote", { decision: id, answer: "yes" }, "vote"],
      ["escalate", { id: goal.id }, "escalate"],
      ["claim", { kind: "task", id: taskId }, "claim"],
      ["submit", { kind: "task", id: taskId, text: "Parses." }, "submit"],
      ["release", { kind: "task", id: taskId }, "release"],
      ["raise", { kind: "plan", body: { tasks: [{ title: "Review", acceptanceCriteria: ["Checked"] }] } }, "raise"],
    ];
    expect(new Set(cases.map(([name]) => name))).toEqual(new Set(teamTools.map(tool => tool.name)));
    for (const [name, args, op] of cases) {
      const key = `key-${op}`;
      const invoke = () => {
        dispatch.mockClear();
        const result = host.callTool("mira", name, args, { key, turnThreads: ["general"] });
        expect(dispatch).toHaveBeenCalledExactlyOnceWith({ actor: { kind: "agent", id: "mira" }, op, args: expect.any(Object), key });
        return result;
      };
      const first = invoke();
      const result = first.isError && first.content.startsWith("unread_items:") ? invoke() : first;
      expect(result.isError, result.content).toBe(false);
      expect(result.content).not.toContain("\nnext: ");
    }
  });

  it("preserves the host's authority over identity, replay keys and implicit threads", () => {
    const host = testToolHost(kernel);
    const post = (args: object) => host.callTool("mira", "send_message", args);
    expect(post({ text: "Forged", actor: { kind: "user" } }).isError).toBe(true);
    expect(post({ text: "Forged", key: "reuse", context: { turnThreads: ["general"] } }).isError).toBe(true);
    expect(post({ text: "No starting items" })).toMatchObject({ isError: true, content: expect.stringMatching(/thread_required:.*set thread to "general"/) });
    expect(kernel.drainOutbox()).toEqual([]);
    expect(host.userAction({ type: "raise", kind: "role", body: { agent: "mira", role: "Reviewer" } })).toMatchObject({ ok: true, value: { state: "approved" } });
    for (const [agent, role] of [["mira", "Reviewer"], ["theo", "Contributor"]] as const) {
      const status = host.callTool(agent, "my_status", {});
      expect(JSON.parse(status.content.split("\n")[0]!)).toMatchObject({ role });
    }
  });

  it("reports the named candidate when a threadless notice prevents implicit routing", () => {
    const host = testToolHost(kernel);
    const reply = (args: object) => host.callTool("mira", "send_message", args, { turnThreads: ["dm-theo"], threadlessStart: true });
    expect(reply({ text: "Reply" })).toMatchObject({ isError: true, content: expect.stringContaining("Candidate threads: #dm-theo.") });
    expect(reply({ text: "Reply", thread: "dm-theo" }).isError).toBe(false);
  });

  it("rechecks decision state and membership on a repeated keyed read", () => {
    const host = testToolHost(kernel);
    const plan = host.userAction({ type: "raise", kind: "plan", body: { tasks: [{ title: "Check the release", acceptanceCriteria: ["Verified"] }] } });
    if (!plan.ok) throw new Error(plan.error.message);
    const { id } = plan.value as { id: string };
    const read = () => host.callTool("mira", "read", { kind: "decision", id }, { key: "read-plan" });
    expect(read().content).toContain('"state":"open"');
    expect(host.userAction({ type: "rule", id, approve: true }).ok).toBe(true);
    expect(read().content).toContain('"state":"approved"');
    expect(kernel.dispatch({ actor: { kind: "user" }, op: "participants.remove", args: { id: "mira" } }).ok).toBe(true);
    expect(read()).toMatchObject({ isError: true, content: expect.stringContaining("not_member") });
  });

  it("names the kernel's guide topic for a refused operation and the team guide for an unknown tool", () => {
    const host = testToolHost(kernel);
    expect(host.callTool("mira", "vote", { decision: "missing", answer: "yes" })).toEqual({
      isError: true, content: "not_found: There is no vote for that decision.",
    });
    expect(host.callTool("mira", "unknown", {})).toMatchObject({
      isError: true, content: expect.stringContaining("unknown_tool"),
    });
  });
});

describe("tool result text", () => {
  it("renders a compact JSON value", () => {
    expect(renderToolResult({ ok: true, value: [{ text: "a\nb" }, false] })).toEqual({
      content: '[{"text":"a\\nb"},false]', isError: false,
    });
    expect(renderToolResult({ ok: true, value: "Ready." })).toEqual({ content: "Ready.", isError: false });
    expect(renderToolResult({ ok: true, value: null })).toEqual({ content: "null", isError: false });
  });

  it("renders a refusal as its code and message", () => {
    expect(renderToolResult({ ok: false, error: { code: "unavailable", message: "Try later." } })).toEqual({
      content: "unavailable: Try later.", isError: true,
    });
  });
});
