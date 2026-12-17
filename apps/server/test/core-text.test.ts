import { interrupt } from "../src/session-input.ts";
import { resume } from "../src/session-team.ts";
import * as rewind from "../src/session-rewind.ts";
import * as sessionOpsCreation from "../src/session-create.ts";
import * as sessionOpsTranscript from "../src/session-transcript.ts";
import * as sessionOpsRemoval from "../src/session-removal.ts";
import * as sessionOpsConfig from "../src/session-config.ts";
import * as sessionOpsInput from "../src/session-input.ts";
import * as sessionOpsHistoryActions from "../src/session-history-actions.ts";
import { join } from "node:path";
import type { UserInput } from "@terret/protocol";
import { describe, expect, it, vi } from "vitest";
import { assistant, result } from "../../../packages/harness-claude/test/fake-query.ts";
import { CORE_TEXT } from "../src/fabric/core-text.ts";
import { draft, folder, setup, text } from "./fabric-fixture.ts";

const instructions = { type: "text", text: `<terret_instructions>\n${CORE_TEXT}\n</terret_instructions>` } as const;

async function resumedClaude(member = false) {
  let enabled = false;
  const host = setup(folder(), ":memory:", () => enabled);
  const { sessions, project, sdk } = host;
  const id = member ? await host.member("claude", text("seed")) : (await sessionOpsCreation.create(sessions, project.id, "claude", draft, { input: text("seed") })).id;
  sessionOpsTranscript.subscribe(sessions, "test", id);
  const seed = sdk.last().inputs[0]!;
  host.finish(seed.uuid!);
  await ended(host, seed.uuid!);
  await sessionOpsRemoval.archive(sessions, id, true);
  enabled = true;
  await sessionOpsRemoval.archive(sessions, id, false);
  await sessionOpsConfig.mcpStatus(sessions, id);
  return { ...host, id, q: sdk.last(), enable: (value: boolean) => { enabled = value; } };
}

function ended(host: ReturnType<typeof setup>, turnId: string) {
  return vi.waitFor(() => expect(host.events).toContainEqual(expect.objectContaining({ type: "turn.completed", turnId })));
}

describe("Claude core text in the conversation", () => {
  it("remembers both a first-launch append and a completed private delivery across server restarts", async () => {
    const cwd = folder(), db = join(cwd, "store.sqlite");
    let enabled = true;
    const first = setup(cwd, db, () => enabled);
    const create = () => sessionOpsCreation.create(first.sessions, first.project.id, "claude", draft, { input: text("hello") });
    const fresh = await create();
    expect(first.sdk.last().options.systemPrompt).toMatchObject({ append: CORE_TEXT });
    expect(first.sdk.last().inputs[0]?.message.content).toEqual(text("hello"));
    enabled = false;
    const old = await create();
    expect(first.sdk.last().options.systemPrompt).not.toHaveProperty("append");
    expect(first.sdk.last().inputs[0]?.message.content).toEqual(text("hello"));
    await first.close();

    const second = setup(cwd, db);
    await sessionOpsInput.send(second.sessions, fresh.id, text("again"));
    expect(second.sdk.last().inputs[0]?.message.content).toEqual(text("again"));
    const input: UserInput = [...text("inspect"), { type: "file", path: "two words.ts" }];
    sessionOpsTranscript.subscribe(second.sessions, "test", old.id);
    const { turnId } = await sessionOpsInput.send(second.sessions, old.id, input);
    const q = second.sdk.last();
    expect(q.options).toMatchObject({ resume: old.nativeId, systemPrompt: { append: CORE_TEXT } });
    expect(q.inputs[0]?.message.content).toEqual([instructions, ...text('inspect @"two words.ts"')]);
    expect(q.inputs[0]).not.toHaveProperty("client_composed");
    second.finish(turnId!);
    await ended(second, turnId!);
    expect(second.repos.items.listItems(old.id)).toContainEqual(expect.objectContaining({ kind: "user_message", turnId, input }));
    await second.close();

    const third = setup(cwd, db);
    await sessionOpsInput.send(third.sessions, old.id, text("continue"));
    expect(third.sdk.last().inputs[0]?.message.content).toEqual(text("continue"));
    expect(JSON.stringify(sessionOpsTranscript.subscribe(third.sessions, "test", old.id).view.items)).not.toContain("terret_instructions");
  });

  it.each(["completed", "interrupted", "failed"])("checks the %s outcome before dispatching locally queued private input", async outcome => {
    const { sessions, id, q } = await resumedClaude();
    await sessionOpsInput.send(sessions, id, text("first"));
    expect(q.inputs[0]?.message.content).toEqual([instructions, ...text("first")]);
    if (outcome === "interrupted") await interrupt(sessions, id);
    expect(await sessionOpsInput.send(sessions, id, text("queued"))).toEqual({ turnId: null });
    q.emit(result({ is_error: outcome === "failed" }));
    await vi.waitFor(() => expect(q.inputs).toHaveLength(2));
    expect(q.inputs[1]?.message.content).toEqual(outcome === "completed" ? text("queued") : [instructions, ...text("queued")]);
    await sessionOpsInput.send(sessions, id, text("third"));
    q.emit(result());
    await vi.waitFor(() => expect(q.inputs[2]?.message.content).toEqual(text("third")));
  });

  it("defers private slash commands and skill prefixes, and never injects while the switch is off", async () => {
    const host = await resumedClaude();
    const { sessions, id, q } = host;
    async function send(input: UserInput, expected: UserInput) {
      const { turnId } = await sessionOpsInput.send(sessions, id, input);
      expect(q.inputs.at(-1)?.message.content).toEqual(expected);
      expect(q.inputs.at(-1)).not.toHaveProperty("client_composed");
      host.finish(turnId!);
      await ended(host, turnId!);
    }
    await send(text("/help"), text("/help"));
    await send([...text("review this"), { type: "skill", name: "ship" }], text("/ship review this"));
    host.enable(false);
    await send(text("disabled"), text("disabled"));
    host.enable(true);
    await send(text("ordinary @file"), [instructions, ...text("ordinary @file")]);
  });

  it("carries the preamble once when a private steer and a queued send land in the same later turn", async () => {
    const host = await resumedClaude();
    const { sessions, id, q } = host;
    const command = await sessionOpsInput.send(sessions, id, text("/review file"));
    await sessionOpsInput.steer(sessions, id, text("also check tests"));
    expect(q.inputs[1]?.message.content).toEqual([instructions, ...text("also check tests")]);
    expect(q.inputs[1]?.priority).toBe("next");
    await sessionOpsInput.send(sessions, id, text("queued"));
    host.finish(command.turnId!);
    await vi.waitFor(() => expect(q.inputs[2]?.message.content).toEqual(text("queued")));
    const queued = q.inputs[2]!.uuid!;
    q.emit(assistant("batch", [], { user_message_uuid: queued }), result({ user_message_uuids: [q.inputs[1]!.uuid, queued] }));
    await ended(host, queued);
    await sessionOpsInput.send(sessions, id, text("continue"));
    expect(q.inputs[3]?.message.content).toEqual(text("continue"));
  });

  it("gets the current launch setting when a send restarts a crashed private query", async () => {
    let enabled = false;
    const host = setup(folder(), ":memory:", () => enabled);
    const { sessions, sdk } = host;
    const { id } = await sessionOpsCreation.create(sessions, host.project.id, "claude", draft, { input: text("seed") });
    sdk.last().end();
    await vi.waitFor(() => expect(sessionOpsTranscript.subscribe(sessions, "test", id).view.status).toBe("error"));
    enabled = true;
    await sessionOpsInput.send(sessions, id, text("restart"));
    expect(sdk.last().options).toMatchObject({ resume: sdk.queries[0]!.options.sessionId, systemPrompt: { append: CORE_TEXT } });
    expect(sdk.last().inputs[0]?.message.content).toEqual([instructions, ...text("restart")]);
  });

  it("keeps fabric notes literal and records the turn that actually echoes the delivery", async () => {
    const host = await resumedClaude(true);
    const { sessions, id, q, repos } = host;
    const notes = [...text("/help @file\n\n"), ...text("[Team notice: ready]\n\n")];
    const { turnId } = await host.queue.enqueue(id, { origin: "fabric", input: notes });
    expect(q.inputs[0]).toMatchObject({ client_composed: true });
    expect(q.inputs[0]?.message.content).toEqual([instructions, ...notes]);
    // The CLI starts its own turn first and consumes the delivery in a later batch.
    q.emit(assistant("scheduled", [], { user_message_uuid: "external" }), result());
    await ended(host, turnId!);
    expect(repos.sessions.getSession(id)?.coreTextSource).toBeNull();
    q.emit(assistant("batch", [{ type: "text", text: "ok" }], { user_message_uuid: turnId }), result());
    await vi.waitFor(() => expect(repos.sessions.getSession(id)?.coreTextSource).toEqual(expect.any(String)));
    expect(repos.sessions.getSession(id)?.coreTextSource).not.toBe(turnId);
    expect(sessionOpsTranscript.subscribe(sessions, "test", id).view.items).toContainEqual(expect.objectContaining({ kind: "user_message", input: notes, origin: "fabric" }));
    await host.deliver(id, "next");
    expect(q.inputs[1]?.message.content).toEqual(text("next"));
  });

  it.each(["interrupted", "failed"])("retries on the next dispatch after a fabric turn ends %s", async outcome => {
    const host = await resumedClaude(true);
    const { sessions, id, q } = host;
    const { turnId } = await host.deliver(id, "first");
    await host.deliver(id, "next");
    if (outcome === "interrupted") {
      q.interruptReceipt = { still_queued: [] };
      await interrupt(sessions, id);
    }
    q.emit(result({ user_message_uuid: turnId, is_error: outcome === "failed" }));
    await ended(host, turnId!);
    if (outcome === "interrupted") resume(sessions, id);
    await vi.waitFor(() => expect(q.inputs[1]?.message.content).toEqual([instructions, ...text("next")]));
  });

  it.each(["boundary", "status"])("resets on a manual compaction %s, automatic compaction inside the carrying turn, and clear", async notification => {
    const host = setup();
    const { sessions, sdk } = host;
    const { id } = await sessionOpsCreation.create(sessions, host.project.id, "claude", draft);
    sessionOpsTranscript.subscribe(sessions, "test", id);
    const q = sdk.last();
    const boundary = (trigger: string) => ({ type: "system", subtype: "compact_boundary", uuid: trigger, compact_metadata: { trigger } });
    await sessionOpsInput.compact(sessions, id);
    expect(q.inputs[0]?.message.content).toEqual(text("/compact"));
    q.emit(notification === "boundary" ? boundary("manual") : { type: "system", subtype: "status", compact_result: "success" }, result());
    await ended(host, q.inputs[0]!.uuid!);
    const send = async (value: string) => {
      const { turnId } = await sessionOpsInput.send(sessions, id, text(value));
      expect(q.inputs.at(-1)?.message.content).toEqual([instructions, ...text(value)]);
      return turnId!;
    };
    const first = await send("after manual");
    q.emit(boundary("auto"), result());
    await ended(host, first);
    const second = await send("after auto");
    host.finish(second);
    await ended(host, second);
    const clear = await sessionOpsInput.send(sessions, id, text("/clear"));
    q.emit({ type: "conversation_reset", new_conversation_id: "cleared", trigger: "clear" }, result());
    await ended(host, clear.turnId!);
    await send("after clear");
  });

  it("keeps a delivery through a later rewind and repeats it if the carrying turn is dropped", async () => {
    const host = await resumedClaude();
    const { sessions, id, sdk } = host;
    async function send(value: string, expected: UserInput) {
      const { turnId } = await sessionOpsInput.send(sessions, id, text(value));
      expect(sdk.last().inputs.at(-1)?.message.content).toEqual(expected);
      host.finish(turnId!);
      await ended(host, turnId!);
      return turnId!;
    }
    const before = await send("/help", text("/help"));
    await send("carrying", [instructions, ...text("carrying")]);
    const later = await send("later", text("later"));
    await rewind.rewind(sessions, id, later, { conversation: true, files: false });
    await send("still present", text("still present"));
    await rewind.rewind(sessions, id, before, { conversation: true, files: false });
    await send("after rewind", [instructions, ...text("after rewind")]);
  });

  it("drops first-launch proof when rewinding starts a new conversation with integrations off", async () => {
    let enabled = true;
    const host = setup(folder(), ":memory:", () => enabled);
    const { sessions, sdk } = host;
    const { id } = await sessionOpsCreation.create(sessions, host.project.id, "claude", draft, { input: text("first") });
    sessionOpsTranscript.subscribe(sessions, "test", id);
    const turnId = sdk.last().inputs[0]!.uuid!;
    host.finish(turnId);
    await ended(host, turnId);
    enabled = false;
    await rewind.rewind(sessions, id, turnId, { conversation: true, files: false });
    expect(sdk.last().options.systemPrompt).not.toHaveProperty("append");
    enabled = true;
    await sessionOpsRemoval.archive(sessions, id, true);
    await sessionOpsRemoval.archive(sessions, id, false);
    await sessionOpsInput.send(sessions, id, text("resume"));
    expect(sdk.last().inputs[0]?.message.content).toEqual([instructions, ...text("resume")]);
  });

  it("retains a completed delivery copied into a fork's history", async () => {
    const host = await resumedClaude();
    const { sessions, id, sdk } = host;
    const { turnId } = await sessionOpsInput.send(sessions, id, text("parent"));
    host.finish(turnId!);
    await ended(host, turnId!);
    const fork = await sessionOpsHistoryActions.fork(sessions, id);
    await sessionOpsInput.send(sessions, fork.id, text("child"));
    expect(sdk.last().inputs[0]?.message.content).toEqual(text("child"));
  });

  it("keeps Codex resume instructions out of turn/start", async () => {
    let enabled = false;
    const { sessions, rpc, project } = setup(folder(), ":memory:", () => enabled);
    rpc.on("thread/unsubscribe", () => ({}));
    const { id } = await sessionOpsCreation.create(sessions, project.id, "codex", draft);
    await sessionOpsRemoval.archive(sessions, id, true);
    enabled = true;
    await sessionOpsRemoval.archive(sessions, id, false);
    await sessionOpsInput.send(sessions, id, text("continue"));
    expect(rpc.calls("thread/resume").at(-1)?.developerInstructions).toBe(CORE_TEXT);
    expect(rpc.calls("turn/start").at(-1)?.input).toEqual([{ type: "text", text: "continue", text_elements: [] }]);
  });
});
