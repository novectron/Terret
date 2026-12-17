import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { HarnessContext } from "@terret/harness-api";
import { splitCliArgs, type UserInput, type CommandOption } from "@terret/protocol";

/** Custom prompts belong to the CLI's home. The app-server has no RPC to list or expand them. */
type SavedPrompt = { command: CommandOption; body: string };

async function readSavedPrompts(codexHome: string, log: HarnessContext["log"]): Promise<SavedPrompt[]> {
  const commands: SavedPrompt[] = [];
  const dir = join(codexHome, "prompts");
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!/^\S+\.md$/i.test(entry.name)) continue;
      const path = join(dir, entry.name);
      try {
        if (!entry.isFile() && !(entry.isSymbolicLink() && (await stat(path)).isFile())) continue;
        const file = (await readFile(path, "utf8")).replace(/^\uFEFF/, "");
        const header = /^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(file);
        const hasHeader = header?.index === 0;
        const prompt = hasHeader ? file.slice(header[0].length) : file;
        if (!prompt.trim()) continue;
        const command: CommandOption = { name: "prompts:" + entry.name.slice(0, -3), kind: "prompt", description: "" };
        if (hasHeader) {
          for (const [, key, value] of header[1]!.matchAll(/^(description|argument-hint):[ \t]*(.*)$/gm)) {
            const label = value!.trim().replace(/^(["'])(.*)\1$/, "$2");
            if (key === "description") command.description = label;
            else command.argumentHint = label;
          }
        }
        commands.push({ command, body: prompt });
      } catch (err) {
        log("warn", "Could not read Codex prompt", { path, err: String(err) });
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") log("warn", "Could not list Codex prompts", { dir, err: String(err) });
  }
  return commands.sort((a, b) => a.command.name.localeCompare(b.command.name));
}

export async function savedPrompts(home: string, log: HarnessContext["log"]): Promise<CommandOption[]> {
  return (await readSavedPrompts(home, log)).map(({ command }) => command);
}

/** Replace only placeholders in the saved body. An argument can itself contain dollar signs. */
function expandPrompt({ command, body }: SavedPrompt, args: string): string {
  let words: string[] | undefined;
  let takesArgs = false;
  const expanded = body.replace(/\$(\$|[1-9](?!\d)|[A-Z_][A-Z_0-9]*\b)/g, (_, key: string) => {
    if (key === "$") return "$";
    takesArgs = true;
    if (key === "ARGUMENTS") return args;
    words ??= splitCliArgs(args);
    const position = Number(key);
    if (position) return words[position - 1] ?? "";
    const value = words.find(word => word.startsWith(key + "="))?.slice(key.length + 1);
    if (value !== undefined) return value;
    const hint = command.argumentHint || `${key}=value`;
    throw new Error(`After /${command.name}, enter ${hint}.`);
  });
  return !takesArgs && args ? expanded.trimEnd() + "\n" + args : expanded;
}

export function expandSavedPrompts(input: UserInput, home: string, log: HarnessContext["log"]) {
  if (!input.some(part => part.type === "text" && part.savedPrompt)) return;
  return readSavedPrompts(home, log).then(commands => input.map(part => {
    if (part.type !== "text" || !part.savedPrompt) return part;
    const { savedPrompt, ...message } = part;
    const command = commands.find(entry => entry.command.name === savedPrompt.name);
    if (!command) throw new Error(`Saved prompt /${savedPrompt.name} is unavailable. Check the command list.`);
    return { ...message, text: expandPrompt(command, savedPrompt.arguments) };
  }));
}
