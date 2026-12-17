import { buildInput, restoreQueuedInput } from "./harness-fixture.ts";
import { CommandOption, QueuedMessage, type UserInput } from "@terret/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { addQuote, attachmentName, emptyDraft, importEditorText, removeSentDraft, queuedPreview, selectCommand } from "../src/renderer/shell/composer-input.ts";
import { QueuedMessageRow } from "../src/renderer/shell/QueuedMessages.tsx";
import { ShellOutputChip } from "../src/renderer/shell/ShellOutputChip.tsx";

it("adds quotes as chips that send as quoted text, with any reply, before the prompt", () => {
  const draft = { ...emptyDraft, text: "Explain", attachments: [{ id: "chip-1", part: { type: "image" as const, path: "copy.png" } }] };
  const quoted = addQuote(addQuote(draft, "  first\r\n\r\n/plan", "  "), "second", " Why? ");
  expect(quoted).toEqual({ ...draft, quotes: [{ text: "  first\r\n\r\n/plan" }, { text: "second", reply: "Why?" }] });
  expect(buildInput(quoted, "claude")).toEqual([{ type: "image", path: "copy.png" },
    { type: "text", text: ">   first\n>\n> /plan" }, { type: "text", text: "> second\n\nWhy?" }, { type: "text", text: "Explain" }]);
  expect(removeSentDraft({ ...quoted, quotes: [...quoted.quotes!, { text: "later" }] }, quoted).quotes).toEqual([{ text: "later" }]);
});

it("imports external text without losing chips or promoting pasted slash commands", () => {
  const command = CommandOption.parse({ name: "review", kind: "command" });
  const draft = selectCommand({ ...emptyDraft, mentions: { file: "C:/project/file" } }, command, "C:/project");
  expect(importEditorText(draft, "/review @file")).toMatchObject({ picked: { command }, mentions: draft.mentions, commandIntent: draft.commandIntent });
  expect(importEditorText(draft, "/plan @file")).toMatchObject({ picked: undefined, mentions: draft.mentions,
    commandIntent: { source: "literal", prefix: "/plan" } });
});

it("removes only the submitted text and chip identities when a draft changes in flight", () => {
  const attachment = { id: "submitted", part: { type: "image", path: "p.png" } as const };
  const review = { id: "review", paths: ["diff"], label: "diff", text: "look here" }, selection = { text: "same lines" };
  const sent = { ...emptyDraft, text: "send me", attachments: [attachment], reviewComments: [review], terminalSelections: [selection] };
  const added = { ...attachment, id: "added" }, comment = { ...review, id: "added-review" }, pasted = { ...selection };
  const current = { ...sent, attachments: [attachment, added], reviewComments: [{ ...review }, comment], terminalSelections: [pasted] };
  const remaining = removeSentDraft(current, sent);
  expect(remaining).toMatchObject({ text: "", attachments: [added], reviewComments: [comment], terminalSelections: [pasted] });
  expect(remaining.attachments[0]).toBe(added);
  expect(remaining.reviewComments?.[0]).toBe(comment);
  expect(remaining.terminalSelections?.[0]).toBe(pasted);
  expect(removeSentDraft({ ...current, text: "next turn" }, sent).text).toBe("next turn");
});

it("shows which command produced an output chip with its exact text and a separate remove action", () => {
  const output = { id: "one", command: "echo first", text: "Terminal command: echo first\nExit 0\nfirst" };
  const html = renderToStaticMarkup(createElement(ShellOutputChip, { output, sending: false, onRemove() {} }));
  expect(html).toContain(`title="${output.text}"`);
  expect(html).toContain('aria-label="View output from !echo first"');
  expect(html).toContain('aria-label="Remove output from !echo first"');
});

it("exposes the full queued message in the row tooltip", () => {
  const text = "Please review the changes in the session queue and explain how they affect held messages.\nInclude an example for each harness.";
  const row = QueuedMessage.parse({ id: "row", input: [{ type: "text", text }] });
  for (const team of [false, true]) {
    const html = renderToStaticMarkup(createElement(QueuedMessageRow, { row, team, pending: false, sending: false, onAction() {} }));
    expect(html).toContain(`<span class="composer-queue-text" title="${text}">${text}</span>`);
  }
});

it("preserves the original plain prompt on send and after restoring it for resend", () => {
  const text = "    indented code\n\n- *review*  \n";
  const input: UserInput = [{ type: "text", text }];
  for (const harness of ["claude", "codex"]) {
    expect(buildInput({ ...emptyDraft, text }, harness)).toEqual(input);
    expect(buildInput(restoreQueuedInput(emptyDraft, input, { cwd: "C:/project", harness }), harness)).toEqual(input);
    expect(buildInput({ ...emptyDraft, text: " \n " }, harness)).toBeNull();
  }
});

it("marks only held rows as waiting and labels the queue removal action", () => {
  const row = QueuedMessage.parse({ id: "row", input: [{ type: "text", text: "later" }] });
  const render = (held: boolean, team = false) => renderToStaticMarkup(createElement(QueuedMessageRow, {
    row: { ...row, held }, team, pending: false, sending: false, onAction() {},
  }));
  const note = "Held after a restart. Sends before your next message unless you remove it.";
  expect(row.held).toBe(false);
  expect(render(true)).toContain(note);
  expect(render(false)).not.toContain(note);
  expect(render(false)).toContain(">Remove</button>");
  expect(render(false)).toContain(">Send now</button>");
  expect(render(false, true)).not.toContain("Send now");
});

it("restores queued text and all attachment types without needing the original catalog or image previews", () => {
  const input: UserInput = [
    { type: "skill", name: "review", path: "skills/review" },
    { type: "image", path: "C:\\pics\\sample.png" }, { type: "file", path: "C:\\project\\src\\index.ts" }, { type: "text", text: "Look at @src/index.ts" },
  ];
  const draft = restoreQueuedInput(emptyDraft, input, { cwd: "C:/project", harness: "codex" });
  expect(draft.text).toBe("/review Look at @src/index.ts");
  expect(buildInput(draft, "codex")).toEqual([input[0], input[1], { ...input[3], mentions: { "src/index.ts": "C:\\project\\src\\index.ts" } }]);
  expect(draft.attachments.map(a => attachmentName(a.part))).toEqual(["sample.png"]);
  expect(buildInput({ ...draft, text: "Only the image" }, "codex")).toEqual([input[1], { type: "text", text: "Only the image" }]);
  expect(queuedPreview(input)).toBe("/review Look at @src/index.ts");
  expect(queuedPreview(input.slice(1, 3))).toBe("sample.png, index.ts");
});

it("clears only the acknowledged snapshot after a receipt is replayed in another window", () => {
  const part = { type: "image" as const, path: "saved.png" };
  const sent = { ...emptyDraft, text: "send", attachments: [{ id: "chip-1", part }], goal: { id: "first", objective: "Build" },
    reviewComments: [{ id: "line", paths: ["line"], label: "line", text: "edit" }] };
  const current = { ...structuredClone(sent), text: "/goal", commandIntent: { prefix: "/goal", source: "literal" as const },
    attachments: [{ id: "chip-1", part }, { id: "chip-11", part }], goal: { id: "second", objective: "Test" } };
  expect(removeSentDraft(current, sent, true)).toMatchObject({ text: "/goal", commandIntent: current.commandIntent,
    attachments: [{ id: "chip-11", part }], goal: current.goal, reviewComments: [] });
});

it("keeps an existing draft and attachments when a queued message comes back", () => {
  const file = { type: "file", path: "C:/project/a.ts" } as const;
  const image = { type: "image", path: "image.jpg" } as const;
  const draft = restoreQueuedInput({ text: "Also check @a.ts", mentions: { "a.ts": file.path }, attachments: [{ id: "chip-1", part: image }] },
    [{ type: "text", text: "First line" }, { type: "text", text: "Second line" }], { cwd: "C:/project", harness: "codex" });
  expect(buildInput(draft, "codex")).toEqual([image, { type: "text", mentions: { "a.ts": file.path }, text: "First line\nSecond line\n\nAlso check @a.ts" }]);
  expect(draft.attachments[0]?.id).toBe("chip-1");
});

it("preserves the picked mention on both prompts and sends the Codex skill separately", () => {
  const skill = CommandOption.parse({ name: "review", kind: "skill", description: "Review", path: "C:/skills/review/SKILL.md" });
  const draft = { ...emptyDraft, text: "/review @a.ts", mentions: { "a.ts": "C:/a.ts", "unused": "C:/other" } };
  expect(buildInput(draft, "codex", [skill])).toEqual([{ type: "skill", name: "review", path: skill.path }, { type: "text", text: "@a.ts", mentions: { "a.ts": "C:/a.ts" } }]);
  expect(buildInput(draft, "claude", [skill])).toEqual([{ type: "text", text: "/review @a.ts", mentions: { "a.ts": "C:/a.ts" } }]);
  expect(buildInput(emptyDraft, "claude")).toBeNull();
});

it("keeps a Codex plan revision with terminal selection or pending command output as feedback", () => {
  const plan = { type: "text", text: "The plan", planAction: "revise" } as const;
  const draft = { ...emptyDraft, plan };
  expect(buildInput(draft, "codex")).toBeNull();
  expect(buildInput(draft, "codex", [], true)).toEqual([plan]);
  expect(buildInput({ ...draft, terminalSelections: [{ text: "test failed" }] }, "codex")).toEqual([
    plan, { type: "text", text: "Terminal selection\n> test failed" },
  ]);
});
