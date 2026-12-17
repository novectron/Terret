import { expect, it } from "vitest";
import { initialVim, vimCommand, type VimState } from "../src/renderer/shell/composer-vim.ts";

function composer(text: string, at: number) {
  let state = initialVim;
  let from = at, to = at;
  return {
    get value() { return { text, from, to, mode: state.mode }; },
    press(...keys: string[]) {
      for (const key of keys) {
        const command = vimCommand(state, { key, ctrlKey: false, shiftKey: false, metaKey: false, altKey: false }, text, from, to);
        if (!command) continue;
        state = command.state;
        if (command.edit) {
          const change = command.edit;
          text = text.slice(0, change.from) + change.text + text.slice(change.to);
        }
        if (command.selection) [from, to] = command.selection;
      }
    },
  };
}

it("enters Normal mode from Insert, moves across lines and changes the cursor before returning to Insert", () => {
  const draft = composer("one two\nthree", 6);
  draft.press("Escape", "b", "j", "0", "A");
  expect(draft.value).toEqual({ text: "one two\nthree", from: 13, to: 13, mode: "Insert" });
});

it("deletes a grapheme and can yank and put a visual selection", () => {
  const draft = composer("🧑‍💻abcdef", 0);
  draft.press("Escape", "x", "v", "l", "y", "$", "p");
  expect(draft.value).toMatchObject({ text: "abcdefab", mode: "Normal" });
});

it("provides line deletes, puts and native undo without consuming Insert-mode keys", () => {
  const draft = composer("one\ntwo\nthree", 0);
  draft.press("Escape", "d", "d", "p");
  expect(draft.value.text).toBe("two\none\nthree");
  const key = (key: string, ctrlKey = false) => ({ key, ctrlKey, shiftKey: false, metaKey: false, altKey: false });
  expect(vimCommand(initialVim, key("r", true), "", 0, 0)).toBeUndefined();
  const normal: VimState = { mode: "Normal" };
  expect(vimCommand(normal, key("u"), "", 0, 0)?.history).toBe("undo");
  expect(vimCommand(normal, key("r", true), "", 0, 0)?.history).toBe("redo");
});

it.each([["j", 2, "three"], ["k", 6, "three"], ["j", 6, "one"], ["k", 10, "one"]])(
  "deletes both whole lines when moving %s from %d", (direction, cursor, remaining) => {
    const draft = composer("one\ntwo\nthree", cursor);
    draft.press("Escape", "d", direction);
    expect(draft.value.text).toBe(remaining);
  });
