import { documentUsage, sentDocumentUsage, type HarnessPresentation, type HistoryIndex, type Item, type CommandOption, type SavedDraft, type InputPart, type UserInput } from "@terret/protocol";

type AttachedPart = Exclude<InputPart, { type: "text" }>;
export type ComposerDraft = Omit<SavedDraft, "launch"> & {
  shellError?: string;
};

export const emptyDraft: ComposerDraft = { text: "", attachments: [], mentions: {} };

export const commandPrefix = (text: string) => /^(\/\S+|!)/.exec(text.trimStart())?.[0];
const literalPrefix = (draft: ComposerDraft) => draft.commandIntent?.source !== "chosen" ? draft.commandIntent?.prefix : undefined;

export function slashDraft(draft: ComposerDraft) {
  const literal = literalPrefix(draft);
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(draft.text.trim());
  const token = match?.[1];
  return {
    literal,
    token,
    name: token?.toLowerCase(),
    argument: match?.[2] ?? "",
    query: !literal && draft.text === "/" + (token ?? "") ? token ?? "" : undefined,
  };
}

export function editDraftText(draft: ComposerDraft, text: string, source?: NonNullable<ComposerDraft["commandIntent"]>["source"]): ComposerDraft {
  const prefix = commandPrefix(text);
  const name = prefix?.slice(1);
  const commandIntent = prefix && source ? { prefix, source }
    : prefix === draft.commandIntent?.prefix ? draft.commandIntent : undefined;
  return { ...draft, text, shellError: undefined,
    picked: commandIntent?.source === "chosen" && draft.picked?.command.name === name ? draft.picked : undefined,
    skill: commandIntent?.source !== "literal" && draft.skill?.name === name ? draft.skill : undefined,
    commandIntent };
}

export const quoteLines = (text: string) => text.replace(/\r\n?/g, "\n").split("\n").map(line => line ? "> " + line : ">").join("\n");

/** A quoted reply excerpt rides above the prompt as a chip, with an optional reply of its own. */
export function addQuote(draft: ComposerDraft, text: string, reply: string): ComposerDraft {
  const note = reply.trim();
  return { ...draft, quotes: [...(draft.quotes ?? []), { text, ...(note && { reply: note }) }] };
}

export function importEditorText(draft: ComposerDraft, text: string): ComposerDraft {
  return editDraftText(draft, text, commandPrefix(text) !== commandPrefix(draft.text) ? "literal" : undefined);
}

export function appendMcpResource(draft: ComposerDraft, server: string, name: string): ComposerDraft {
  const reference = "MCP resource " + JSON.stringify(name) + " from server " + JSON.stringify(server);
  return editDraftText(draft, (draft.text ? draft.text + "\n\n" : "") + reference);
}

type PromptRecall = Pick<ComposerDraft, "text" | "commandIntent" | "picked"> & Partial<Pick<ComposerDraft, "mentions">>;

export function recallPrompt(draft: ComposerDraft, prompt: PromptRecall): ComposerDraft {
  const source = prompt.commandIntent?.source;
  return editDraftText({ ...draft, mentions: prompt.mentions ?? draft.mentions, picked: prompt.picked }, prompt.text, source === "chosen" ? source : "restored");
}

/** A paste or a panel action can add chips while the send is awaiting its receipt. */
export function removeSentDraft(current: ComposerDraft, sent: ComposerDraft, replay = false): ComposerDraft {
  if (current === sent) return emptyDraft;
  const unchanged = current.text === sent.text && current.commandIntent?.source === sent.commandIntent?.source;
  // Replayed receipts contain serialized chips, so consume at most the submitted number of each.
  const remaining = <T>(now: T[], consumed: T[] = []) => {
    const pool = [...consumed];
    return now.filter(item => {
      const index = pool.findIndex(old => replay ? JSON.stringify(old) === JSON.stringify(item) : old === item);
      if (index < 0) return true;
      pool.splice(index, 1);
      return false;
    });
  };
  return {
    ...(unchanged ? editDraftText(current, "") : current),
    goal: current.goal?.id === sent.goal?.id ? undefined : current.goal,
    findings: current.findings?.filter(f => !sent.findings?.some(old => old.id === f.id)),
    chats: current.chats?.filter(c => !sent.chats?.some(old => old.id === c.id)),
    mentions: unchanged ? {} : current.mentions,
    attachments: current.attachments.filter(chip => !sent.attachments.some(old => old.id === chip.id)),
    terminalSelections: current.terminalSelections && remaining(current.terminalSelections, sent.terminalSelections),
    reviewComments: current.reviewComments && current.reviewComments.filter(chip => !sent.reviewComments?.some(old => old.id === chip.id)),
    quotes: current.quotes && remaining(current.quotes, sent.quotes),
    plan: (replay ? JSON.stringify(current.plan) === JSON.stringify(sent.plan) : current.plan === sent.plan) ? undefined : current.plan,
  };
}

export function selectCommand(draft: ComposerDraft, command: CommandOption, cwd: string | null): ComposerDraft {
  const prefix = `/${command.name}`;
  return { ...draft, text: prefix + " ", shellError: undefined, skill: undefined, commandIntent: { prefix, source: "chosen" },
    picked: { command, cwd } };
}

export function attachmentName(part: AttachedPart): string {
  if (part.type === "skill") return `/${part.name}`;
  if (part.name) return part.name;
  return part.path.split(/[\\/]/).pop() || (part.type === "image" ? "Image" : "File");
}

export function queuedPreview(input: UserInput): string {
  const words = input.flatMap(p => p.type === "text" ? [p.text] : p.type === "skill" ? [attachmentName(p)] : []);
  return words.join(" ").trim() || input.flatMap(p => p.type === "text" ? [] : [attachmentName(p)]).join(", ") || "Message";
}

/** Keep anything typed while the edit request was in flight, including picked files. */
export function restoreQueuedInput(draft: ComposerDraft, input: UserInput, session: { cwd: string }, rules?: HarnessPresentation["input"], compact = false): ComposerDraft {
  const savedPrompt = input.find(p => p.type === "text" && p.savedPrompt);
  const plan = input.find(p => p.type === "text" && p.planAction);
  const body = input.flatMap(p => p.type === "text" && p !== plan && !p.chat && !p.finding ? [p.text] : []).join("\n");
  const skill = input.find(p => p.type === "skill");
  const text = [skill && attachmentName(skill), body].filter(Boolean).join(" ");
  const folder = session.cwd.replaceAll("\\", "/").replace(/\/+$/, "") + "/";
  const attachments: ComposerDraft["attachments"] = [];
  const mentions = { ...draft.mentions };
  for (const part of input) if (part.type === "text") Object.assign(mentions, part.mentions);
  for (const part of input) {
    if (part.type === "text" || part === skill) continue;
    if (part.type === "file" && rules?.restoreFileMentions) {
      const path = part.path.replaceAll("\\", "/");
      const relative = path.toLowerCase().startsWith(folder.toLowerCase()) ? path.slice(folder.length) : path;
      if (body.includes(`@${relative}`)) {
        mentions[relative] = part.path;
        continue;
      }
    }
    attachments.push({ id: crypto.randomUUID(), part });
  }
  return {
    ...draft,
    text: [text, draft.text].filter(Boolean).join("\n\n"),
    terminalSelections: draft.terminalSelections,
    findings: !input.some(p => p.type === "text" && p.finding) ? draft.findings : [...input.flatMap(p => p.type === "text" && p.finding ? [{ ...p.finding, title: p.text.split("\n")[0]!, text: p.text }] : []), ...draft.findings ?? []],
    chats: !input.some(p => p.type === "text" && p.chat) ? draft.chats : [...input.flatMap(p => p.type === "text" && p.chat ? [p.chat] : []), ...draft.chats ?? []],
    reviewComments: draft.reviewComments,
    attachments: [...attachments, ...draft.attachments],
    mentions, skill: skill ?? draft.skill, plan: plan?.type === "text" ? plan : draft.plan,
    picked: text ? undefined : draft.picked,
    commandIntent: !text ? draft.commandIntent : skill ? { prefix: attachmentName(skill), source: "chosen" }
      : savedPrompt?.type === "text" && savedPrompt.savedPrompt ? { prefix: "/" + savedPrompt.savedPrompt.name, source: "chosen" }
      : commandPrefix(body) ? { prefix: commandPrefix(body)!, source: compact ? "chosen" : "restored" } : undefined,
  };
}

export function buildInput(draft: ComposerDraft, rules?: HarnessPresentation["input"], commands: CommandOption[] = [], hasCommandOutput = false, cwd: string | null = null, history: readonly Item[] = [], facts?: HistoryIndex["facts"]): UserInput | null {
  const parts: InputPart[] = [];
  const trimmed = draft.text.trim();
  const cmd = /^\/(\S+)\s*([\s\S]*)$/.exec(trimmed);
  const literal = cmd && literalPrefix(draft) === "/" + cmd[1];
  let savedPrompt: Extract<InputPart, { type: "text" }>["savedPrompt"];
  let body = cmd && !literal ? trimmed : trimmed && draft.text;
  if (cmd && rules?.structuredCommands && !literal) {
    const name = cmd[1]!;
    const args = cmd[2]!.trim();
    const picked = draft.picked?.cwd === cwd ? draft.picked.command : undefined;
    const command = picked?.name === name ? picked : commands.find(c => c.name === name);
    const restored = draft.skill?.name === name ? draft.skill : undefined;
    if (restored || command?.kind === "skill") {
      parts.push({ type: "skill", name, path: restored?.path || command?.path });
      body = args;
    } else if (command?.kind === "prompt") {
      savedPrompt = { name, arguments: args };
    } else if (rules.savedPromptPrefix && name.startsWith(rules.savedPromptPrefix)) {
      throw new Error(`Saved prompt /${name} is unavailable. Check the command list.`);
    }
  }
  for (const attachment of draft.attachments) parts.push(attachment.part);
  const mentions = Object.fromEntries(Object.entries(draft.mentions).filter(([name]) => body.includes("@" + name)));
  for (const quote of draft.quotes ?? []) parts.push({ type: "text", text: [quoteLines(quote.text), quote.reply].filter(Boolean).join("\n\n") });
  if (body) parts.push({ type: "text", text: body, ...(savedPrompt && { savedPrompt }), ...(Object.keys(mentions).length && { mentions }), ...(literal && { literalSlash: true }) });
  for (const selection of draft.terminalSelections ?? []) {
    const quoted = selection.text.replace(/\r\n?/g, "\n").split("\n").map(line => "> " + line).join("\n");
    parts.push({ type: "text", text: "Terminal selection\n" + quoted });
  }
  for (const { id, reviewer, text } of draft.findings ?? []) parts.push({ type: "text", text, finding: { id, reviewer } });
  for (const chat of draft.chats ?? []) parts.push({ type: "text", text: "@" + chat.title, chat });
  for (const review of draft.reviewComments ?? []) parts.push({ type: "text", text: review.text, review: { id: review.id, paths: review.paths } });
  if (rules?.prependPlan && draft.plan && (parts.length || hasCommandOutput || draft.plan.planAction === "implement")) parts.unshift(draft.plan);
  const limits = rules?.documents;
  if (limits) {
    const previous = facts ? { bytes: facts.documentBytes, pages: facts.documentPages ?? Infinity } : sentDocumentUsage(history);
    if (!previous.bytes && !parts.some(p => p.type === "document")) return parts.length ? parts : null;
    let bytes = previous.bytes, pages = 0;
    for (const p of parts) {
      if (p.type === "document") {
        if (p.mediaType === "application/pdf" && p.pages === undefined) throw new Error(limits.unknownPages.replace("{name}", () => p.name));
        const usage = documentUsage(p);
        bytes += usage.bytes;
        pages += usage.pages;
      } else if (p.type === "image" && p.size) bytes += 4 * Math.ceil(p.size / 3);
      else if (p.type === "text") bytes += new TextEncoder().encode(p.text).length;
    }
    if (bytes >= limits.maxBytes) throw new Error(limits.tooLarge);
    if (pages && !Number.isFinite(previous.pages)) throw new Error(limits.unknownPreviousPages);
    if (pages && previous.pages + pages > limits.maxPages) throw new Error(limits.tooManyPages);
  }
  return parts.length ? parts : null;
}
