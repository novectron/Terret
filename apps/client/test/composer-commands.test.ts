import { buildInput, restoreQueuedInput, harnessInfo, harnessPresentation } from "./harness-fixture.ts";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeHarness } from "@terret/harness-claude";
import { CodexHarness } from "@terret/harness-codex";
import { CommandOption, HarnessCatalog, UserInput } from "@terret/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { fakeQueryFactory } from "../../../packages/harness-claude/test/fake-query.ts";
import { FakeCodex } from "../../../packages/harness-codex/test/fake-codex.ts";
import { editDraftText, emptyDraft, recallPrompt, selectCommand } from "../src/renderer/shell/composer-input.ts";
import { composerCommandPlan, hostAction } from "../src/renderer/shell/composer-commands.ts";
import { composerAdapter } from "../src/renderer/state/composer-adapters.ts";
import { sendBlock } from "../src/renderer/shell/composer-submit.ts";

const cwd = "C:/project";
const ctx = { log() {} };
const available = () => undefined;
const noOp = async () => {};
const base = { native: [], host: [hostAction("plan", true, available, noOp), hostAction("goal", true, available, noOp)], reuse: [], compact: composerAdapter(harnessInfo.codex).compact };

it("classifies composer commands once and applies the matching send rules", () => {
  const context = { ...base, configuration: harnessPresentation("codex").configurationCommands, reuse: ["recap" as const], side: { alias: "side" } };
  const classify = (text: string, source?: "literal") => composerCommandPlan(editDraftText(emptyDraft, text, source), { ...context, host: [base.host[0]!, hostAction("goal", true, () => "Goal blocked", noOp)] });
  expect(classify("/recap")).toMatchObject({ action: { kind: "reuse", action: "recap", argument: "" }, query: "recap" });
  expect(classify("/side What changed?").action).toEqual({ kind: "side", argument: "What changed?" });
  expect(classify("/btw What changed?").action).toEqual({ kind: "side", argument: "What changed?" });
  expect(classify("/").options.map(row => row.name)).toEqual(expect.arrayContaining(["btw", "side"]));
  expect(classify("/MCP verbose").action).toEqual({ kind: "configuration", section: "mcp" });
  expect(classify("/compact keep the fix").action).toEqual({ kind: "compact", instructions: "keep the fix" });
  expect(classify("/compact", "literal")).toMatchObject({ action: { kind: "send" }, query: undefined });
  expect(classify("!echo help", "literal").action).toEqual({ kind: "send" });
  const state = { connected: true, sending: false, reading: 0, shellRunning: false,
    modelReason: "Model blocked", empty: false };
  expect(sendBlock({ ...state, action: classify("/goal Finish").action })).toBe("Goal blocked");
  expect(sendBlock({ ...state, action: classify("/MCP verbose").action })).toBeUndefined();
  expect(sendBlock({ ...state, action: classify("/plan with a prompt").action })).toBe("Model blocked");
  expect(sendBlock({ ...state, action: classify("!").action })).toBe("Enter a shell command.");
});

it("dispatches Claude goal objectives and native clear aliases through one Goal command", async () => {
  const adapter = composerAdapter(harnessInfo["claude"]).goal;
  expect(adapter?.beforePrompt).toBe(true);
  const patch = vi.fn();
  const goal = hostAction("goal", true, available, async argument => patch(adapter?.patch(argument)));
  const native = CommandOption.parse({ name: "goal", kind: "command", description: "Native Goal" });
  for (const text of ["/goal Reply OK", "/goal off"]) {
    const { action, options } = composerCommandPlan(editDraftText(emptyDraft, text), { ...base, host: [goal], native: [native] });
    expect(options).toMatchObject([{ name: "goal", label: "Goal" }]);
    expect(action.kind).toBe("host");
    if (action.kind === "host") expect(await action.run()).toEqual({});
  }
  expect(patch.mock.calls).toEqual([[{ objective: "Reply OK" }], [null]]);
  expect(composerAdapter(harnessInfo["codex"]).goal?.patch("clear")).toEqual({ objective: "clear", status: "active" });
});

it("reserves unavailable commands and waits for plan mode before forwarding its prompt", async () => {
  const native = [CommandOption.parse({ name: "plan", kind: "command", description: "Native Plan" })];
  const { promise, resolve } = Promise.withResolvers<void>();
  const apply = vi.fn(() => promise);
  const plan = hostAction("plan", true, available, apply);
  const attempted = editDraftText(emptyDraft, "/plan Plan the release");
  const { action, options } = composerCommandPlan(attempted, { ...base, native, host: [plan] });
  expect(options).toMatchObject([{ name: "plan", description: "Turn on plan mode" }]);
  expect(action.kind).toBe("host");
  if (action.kind !== "host") throw new Error("Expected Plan action");
  const sent = vi.fn();
  const waiting = action.run().then(sent);
  expect(apply).toHaveBeenCalledOnce();
  expect(sent).not.toHaveBeenCalled();
  resolve();
  await waiting;
  expect(sent).toHaveBeenCalledWith({ prompt: "Plan the release" });
  expect(composerCommandPlan({ ...emptyDraft, text: "/plant a tree" }, base).action).toEqual({ kind: "send" });
  const unavailable = hostAction("plan", false, available, apply);
  const blocked = composerCommandPlan(attempted, { ...base, native, host: [unavailable] });
  expect(blocked.options).toEqual([]);
  expect(blocked.action.kind).toBe("host");
  await expect(unavailable.invoke("prompt").run()).rejects.toThrow("unavailable");
  expect(apply).toHaveBeenCalledOnce();
});

it("keeps pasted, restored and recalled Claude slash text literal through the SDK", async () => {
  const fake = fakeQueryFactory();
  const harness = new ClaudeHarness(ctx, { executable: process.execPath, query: fake.factory, getSessionInfo: fake.getSessionInfo });
  const session = await harness.createSession({ cwd, mode: "acceptEdits" });
  onTestFinished(() => session.close());
  const pasted = editDraftText(emptyDraft, "/plan", "literal");
  const restored = restoreQueuedInput(emptyDraft, [{ type: "text", text: "/plan" }], { cwd, harness: "claude" });
  for (const draft of [pasted, restored, recallPrompt(emptyDraft, pasted)]) {
    expect(composerCommandPlan(draft, base).action).toEqual({ kind: "send" });
    const input = UserInput.parse(buildInput(draft, "claude"));
    expect(input).toEqual([{ type: "text", text: "/plan", literalSlash: true }]);
  }
  await session.send(UserInput.parse(buildInput(restored, "claude")));
  await vi.waitFor(() => expect(fake.last().inputs).toHaveLength(1));
  expect(fake.last().inputs[0]).toMatchObject({ client_composed: true, message: { content: [{ type: "text", text: "/plan" }] } });
  expect(session.settings()).toMatchObject({ planMode: false, mode: "acceptEdits" });
});

it("sends the selected Codex skill path through the catalog and turn RPC, even for duplicate names", async () => {
  const fake = new FakeCodex();
  const harness = new CodexHarness(ctx, { connector: fake.connector });
  onTestFinished(() => harness.dispose());
  const paths = ["C:/project/.agents/skills/review/SKILL.md", "C:\\My Skills\\review\\SKILL.md"];
  fake.on("model/list", () => ({ data: [], nextCursor: null }));
  fake.on("skills/list", () => ({ data: [{ cwd, skills: paths.map(path => ({ name: "review", description: "", enabled: true, path })) }] }));
  fake.on("turn/steer", () => ({ turnId: "turn_1" }));
  const { commands } = HarnessCatalog.parse(await harness.catalog(cwd));
  const draft = selectCommand(emptyDraft, commands.find(c => c.path === paths[1])!, cwd);
  const input = buildInput(draft, "codex", commands, false, cwd);
  const session = await harness.createSession({ cwd, mode: "ask" });
  onTestFinished(() => session.close());
  await session.send(UserInput.parse(input));
  expect(fake.calls("turn/start")[0].input).toEqual([{ type: "skill", name: "review", path: paths[1] }]);
  expect(buildInput(draft, "claude", commands)).toEqual([{ type: "text", text: "/review" }]);
});

it("discovers top-level Markdown prompts in the reported Codex home and sends their body exactly once", async () => {
  const home = await mkdtemp(join(tmpdir(), "terret-codex-prompts-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, "prompts");
  await mkdir(join(dir, "nested"), { recursive: true });
  await writeFile(join(dir, "nested", "ignore.md"), "nested");
  await writeFile(join(dir, "ignore.txt"), "other");
  await writeFile(join(dir, "status.md"), "Summarize the changes.");
  await writeFile(join(dir, "compare.md"), [
    "---", 'description: "Compare two files"', "argument-hint: <first> <second>", "---",
    "$2 vs $1 ($ARGUMENTS). $$1",
  ].join("\r\n"));

  const fake = new FakeCodex();
  fake.on("initialize", () => ({ codexHome: home }));
  fake.on("model/list", () => ({ data: [], nextCursor: null }));
  const harness = new CodexHarness(ctx, { connector: fake.connector });
  onTestFinished(() => harness.dispose());
  const { commands } = HarnessCatalog.parse(await harness.catalog(cwd));
  const prompts = commands.filter(c => c.kind === "prompt");
  expect(prompts.map(c => c.name)).toEqual(["prompts:compare", "prompts:status"]);
  expect(prompts[0]).toMatchObject({ description: "Compare two files", argumentHint: "<first> <second>" });
  const build = (text: string) => buildInput({ ...emptyDraft, text }, "codex", commands);
  expect(build("/prompts:status")).toEqual([{ type: "text", text: "/prompts:status", savedPrompt: { name: "prompts:status", arguments: "" } }]);
  const session = await harness.createSession({ cwd, mode: "ask" });
  onTestFinished(() => session.close());
  await session.send(UserInput.parse(build('/prompts:compare "first file" $1')));
  expect(fake.calls("turn/start")[0].input).toEqual([
    { type: "text", text: '$1 vs first file ("first file" $1). $1', text_elements: [] },
  ]);
});

it("restores a queued saved-prompt invocation with its named arguments", () => {
  const command = CommandOption.parse({ name: "prompts:explain", kind: "prompt", prompt: "/prompts:explain $FILE" });
  const source = '/prompts:explain FILE="a file $FILE"';
  const input = buildInput({ ...emptyDraft, text: source }, "codex", [command])!;
  expect(input).toEqual([{ type: "text", text: source, savedPrompt: { name: "prompts:explain", arguments: 'FILE="a file $FILE"' } }]);
  const restored = restoreQueuedInput(emptyDraft, input, { cwd, harness: "codex" });
  expect(buildInput(restored, "codex", [command])).toEqual(input);
});

it("sends an expanded saved prompt, a document and selected diff lines in one Codex turn", async () => {
  const folder = await mkdtemp(join(tmpdir(), "terret-composer-"));
  onTestFinished(() => rm(folder, { recursive: true, force: true }));
  await mkdir(join(folder, "prompts"));
  await writeFile(join(folder, "prompts", "check.md"), "Check $1.");
  const path = join(folder, "notes.txt");
  await writeFile(path, "notes");
  const document = { type: "document", path, name: "notes.txt", mediaType: "text/plain", size: 5 } as const;
  const comment = { id: "comment", paths: ["app.ts"], label: "app.ts:8", text: "Review comment on app.ts:8 (after)\n> 8: return result;" };
  const command = CommandOption.parse({ name: "prompts:check", kind: "prompt", prompt: "Check $1." });
  const draft = selectCommand({ ...emptyDraft, attachments: [{ id: "chip-1", part: document }], reviewComments: [comment] }, command, folder);

  const fake = new FakeCodex();
  fake.on("initialize", () => ({ codexHome: folder }));
  const harness = new CodexHarness(ctx, { connector: fake.connector });
  onTestFinished(() => harness.dispose());
  const session = await harness.createSession({ cwd: folder, mode: "ask" });
  onTestFinished(() => session.close());
  const input = buildInput({ ...draft, text: draft.text + "errors" }, "codex", [], false, folder);
  await session.send(UserInput.parse(input));
  expect(fake.calls("turn/start").map(call => call.input)).toEqual([[
    { type: "mention", name: "notes.txt", path },
    { type: "text", text: "Check errors.", text_elements: [] },
    { type: "text", text: comment.text, text_elements: [] },
  ]]);
});

it("offers project and personal commands from Claude initialization and leaves expansion to the CLI", async () => {
  const fake = fakeQueryFactory();
  const project = { builtin: false, name: "ship", description: "Project command", argumentHint: "<target>" };
  const personal = { builtin: false, name: "daily", description: "Personal command", argumentHint: "" };
  const harness = new ClaudeHarness(ctx, {
    executable: process.execPath, query: fake.factory, getSessionInfo: fake.getSessionInfo,
    initialize: async dir => ({ commands: dir === cwd ? [project, personal] : [personal], models: [] }) as never,
  });
  const { commands } = HarnessCatalog.parse(await harness.catalog(cwd));
  expect(commands.map(c => [c.name, c.kind])).toEqual([["ship", "skill"], ["daily", "skill"]]);
  expect((await harness.catalog("C:/elsewhere")).commands.map(c => c.name)).toEqual(["daily"]);
  const session = await harness.createSession({ cwd, mode: "default" });
  onTestFinished(() => session.close());
  for (const [index, args] of [[0, '"my target" $1'], [1, ""]] as const) {
    const draft = selectCommand(emptyDraft, commands[index]!, cwd);
    const input = UserInput.parse(buildInput({ ...draft, text: draft.text + args }, "claude", commands));
    if (index === 0) await session.send(input);
    else await session.steer!(input);
  }
  await vi.waitFor(() => expect(fake.last().inputs).toHaveLength(2));
  expect(fake.last().inputs.map(m => m.message.content)).toEqual([
    [{ type: "text", text: '/ship "my target" $1' }], [{ type: "text", text: "/daily" }],
  ]);
});
