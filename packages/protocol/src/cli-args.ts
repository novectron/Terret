/** Split argv without shell expansion. Keep path separators in Windows filenames. */
export function splitCliArgs(input: string): string[] {
  const args: string[] = [];
  let word = "", quote = "", started = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i]!;
    if (c === "\\" && quote !== "'") {
      const start = i;
      while (input[i + 1] === "\\") i++;
      const count = i - start + 1;
      const next = input[i + 1];
      if (next === '"' || (!quote && next && (next === "'" || /\s/.test(next)))) {
        word += "\\".repeat(Math.floor(count / 2));
        if (count % 2) word += input[++i];
      } else {
        word += "\\".repeat(count);
      }
    } else if (quote && c === quote) {
      quote = "";
    } else if (!quote && (c === "'" || c === '"')) {
      quote = c;
    } else if (!quote && /\s/.test(c)) {
      if (started) args.push(word);
      word = "";
      started = false;
      continue;
    } else {
      word += c;
    }
    started = true;
  }
  if (quote) throw new Error("Close the unmatched quote in Extra arguments.");
  if (started) args.push(word);
  return args;
}
