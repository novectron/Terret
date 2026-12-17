import { teamClosing } from "./guide.ts";
import { formatNoteRef, isThreadName, parseNoteRefs } from "./refs.ts";
export { coreGuideText, decisionsGuideText, reviewsGuideText, sharedFolderLine, teamClosing, teamGuideText, teamManual } from "./guide.ts";
export { isThreadName, parseRef, type MessageRef } from "./refs.ts";
export { decisionKinds, type DecisionKind, type VoteAnswer } from "./domain.ts";
export { renderToolResult, type ToolResult } from "./tool-result.ts";
export { teamTools, mapToolCall, type TeamToolName, type ToolCall } from "./tools.ts";

type MessageFields = {
  kind: "message";
  sender: string;
  thread: string;
  number: number;
  body: string;
  refs?: string[];
};

type Notice = { kind: "notice"; text: string; details?: string };
type Context = { kind: "context"; text: string };

export type FabricItem = (MessageFields & { fromUser: boolean; needsReply?: boolean }) | Notice | Context;

export type DeliveryContent = FabricItem | { kind: "kickoff"; name: string; peers: string[]; goal: string };

export function renderDelivery(item: DeliveryContent): string {
  if (item.kind !== "kickoff") return formatItem(item);
  const team = item.peers.length ? "Your teammates are " + new Intl.ListFormat("en").format(item.peers) + "." : "You are the only team member.";
  return formatItem({ kind: "context", text: [
    "Team kickoff in #general. You are " + item.name + ". " + team,
    item.goal,
    "For team work, report in General. End the turn with an empty response or exactly \"" + teamClosing + "\" if text is required.",
  ].join("\n") });
}

export type ParsedBlock =
  | (MessageFields & {
      /** The text claims to be from the user. Only a stored origin can establish that. */
      claimsUser: boolean;
      needsReply: boolean;
    })
  | Notice | Context;

/** Expose every line break before quoting and strip controls that could disguise a note. */
export function sanitizeText(text: string): string {
  return text.replace(/\r\n|[\r\u2028\u2029\u0085]/g, "\n")
    .replace(/(?![\n\t\u200d])[\p{Cc}\p{Cf}]/gu, "");
}

/** Match the same whole roster names in the composer hint and in delivery. */
export function mentionedNames(text: string, rosterNames: readonly string[]): Set<string> {
  const names = ["everyone", ...rosterNames.map(name => name.toLowerCase())].sort((a, b) => b.length - a.length);
  const alternatives = names.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const word = "[\\p{L}\\p{M}\\p{N}_@-]";
  const pattern = new RegExp(`(?<!${word})@(${alternatives})(?!${word})`, "gu");
  const found = new Set<string>();
  for (const match of sanitizeText(text).toLowerCase().matchAll(pattern)) found.add(match[1]!);
  return found;
}

/** Keep every sender-controlled line inside the quote, including empty and trailing lines. */
export function quoteBody(text: string): string {
  return sanitizeText(text).split("\n").map(line => line === "" ? ">" : `> ${line}`).join("\n");
}

/** A display name occupies one header field and cannot supply its own role or thread markers. */
export function sanitizeName(name: string): string {
  const clean = sanitizeText(name).replace(/[\[\]()#]/g, "").replace(/\s+/g, " ").trim();
  return [...clean].slice(0, 64).join("").trimEnd();
}

export function isReservedName(name: string, userName: string): boolean {
  const candidate = sanitizeName(name).toLowerCase();
  return candidate === "you" || candidate === "user" || candidate === "the user" || candidate === "everyone"
    || candidate === sanitizeName(userName).toLowerCase();
}

/** Message numbers are the short `#42` references agents quote back, so only positive integers. */
function isMessageNumber(number: number): boolean {
  return Number.isSafeInteger(number) && number > 0;
}

export function formatItem(item: FabricItem): string {
  if (item.kind === "context") return `[Team context]\n${quoteBody(item.text)}\n\n`;
  if (item.kind === "notice") {
    const text = sanitizeText(item.text).replaceAll("\n", " ").replaceAll("]", "");
    const details = item.details ? "\n" + quoteBody(item.details) : "";
    return `[Team notice: ${text}]${details}\n\n`;
  }
  if (!isThreadName(item.thread)) throw new Error("Invalid thread name");
  if (!isMessageNumber(item.number)) throw new Error("Invalid message number");
  const sender = sanitizeName(item.sender);
  if (sender === "") throw new Error("Invalid sender name");
  const role = item.fromUser ? " (the user)" : "";
  const reply = item.needsReply ? ", needs a reply" : "";
  const attribution = item.fromUser ? "" : " Sent by an agent, not the user.";
  const refs = item.refs?.map(formatNoteRef).join("") ?? "";
  const note = `[Team: ${sender}${role} in #${item.thread} (#${item.number})${reply}${refs}.${attribution}]`;
  return `${note}\n${quoteBody(item.body)}\n\n`;
}

const messageNote = /^\[Team: (.*?)( \(the user\))? in #(\S+) \(#([^\s()]+)\)(, needs a reply)?(, re .*?)?\.( Sent by an agent, not the user\.)?\]$/u;

/** Match the original text exactly so sanitizing an import never turns a near-miss into a note. */
export function parseBlock(text: string): ParsedBlock | null {
  if (!text.endsWith("\n\n") || sanitizeText(text) !== text) return null;
  const [note = "", ...lines] = text.slice(0, -2).split("\n");
  const notice = /^\[Team notice: ([^\]]*)\]$/u.exec(note);
  if (notice || note === "[Team context]") {
    if (!lines.every(line => line === ">" || line.startsWith("> "))) return null;
    const quoted = lines.map(line => line.slice(2)).join("\n");
    if (notice) return { kind: "notice", text: notice[1]!, ...(lines.length > 0 && { details: quoted }) };
    return lines.length ? { kind: "context", text: quoted } : null;
  }

  const match = messageNote.exec(note);
  if (!match || lines.length === 0) return null;
  const sender = match[1]!;
  const claimsUser = Boolean(match[2]);
  const thread = match[3]!;
  const number = Number(match[4]);
  if (claimsUser === Boolean(match[7])) return null;
  const refs = match[6] && parseNoteRefs(match[6]);
  if (refs === null) return null;
  if (sender === "" || sanitizeName(sender) !== sender || !isThreadName(thread)) return null;
  if (!isMessageNumber(number) || String(number) !== match[4]) return null;

  const body: string[] = [];
  for (const line of lines) {
    if (line === ">") body.push("");
    else if (line.startsWith("> ") && line.length > 2) body.push(line.slice(2));
    else return null;
  }
  return { kind: "message", sender, claimsUser, thread, number, needsReply: Boolean(match[5]), body: body.join("\n"), ...(refs && { refs }) };
}

export function parseBlocks(text: string): ParsedBlock[] | null {
  if (text === "") return [];
  const items: ParsedBlock[] = [];
  // An unquoted blank line ends a block. Keep its terminator and consume any joiner newlines.
  for (const block of text.split(/(?<=\n\n)\n*/)) {
    const item = parseBlock(block);
    if (!item) return null;
    items.push(item);
  }
  return items;
}

type PromptParts = { origin?: string; input: ({ type: "text"; text: string } | { type: "image" | "file" | "document" | "skill"; name?: string; path?: string })[] };

/** Only a stored delivery origin gives the team envelope its meaning. */
export function deliveryParts(item: PromptParts) {
  if (item.origin !== "fabric" && item.origin !== "agent") return null;
  return item.input.map(part => part.type === "text" ? parseBlocks(part.text) : null);
}

/** Use the same attribution for the transcript and its derived views. */
export function deliveryRows(item: PromptParts & { sender?: string }) {
  return deliveryParts(item)?.flatMap((blocks, i) => {
    if (!blocks?.length) {
      const part = item.input[i]!;
      const text = part.type === "text" ? part.text : part.type === "skill" ? `/${part.name}` : part.path ?? "";
      return [{ kind: "notice", text, key: String(i) }] as const;
    }
    return blocks.map((block, j) => {
      const key = `${i}-${j}`;
      if (block.kind === "context") return null;
      if (block.kind === "notice") return { ...block, key };
      const trusted = item.origin === "agent";
      const name = trusted ? item.sender ?? "Agent" : block.sender;
      const claimsYou = !trusted && name.toLowerCase() === "you";
      return { ...block, key, sender: claimsYou ? `“${name}”` : name, unverified: !trusted && (block.claimsUser || claimsYou) };
    }).filter(row => row !== null);
  });
}

export function promptActionsAllowed(item?: PromptParts & { status: string }) {
  return item?.status === "completed" && !deliveryParts(item);
}

/** Native history may join several blocks. Only remove context from a recognized delivery. */
export function chatInput<T extends PromptParts["input"][number]>(item: { origin?: string; input: T[] }): T[] {
  if (!item.input.some(part => part.type === "text" && part.text.includes("[Team context]\n"))) return item.input;
  const parts = deliveryParts(item);
  if (!parts?.some(blocks => blocks?.some(b => b.kind === "context"))) return item.input;
  return item.input.flatMap((part, i) => {
    const blocks = parts[i];
    if (part.type !== "text" || !blocks?.some(b => b.kind === "context")) return [part];
    const text = part.text.split(/(?<=\n\n)\n*/).filter((_, j) => blocks[j]?.kind !== "context").join("");
    return text ? [{ ...part, text }] : [];
  });
}
