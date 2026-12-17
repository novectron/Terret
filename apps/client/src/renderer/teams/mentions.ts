/** Work at the caret, including inside a sentence or a multi-word display name. */
export function mentionChoices(text: string, caret: number, names: string[]) {
  const match = /(?<![\p{L}\p{M}\p{N}_@-])@([^@\r\n]*)$/u.exec(text.slice(0, caret));
  if (!match) return null;
  const prefix = match[1]!.toLowerCase();
  const choices = [...names, "everyone"].filter(name => name.toLowerCase().startsWith(prefix));
  return choices.length ? { start: match.index, choices } : null;
}

export function insertMention(text: string, start: number, caret: number, name: string) {
  const remaining = text.slice(caret);
  const tail = name.slice(caret - start - 1);
  const rest = tail && remaining.toLowerCase().startsWith(tail.toLowerCase()) ? remaining.slice(tail.length) : remaining.replace(/^[\p{L}\p{M}\p{N}_-]*/u, "");
  const prefix = text.slice(0, start) + "@" + name;
  const space = !rest || !/^[.,!?;:)\]}]/u.test(rest);
  return { text: prefix + (space ? " " + rest.replace(/^ /u, "") : rest), caret: prefix.length + Number(space) };
}
