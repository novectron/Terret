type Register = { text: string; linewise?: boolean };
export type VimState = {
  mode: "Insert" | "Normal" | "Visual";
  pending?: "d" | "g" | "y";
  mark?: { anchor: number; cursor: number };
  register?: Register;
};

export const initialVim: VimState = { mode: "Insert" };
type VimCommand = {
  state: VimState;
  selection?: [start: number, end: number, direction?: "forward" | "backward"];
  edit?: { from: number; to: number; text: string };
  history?: "undo" | "redo";
};

const graphemes = new Intl.Segmenter();
const next = (text: string, at: number) => {
  const item = graphemes.segment(text).containing(at);
  return item ? item.index + item.segment.length : at;
};
const previous = (text: string, at: number) => graphemes.segment(text).containing(at - 1)?.index ?? 0;
const lineStart = (text: string, at: number) => at === 0 ? 0 : text.lastIndexOf("\n", at - 1) + 1;
const lineEnd = (text: string, at: number) => {
  const end = text.indexOf("\n", at);
  return end < 0 ? text.length : end;
};
const lineLast = (text: string, start: number, end: number) => end === start ? start : previous(text, end);

function motion(key: string, text: string, at: number): number | undefined {
  const start = lineStart(text, at), end = lineEnd(text, at);
  const last = lineLast(text, start, end);
  switch (key) {
    case "h": case "ArrowLeft": case "Backspace": return Math.max(start, previous(text, at));
    case "l": case "ArrowRight": return Math.min(last, next(text, at));
    case "0": case "Home": return start;
    case "^": return start + (/^\s*/.exec(text.slice(start, end))?.[0].length ?? 0);
    case "$": case "End": return last;
    case "G": return lineStart(text, text.length);
    case "w": return at + (/^(?:[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]+)?\s*/u.exec(text.slice(at))?.[0].length ?? 0);
    case "b": {
      let start = 0;
      for (const word of text.slice(0, at).matchAll(/[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]+/gu)) start = word.index;
      return start;
    }
    case "e": {
      const after = next(text, at);
      const word = /[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]+/u.exec(text.slice(after));
      return word ? previous(text, after + word.index + word[0].length) : at;
    }
    case "j": case "ArrowDown":
    case "k": case "ArrowUp": {
      const down = key === "j" || key === "ArrowDown";
      if (down ? end === text.length : start === 0) return at;
      const other = down ? end + 1 : lineStart(text, start - 1);
      const column = Math.min(other + at - start, lineLast(text, other, lineEnd(text, other)));
      return graphemes.segment(text).containing(column)?.index ?? column;
    }
  }
}

/** Leave native text entry, IME and the composer's Insert-mode shortcuts in place. */
export function vimCommand(state: VimState, event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">,
  text: string, from: number, to: number): VimCommand | undefined {
  const { key, ctrlKey, metaKey, altKey, shiftKey } = event;
  const at = state.mark?.cursor ?? from;
  const normal = { ...state, mode: "Normal" as const, pending: undefined, mark: undefined };
  if (key === "Escape" && state.mode !== "Normal") {
    const cursor = state.mode === "Insert" ? Math.max(lineStart(text, at), previous(text, at)) : at;
    return { state: normal, selection: [cursor, cursor] };
  }
  if (state.mode === "Insert" || metaKey || altKey) return;
  if (ctrlKey) return !shiftKey && key === "r" ? { state: normal, history: "redo" } : undefined;
  if (key === "Escape" && state.pending) return { state: normal, selection: [at, at] };
  if (key.length !== 1 && !["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Backspace", "Delete", "Home", "End"].includes(key)) return;
  if (shiftKey && key.length !== 1) return;

  const start = lineStart(text, at), end = lineEnd(text, at);
  const collapse = (cursor: number, mode: VimState["mode"] = "Normal"): VimCommand =>
    ({ state: { ...normal, mode }, selection: [cursor, cursor] });
  const edit = (from: number, to: number, value: string, mode: VimState["mode"] = "Normal"): VimCommand =>
    ({ ...collapse(mode === "Insert" ? from + value.length : from, mode), edit: { from, to, text: value } });
  const operator = (from: number, to: number, kind: "d" | "y", linewise = false): VimCommand => {
    const result = kind === "y" ? collapse(at) : edit(from, to, "");
    const copied = text.slice(from, to);
    if (copied || linewise) result.state.register = { text: linewise ? copied.replace(/\n$/, "") : copied, linewise };
    return result;
  };
  const visual = (anchor: number, cursor: number): VimCommand => ({
    state: { ...normal, mode: "Visual", mark: { anchor, cursor } },
    selection: [Math.min(anchor, cursor), next(text, Math.max(anchor, cursor)), cursor < anchor ? "backward" : "forward"],
  });
  const moved = state.pending === "g" && key === "g" ? 0 : motion(key, text, at);
  if (state.mark) {
    if (key === "y" || key === "d" || key === "x" || key === "Delete") return operator(from, to, key === "y" ? "y" : "d");
    if (key === "v") return collapse(at);
    if (key === "g" && !state.pending) return { state: { ...state, pending: "g" } };
    return moved === undefined ? { state: { ...state, pending: undefined } } : visual(state.mark.anchor, moved);
  }
  if (state.pending === "d" || state.pending === "y") {
    const vertical = ["j", "k", "ArrowUp", "ArrowDown"].includes(key);
    if (vertical && (moved === undefined || moved === at)) return collapse(at);
    if (vertical || key === state.pending) {
      const first = lineStart(text, vertical ? Math.min(at, moved!) : at);
      const last = lineEnd(text, vertical ? Math.max(at, moved!) : at);
      if (last === text.length && first > 0 && state.pending === "d") {
        const result = edit(first - 1, last, "");
        result.state.register = { text: text.slice(first, last), linewise: true };
        return result;
      }
      return operator(first, Math.min(text.length, last + 1), state.pending, true);
    }
    const edge = key === "$" ? end : key === "e" && moved !== undefined ? next(text, moved) : moved;
    if (edge !== undefined) return operator(Math.min(at, edge), Math.max(at, edge), state.pending);
    return collapse(at);
  }
  if (moved !== undefined) return collapse(moved);
  switch (key) {
    case "d": case "g": case "y": return { state: { ...normal, pending: key } };
    case "i": return collapse(at, "Insert");
    case "a": return collapse(Math.min(end, next(text, at)), "Insert");
    case "I": return collapse(motion("^", text, at)!, "Insert");
    case "A": return collapse(end, "Insert");
    case "o": return edit(end, end, "\n", "Insert");
    case "O": return { ...edit(start, start, "\n", "Insert"), selection: [start, start] };
    case "v": return visual(at, at);
    case "x": case "Delete": return operator(at, Math.min(end, next(text, at)), "d");
    case "D": return operator(at, end, "d");
    case "u": return { state: normal, history: "undo" };
    case "p": case "P": {
      if (!state.register) return collapse(at);
      const saved = state.register.text;
      if (!state.register.linewise) {
        const point = key === "P" ? at : Math.min(end, next(text, at));
        return edit(point, point, saved);
      }
      if (!text) return edit(0, 0, saved);
      const point = key === "P" ? start : Math.min(end + 1, text.length);
      return edit(point, point, key === "p" && end === text.length ? "\n" + saved : saved + "\n");
    }
    default: return { state: normal };
  }
}
