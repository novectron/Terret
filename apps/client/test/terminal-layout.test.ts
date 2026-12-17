import { buildInput } from "./harness-fixture.ts";
import { TerretClient } from "@terret/client-sdk";
import { expect, it, vi } from "vitest";
import { runComposerCommand } from "../src/renderer/shell/use-composer-shell.ts";
import { addShell, firstTerminal, openTab, removeTab, selectTab, type TerminalLayout } from "../src/renderer/state/terminal-layout.ts";
import { addTerminalSelection, draftStore, setDrafts } from "../src/renderer/state/composer-drafts.ts";
import { emptyDraft } from "../src/renderer/shell/composer-input.ts";

it("creates, switches and closes shells in a two-pane layout, preserving the other pane", () => {
  const base = firstTerminal("session:a");
  const second = addShell(base, false), b = second.active!;
  expect(second.visible).toEqual([b]);
  const split = addShell(second, true), c = split.active!;
  expect(split.visible).toEqual([b, c]);
  const saved: TerminalLayout = JSON.parse(JSON.stringify(split));
  expect(selectTab(saved, b).visible).toEqual([b, c]);
  const switched = selectTab(saved, "session:a");
  expect(switched.visible).toEqual([b, "session:a"]);
  const closed = removeTab(switched, "session:a");
  expect(closed.active).toBe(b);
  expect(closed.tabs.map(t => t.key)).toEqual([b, c]);
  const cli = { key: "cli:a", title: "Codex", command: ["codex"] };
  expect(openTab(openTab(closed, cli), cli).tabs).toEqual([...closed.tabs, cli]);
  const empty = removeTab(removeTab(closed, b), c);
  expect(empty.visible).toEqual([]);
  expect(addShell(empty, false).visible).toHaveLength(1);
});

it("dispatches only the command text and keeps other draft context for the next send", async () => {
  const client = new TerretClient({ token: "fake", url: "", client: { name: "test", kind: "test" } });
  const request = vi.spyOn(client, "request").mockResolvedValue({ ok: true });
  setDrafts({ a: { ...emptyDraft, text: "!pwd", terminalSelections: [{ text: "before" }] } });
  await runComposerCommand(client, "a", draftStore.getState().drafts.a!);
  expect(request).toHaveBeenCalledExactlyOnceWith("terminal.command.run", { sessionId: "a", command: "pwd" });
  expect(draftStore.getState().drafts.a).toMatchObject({ text: "", terminalSelections: [{ text: "before" }] });
});

it.each(["claude", "codex"])("adds terminal selection to the selected %s draft as quoted context", harness => {
  const draft = { ...emptyDraft, text: "Explain this", attachments: [{ id: "chip-1", part: { type: "image" as const, path: "pic.png" } }] };
  setDrafts({ a: draft, b: emptyDraft });
  addTerminalSelection("a", "!literal\r\nline two");
  expect(buildInput(draftStore.getState().drafts.a!, harness)).toEqual([
    { type: "image", path: "pic.png" }, { type: "text", text: "Explain this" },
    { type: "text", text: "Terminal selection\n> !literal\n> line two" },
  ]);
  expect(draftStore.getState().drafts.b).toBe(emptyDraft);
});
