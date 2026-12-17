import { checkClaudeDocumentLimits, unknownPdfPages } from "./document-limits.ts";
import { pdfPageCount } from "@terret/platform/pdf";
import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import type { SDKRateLimitInfo, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { FileChange, Item, RateLimitWindow, TodoEntry, ToolKind, UserInput, UserInputOptions } from "@terret/protocol";
import { checkAttachmentSize, decodeDocumentText, documentMediaType, type DocumentUsage } from "@terret/protocol";

type ContentBlockParam = Exclude<SDKUserMessage["message"]["content"], string>[number];

const IMAGE_TYPES: Record<string, "image/png" | "image/jpeg" | "image/gif" | "image/webp"> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

/**
 * Normalized input → an Agent SDK user message. Images are inlined as base64;
 * @-mentioned files use Claude Code's own `@path` syntax; skills are slash commands.
 */
export function toSdkUserMessage(input: UserInput, uuid: string, sessionId: string, priority?: "now" | "next" | "later", origin?: UserInputOptions["origin"], previous: DocumentUsage = { bytes: 0, pages: 0 }) {
  const fabric = origin === "fabric";
  const transcript = [...input];
  const content: ContentBlockParam[] = [];
  const prefix: string[] = [];
  let text = "";
  let pages = 0, documentBytes = previous.bytes;
  for (const [index, part] of input.entries()) {
    if (part.type === "text") {
      if (fabric) content.push({ type: "text", text: part.text });
      else text += (text ? "\n" : "") + part.text;
    } else if (part.type === "skill") {
      if (fabric) content.push({ type: "text", text: `/${part.name}` });
      else prefix.push(`/${part.name}`);
    } else if (part.type === "file") {
      if (fabric) throw new Error("Fabric deliveries must include file paths as text");
      text += (text ? " " : "") + `@${quotePath(part.path)}`;
    } else if (part.type === "document") {
      if (fabric) throw new Error("Fabric deliveries must include file paths as text");
      if (documentMediaType(part.name) !== part.mediaType) throw new Error(`The document type does not match ${part.name}.`);
      checkAttachmentSize(part.name, statSync(part.path).size);
      const pdf = part.mediaType === "application/pdf";
      const bytes = readFileSync(part.path);
      checkAttachmentSize(part.name, bytes.length);
      const count = pdf ? pdfPageCount(bytes) : undefined;
      if (pdf && count === undefined) throw unknownPdfPages(part.name);
      pages += count ?? 0;
      const source = pdf ? { type: "base64", media_type: "application/pdf", data: bytes.toString("base64") } as const
        : { type: "text", media_type: "text/plain", data: decodeDocumentText(bytes, part.name) } as const;
      const block = { type: "document", title: part.name, source } as const;
      content.push(block);
      const encodedBytes = Buffer.byteLength(JSON.stringify(block)) + 1;
      documentBytes += encodedBytes;
      checkClaudeDocumentLimits(documentBytes, pages ? previous.pages + pages : 0);
      transcript[index] = { ...part, pages: count, size: bytes.length, encodedBytes };
    } else if (/^https?:/.test(part.path)) {
      content.push({ type: "image", source: { type: "url", url: part.path } });
    } else {
      const media = IMAGE_TYPES[extname(part.path).toLowerCase()];
      if (!media) throw new Error(`Unsupported image type: ${part.path}`);
      content.push({ type: "image", source: { type: "base64", media_type: media, data: readFileSync(part.path).toString("base64") } });
    }
  }
  const fullText = [...prefix, text].filter(Boolean).join(" ");
  const firstText = input.find(part => part.type === "text");
  const literal = firstText?.literalSlash && /^\/\S/.test(fullText.trimStart());
  if (fullText) content.push({ type: "text", text: fullText });
  if (documentBytes) checkClaudeDocumentLimits(previous.bytes + Buffer.byteLength(JSON.stringify(content)), pages ? previous.pages + pages : 0);
  const message: SDKUserMessage = {
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
    uuid: uuid as SDKUserMessage["uuid"],
    session_id: sessionId,
    ...(priority ? { priority } : {}),
    ...(fabric || literal ? { client_composed: true } : {}),
  };
  return { message, input: transcript };
}

const quotePath = (p: string) => (/\s/.test(p) ? `"${p}"` : p);

// ── Tools ───────────────────────────────────────────────────────────

type Input = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : "");
const basename = (p: string) => p.split(/[\\/]/).pop() ?? p;

export function classifyTool(name: string, input: Input): { tool: ToolKind; title: string } {
  if (isAgentTool(name)) return { tool: "subagent", title: str(input.description) || str(input.subagent_type) || "Subagent" };
  if (isFileChangeTool(name)) return { tool: "edit", title: basename(str(input.file_path) || str(input.notebook_path)) || "file" };
  switch (name) {
    case "Bash":
    case "PowerShell":
      return { tool: "shell", title: str(input.command) || str(input.description) || name };
    case "Read":
      return { tool: "read", title: basename(str(input.file_path)) || "file" };
    case "Glob":
      return { tool: "search", title: str(input.pattern) };
    case "Grep":
      return { tool: "search", title: str(input.pattern) };
    case "WebFetch":
      return { tool: "fetch", title: str(input.url) };
    case "WebSearch":
      return { tool: "web_search", title: str(input.query) };
    case "Skill":
      return { tool: "other", title: str(input.skill) || str(input.command) || "Skill" };
    default:
      if (name.startsWith("mcp__")) {
        const [, server = "", tool = ""] = name.split("__");
        return { tool: "mcp", title: `${server} · ${tool}` };
      }
      return { tool: "other", title: name };
  }
}

/** Proposed changes, from a tool's input (used for approval prompts and in-progress items). */
export function changesFromInput(name: string, input: Input, notebooks = true): FileChange[] {
  if (notebooks && name === "NotebookEdit" && str(input.notebook_path)) {
    return [{ path: str(input.notebook_path), kind: "update", movePath: null, diff: "" }];
  }
  const path = str(input.file_path);
  if (name === "Write" && path) {
    return [{ path, kind: "add", movePath: null, diff: unified(path, null, str(input.content)) }];
  }
  if (name === "Edit" && path) {
    return [{ path, kind: "update", movePath: null, diff: unified(path, str(input.old_string), str(input.new_string)) }];
  }
  return [];
}

type StructuredPatch = { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] }[];

/** Actual changes, from Edit/Write's `tool_use_result` (exact hunks from Claude Code). */
export function changesFromResult(name: string, result: unknown): FileChange[] | null {
  if (name !== "Edit" && name !== "Write") return null;
  const r = result as { filePath?: string; structuredPatch?: StructuredPatch; type?: string; content?: string; originalFile?: string | null } | null;
  if (!r?.filePath) return null;
  const kind = name === "Write" && (r.type === "create" || r.originalFile === null) ? "add" : "update";
  if (r.structuredPatch?.length) {
    const body = r.structuredPatch
      .map((h) => `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@\n${h.lines.join("\n")}`)
      .join("\n");
    return [{ path: r.filePath, kind, movePath: null, diff: `--- a/${r.filePath}\n+++ b/${r.filePath}\n${body}` }];
  }
  if (kind === "add" && typeof r.content === "string") {
    return [{ path: r.filePath, kind, movePath: null, diff: unified(r.filePath, null, r.content) }];
  }
  return null;
}

/** A whole-hunk diff of two snippets (no line numbers known). */
function unified(path: string, before: string | null, after: string): string {
  const minus = before === null ? [] : before.split("\n").map((l) => `-${l}`);
  const plus = after.split("\n").map((l) => `+${l}`);
  const header = before === null ? `--- /dev/null\n+++ b/${path}` : `--- a/${path}\n+++ b/${path}`;
  return `${header}\n@@ -${before === null ? 0 : 1},${minus.length} +1,${plus.length} @@\n${[...minus, ...plus].join("\n")}`;
}

export function todosFrom(input: Input): TodoEntry[] {
  const todos = Array.isArray(input.todos) ? (input.todos as { content?: string; status?: string; activeForm?: string }[]) : [];
  return todos.map((t) => ({
    text: str(t.content),
    status: t.status === "in_progress" || t.status === "completed" ? t.status : "pending",
    ...(str(t.activeForm) && { active: str(t.activeForm) }),
  }));
}

/** tool_result content → display text. */
export function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content == null ? "" : JSON.stringify(content);
  return content
    .map((c: { type?: string; text?: string }) => (c.type === "text" ? (c.text ?? "") : c.type === "image" ? "[image]" : ""))
    .filter(Boolean)
    .join("\n");
}

export function toolItem(id: string, turnId: string | null, name: string, input: Input, startedAt: number | null, notebooks = false): Extract<Item, { kind: "tool" }> {
  const { tool, title } = classifyTool(name, input);
  const { command, description, ...rest } = input;
  const hasCommand = tool === "shell" && typeof command === "string";
  const rawSummary = typeof description === "string" && description.trim() ? description.trim() : undefined;
  const summary = hasCommand ? rawSummary : undefined;
  const displayParameters = hasCommand
    ? (Object.keys(rest).length ? rest : undefined)
    : tool === "subagent" && rawSummary ? rest : undefined;
  const path = (tool === "read" || tool === "edit") && (str(input.file_path) || str(input.notebook_path));
  return {
    ...(path && { displayPaths: [path] }),
    ...(summary && { summary }),
    ...(displayParameters !== undefined && { displayParameters }),
    ...(hasCommand && { command: { text: command, language: name === "PowerShell" ? "powershell" : "shellscript" } }),
    id,
    turnId,
    kind: "tool",
    tool,
    name,
    title,
    input,
    status: "in_progress",
    startedAt,
    completedAt: null,
    output: null,
    exitCode: null,
    durationMs: null,
    changes: changesFromInput(name, input, notebooks),
  };
}

export const SPECIAL_TOOLS = ["TodoWrite", "ExitPlanMode", "AskUserQuestion"] as readonly string[];
export const isAgentTool = (name: string) => name === "Agent" || name === "Task";
export const isFileChangeTool = (name: string) => name === "Edit" || name === "Write" || name === "NotebookEdit";

type Block = { type: string; text?: string; thinking?: string; id?: string; name?: string; input?: unknown };
type ItemTiming = Pick<Item, "id" | "turnId" | "startedAt" | "completedAt" | "status">;

/** The caller supplies event timing and identity from the live stream or transcript. */
export function blockToItem(block: Block, row: ItemTiming,
  { messageId, draft, notebooks, special }: { messageId?: string; draft?: boolean; notebooks?: boolean; special?: "live" | "history" } = {}): Item | undefined {
  if (block.type === "text") return { ...row, kind: "assistant_message", text: block.text ?? "",
    ...(messageId && { messageId }), ...(draft && { draft: true }) };
  if (block.type === "thinking") return { ...row, kind: "reasoning", text: block.thinking ?? "" };
  const { id, name } = block;
  if (block.type !== "tool_use" || !id || !name) return;
  const input = (block.input ?? {}) as Input;
  if (special) {
    switch (name) {
      case "TodoWrite":
        return { ...row, id: special === "live" ? "todo-" + (row.turnId ?? "session") : id,
          kind: "todo", explanation: null, entries: todosFrom(input) };
      case "ExitPlanMode":
        if (typeof input.plan === "string" && (special === "history" || input.plan))
          return { ...row, id, kind: "plan", text: input.plan };
        return;
      case "AskUserQuestion":
        return;
    }
  }
  return { ...toolItem(id, row.turnId, name, input, row.startedAt, notebooks), status: special === "history" ? "interrupted" : "in_progress" };
}

export function toolResultPatch(item: Item, content: unknown, status: Item["status"], structured: unknown,
  completedAt: number | null, includeDuration = false): Item | undefined {
  if (item.kind === "plan") return { ...item, status: status === "failed" ? "declined" : status, completedAt };
  if (item.kind !== "tool") return;
  return { ...item, status, output: toolResultText(content), changes: changesFromResult(item.name, structured) ?? item.changes,
    completedAt, ...(includeDuration && { durationMs: item.startedAt && completedAt ? completedAt - item.startedAt : null }) };
}


const LIMIT_LABELS: Record<string, string> = {
  five_hour: "5-hour",
  seven_day: "Weekly",
  seven_day_opus: "Weekly (Opus)",
  seven_day_sonnet: "Weekly (Sonnet)",
  seven_day_overage_included: "Weekly",
  overage: "Extra usage",
};

/** One rate-limit event describes one window; the session merges them by label. */
export function mapRateLimit(info: SDKRateLimitInfo): RateLimitWindow | null {
  if (!info.rateLimitType || info.utilization === undefined) return null;
  return {
    label: LIMIT_LABELS[info.rateLimitType] ?? info.rateLimitType,
    // Reported as a 0–1 fraction.
    usedPercent: Math.round(info.utilization * 1000) / 10,
    // Reported in seconds since epoch.
    resetsAt: info.resetsAt === undefined ? null : info.resetsAt * 1000,
  };
}
