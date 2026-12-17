import type { KeyboardEvent } from "react";
import { dispatchShortcut, useShortcutOverrides } from "../state/shortcuts.ts";
import { useKeyedState } from "./use-keyed-state.ts";
import { initialVim, vimCommand } from "./composer-vim.ts";
import type { usePromptHistory } from "./use-prompt-history.ts";

export function useComposerVim(draftId: string, enabled: boolean) {
  const key = JSON.stringify([draftId, enabled]);
  const [vim, setVim] = useKeyedState(key, initialVim);
  return { vim, vimMode: enabled ? vim.mode : "Insert" as const, setVim };
}

export function useComposerKeys({
  vimEnabled, vim, vimMode, setVim, text, team, showSideQuestion, prompts, setText, suggestion,
  submit, canSteer, canInterrupt, working, shellRunning, onStop,
}: ReturnType<typeof useComposerVim> & {
  vimEnabled: boolean; text: string; team: boolean; showSideQuestion?(): void;
  prompts: ReturnType<typeof usePromptHistory>; setText(text: string): void;
  suggestion?: { count: number; index: number; select(index: number): void; close(): void; pick(index: number): void; acceptEnter: boolean };
  submit(mode: "send" | "steer" | "interrupt-and-send"): Promise<void>;
  canSteer: boolean; canInterrupt: boolean; working: boolean; shellRunning: boolean; onStop?(): void;
}) {
  const overrides = useShortcutOverrides();
  return (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    const field = e.currentTarget;
    if (e.key === "Escape" && suggestion) { e.preventDefault(); e.stopPropagation(); suggestion.close(); return; }
    if (vimEnabled) {
      const command = vimCommand(vim, e.nativeEvent, text, field.selectionStart, field.selectionEnd);
      if (command) {
        e.preventDefault();
        setVim(command.state);
        if (command.history) document.execCommand(command.history);
        if (command.edit) {
          const { from, to, text } = command.edit;
          field.setSelectionRange(from, to);
          // Use the textarea's undo stack for modal edits and ordinary typing alike.
          if (text || from !== to) document.execCommand(text ? "insertText" : "delete", false, text);
        }
        if (command.selection) field.setSelectionRange(...command.selection);
        return;
      }
    }
    if (!team && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) {
      if (showSideQuestion && e.key === ";") { e.preventDefault(); showSideQuestion(); return; }
      if (e.key.toLowerCase() === "r") { e.preventDefault(); prompts.show(); return; }
      if (vimMode === "Insert" && e.key.toLowerCase() === "c" && text && field.selectionStart === field.selectionEnd
        && !window.getSelection()?.toString()) {
        e.preventDefault(); prompts.edited(""); setText(""); return;
      }
    }
    if (suggestion && !e.ctrlKey && !e.altKey && !e.metaKey) {
      const { count, index, select, pick, acceptEnter } = suggestion;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        select(Math.max(0, Math.min(count - 1, index + (e.key === "ArrowDown" ? 1 : -1))));
        return;
      }
      if (!e.shiftKey && (e.key === "Tab" || e.key === "Enter" && acceptEnter)) {
        e.preventDefault();
        pick(index);
        return;
      }
    }
    if (!team && prompts.next && e.key === "ArrowDown" && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
      e.preventDefault(); prompts.next(); return;
    }
    dispatchShortcut(e.nativeEvent, overrides, {
      send: () => void submit("send"),
      steer: canSteer && (() => void submit("steer")),
      interrupt: canInterrupt && (() => void submit("interrupt-and-send")),
      stop: working && !shellRunning && onStop,
      previous: prompts.previous,
    });
  };
}
