import { formatDuration } from "../ui/format-duration.ts";
import type { Item, PendingRequest, ToolKind, TurnCompletion } from "@terret/protocol";

export type Tool = Extract<Item, { kind: "tool" }>;
export type Work = Extract<Item, { kind: "tool" | "reasoning" }>;

/** The CLI's own duration first, then the span from the first to the last foreground item. */
export function turnDuration(items: readonly Item[], completion?: TurnCompletion): number | undefined {
  const native = completion?.durationMs;
  if (native != null && Number.isFinite(native) && native >= 0) return native;
  const foreground = items.filter(item => item.kind === "tool" || item.kind === "reasoning" ||
    item.kind === "user_message" || item.kind === "assistant_message");
  const start = foreground[0]?.startedAt, end = foreground.at(-1)?.completedAt;
  return completion && start != null && end != null && end >= start ? end - start : undefined;
}

export function finishedLabel(outcome: TurnCompletion["outcome"] | undefined, duration: number | undefined, steps: number) {
  if (duration === undefined) return `Worked · ${steps} step${steps === 1 ? "" : "s"}`;
  const time = formatDuration(duration);
  return outcome === "interrupted" ? `Stopped after ${time}` : outcome === "failed" ? `Failed after ${time}` : `Worked for ${time}`;
}

const list = new Intl.ListFormat("en");
const TOOL_WORDS: Record<ToolKind, [past: string, present: string, object: string, plural: string, standalone?: [past: string, present: string]]> = {
  edit: ["edited", "editing", "file", "files"],
  shell: ["ran", "running", "command", "commands"],
  read: ["read", "reading", "file", "files"],
  search: ["ran", "running", "search", "searches", ["searched", "searching"]],
  web_search: ["ran", "running", "web search", "web searches", ["searched the web", "searching the web"]],
  list: ["listed", "listing", "folder", "folders"],
  fetch: ["fetched", "fetching", "page", "pages"],
  mcp: ["used", "using", "connected tool", "connected tools"],
  subagent: ["delegated", "delegating", "task", "tasks"],
  image: ["viewed", "viewing", "image", "images"],
  other: ["called", "calling", "tool", "tools", ["used", "using"]],
};

export function toolSubject(item: Tool) {
  if (item.command) return item.command.text;
  if (item.title !== item.name || item.tool === "other" || item.tool === "mcp" || item.tool === "subagent") return item.title;
  const paths = pathsOf(item);
  return paths.length === 1 ? paths[0]! : "";
}

export function toolVerb(kind: ToolKind, live: boolean) {
  const words = TOOL_WORDS[kind];
  const verb = (words[4] ?? words)[live ? 1 : 0];
  return verb[0]!.toUpperCase() + verb.slice(1);
}

/** History can deliver completed commands before earlier, slower peers. Keep un-timed details in place. */
export function callsInStartOrder<T extends Work>(calls: readonly T[]): T[] {
  const timed = (item: Work) => item.kind === "tool" && (item.tool === "shell" || item.command !== undefined) && item.startedAt != null;
  const commands = calls.filter(timed).sort((a, b) => a.startedAt! - b.startedAt!);
  let index = 0;
  return calls.map(item => timed(item) ? commands[index++]! : item);
}

export function toolOutcome(call: Tool) {
  if (call.status === "declined") return call.tool === "edit" ? "Denied" : "Declined";
  if (call.status === "interrupted") return "Stopped";
  if (call.status === "failed" || (call.exitCode != null && call.exitCode !== 0)) return "Failed";
}

export function relativePath(path: string, cwd?: string) {
  const normalized = path.replaceAll("\\", "/");
  if (!cwd) return normalized;
  const root = cwd.replaceAll("\\", "/").replace(/\/+$/, "") + "/";
  const windows = /^[a-z]:|^\/\//i.test(root);
  return (windows ? normalized.toLowerCase().startsWith(root.toLowerCase()) : normalized.startsWith(root))
    ? normalized.slice(root.length) : normalized;
}

const pathsOf = (call: Tool) => call.changes.length ? call.changes.map(change => change.path) : call.displayPaths ?? [];

/** Summarize activity counts, then list any failures. */
export function countsLabel(work: readonly Item[], live = false, cwd?: string): string {
  const calls = work.filter((item): item is Tool => item.kind === "tool");
  if (!calls.length) return live ? "Thinking" : "Thought";
  const parts: string[] = [];
  for (const kind of Object.keys(TOOL_WORDS) as ToolKind[]) {
    const group = calls.filter(call => call.tool === kind && (kind !== "edit" || call.status === "completed"));
    if (!group.length) continue;
    const [past, present, object, plural] = TOOL_WORDS[kind];
    const paths = [...new Set(group.flatMap(pathsOf).map(path => relativePath(path, cwd)))];
    // A lone edited or read file reads better by its path than as "1 file".
    const named = calls.length === group.length && paths.length === 1 && (kind === "edit" || kind === "read") ? paths[0] : undefined;
    const count = kind === "edit" || kind === "read" ? paths.length || group.length : group.length;
    parts.push(`${live ? present : past} ${named ?? `${count} ${count === 1 ? object : plural}`}`);
  }
  if (calls.some(call => call.tool === "edit" && call.status === "in_progress")) parts.push("editing");
  const sentence = list.format(parts);
  const failures = (["Failed", "Denied", "Declined", "Stopped"] as const).flatMap(word => {
    const count = calls.filter(call => toolOutcome(call) === word).length;
    return count ? [`${count} ${word.toLowerCase()}`] : [];
  });
  return [sentence && sentence[0]!.toUpperCase() + sentence.slice(1), ...failures].filter(Boolean).join(", ");
}

export function boldHeading(text: string, latest = false) {
  const matches = text.matchAll(/^\s*\*\*([^*\n]+)\*\*/gm);
  if (latest) return [...matches].at(-1)?.[1]?.trim();
  const first = matches.next().value;
  return first?.index === 0 ? first[1] : undefined;
}

/** Use the latest bold reasoning heading since the last prompt as the live status. */
function reasoningTopic(items: readonly Item[]) {
  for (const item of items.toReversed()) {
    if (item.kind === "user_message") return undefined;
    if (item.kind !== "reasoning") continue;
    const topic = boldHeading(item.text, true);
    if (topic) return topic;
  }
  return undefined;
}

/** The task list’s active task supplies the working label. */
function activeTask(items: readonly Item[]) {
  const list = items.findLast(item => item.kind === "todo");
  return list?.kind === "todo" ? list.entries.find(entry => entry.status === "in_progress")?.active : undefined;
}

/** What a running turn is doing right now, for its live row. */
export function activityLabel(items: readonly Item[], requests: readonly PendingRequest[]): string {
  const request = requests[0];
  if (request) return request.kind === "question" || request.kind === "mcp_elicitation" ? "Waiting for your answer" : "Waiting for your approval";
  const latest = items.findLast(item => item.kind !== "notice" && item.kind !== "user_message");
  if (latest?.status !== "in_progress") return "Working";
  if (latest.kind === "tool") {
    const running = items.filter((item): item is Tool => item.kind === "tool" && item.status === "in_progress");
    if (running.length > 1) return countsLabel(running, true);
    const said = (latest.partialInput === undefined ? latest.summary?.trim() || undefined : undefined) ?? reasoningTopic(items) ?? activeTask(items);
    if (said) return said;
    const subject = toolSubject(latest).split("\n", 1)[0];
    return `${latest.partialInput !== undefined ? latest.name : toolVerb(latest.tool, true)} ${subject}`.trim();
  }
  if (latest.kind === "reasoning") return reasoningTopic(items) ?? activeTask(items) ?? "Thinking";
  if (latest.kind === "assistant_message") return "Writing";
  return "Working";
}
