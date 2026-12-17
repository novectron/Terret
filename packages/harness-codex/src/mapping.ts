import type { SessionConfig } from "@terret/harness-api";
import type { FileChange, InputPart, Item, ItemStatus, QuestionItem, QuestionSpec, TodoEntry, ToolKind, Usage, UserInput as NormalizedInput } from "@terret/protocol";
import type { CommandAction, FileUpdateChange, ThreadItem, ThreadTokenUsage, TurnPlanStep, UserInput as CodexInput,
  RateLimitSnapshot } from "./generated/protocol.ts";
import type { RateLimitWindow } from "@terret/protocol";
import { documentMediaType } from "@terret/protocol";
import { documentPath, retainMention, type DocumentCopies } from "./document-path.ts";

export type AttachmentPreviews = Map<string, Extract<InputPart, { type: "document" | "image" }>>;

type Attachments = { cwd: string; previews: AttachmentPreviews; copies: DocumentCopies; store?: NonNullable<SessionConfig["documents"]>["copies"] };

/** Normalized input → Codex `UserInput[]`. Mentions use Codex's native `mention` type. */
export function toCodexInput(input: NormalizedInput, fabric = false, attachments?: Attachments): CodexInput[] {
  const parts: InputPart[] = [];
  for (const part of input) {
    if (!fabric && part.type === "text" && part.mentions) {
      for (const [name, path] of Object.entries(part.mentions)) parts.push({ type: "file", name, path });
    }
    parts.push(part);
  }
  return parts.map((part): CodexInput => {
    switch (part.type) {
      case "text":
        return { type: "text", text: part.text, text_elements: [] };
      case "image":
        if (part.name) attachments?.previews.set(part.path, part);
        return /^(https?:|data:)/.test(part.path) ? { type: "image", url: part.path } : { type: "localImage", path: part.path };
      case "document": {
        if (fabric) throw new Error("Fabric deliveries must include file paths as text");
        if (!attachments) throw new Error("Codex needs a session folder to attach a document.");
        const path = documentPath(part, attachments.cwd, attachments.copies, attachments.store);
        attachments.previews.set(path + "\0" + part.name, part);
        return { type: "mention", name: part.name, path };
      }
      case "file":
        if (fabric) throw new Error("Fabric deliveries must include file paths as text");
        if (attachments) retainMention(part.path, attachments.copies, attachments.store);
        return { type: "mention", name: part.name ?? basename(part.path), path: part.path };
      case "skill":
        if (!part.path) throw new Error(`Select the Codex skill ${part.name} from the command list.`);
        return { type: "skill", name: part.name, path: part.path };
    }
  });
}

function fromCodexInput(content: CodexInput[], previews?: AttachmentPreviews, imported = false): NormalizedInput {
  const parts: InputPart[] = [];
  for (const c of content) {
    if (c.type === "text") parts.push({ type: "text", text: c.text });
    else if (c.type === "localImage") parts.push(previews?.get(c.path) ?? { type: "image", path: c.path });
    else if (c.type === "image" && "url" in c) parts.push({ type: "image", path: c.url });
    else if (c.type === "mention") {
      const preview = previews?.get(c.path + "\0" + c.name);
      const name = c.name || basename(c.path);
      const inline = content.some(part => part.type === "text" && part.text.includes("@" + name));
      const document = imported && !preview && (!inline || /\.pdf$/i.test(c.path)) ? importedDocument(c.path, name) : undefined;
      parts.push(preview ?? document ?? { type: "file", path: c.path, ...(name !== basename(c.path) && { name }) });
    }
    else if (c.type === "skill") parts.push({ type: "skill", name: c.name, path: c.path });
  }
  // Native transcripts keep the selected name and path separately from the prompt text.
  const picked = new Set<InputPart>();
  for (const file of parts) {
    if (file.type !== "file") continue;
    const name = file.name ?? basename(file.path);
    for (const part of parts) {
      if (part.type === "text" && part.text.includes("@" + name)) {
        part.mentions = { ...part.mentions, [name]: file.path };
        picked.add(file);
      }
    }
  }
  return parts.length ? parts.filter(part => !picked.has(part)) : [{ type: "text", text: "" }];
}

const basename = (p: string) => p.split(/[\\/]/).pop() ?? p;

/** Codex uses mentions for attachments. Inline @ references still open in the file inspector. */
function importedDocument(path: string, name: string): InputPart | undefined {
  try {
    const mediaType = documentMediaType(basename(path));
    return { type: "document", path, name, mediaType };
  } catch { return undefined; }
}

function status(s: string | undefined | null, fallback: ItemStatus): ItemStatus {
  switch (s) {
    case "inProgress":
      return "in_progress";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "declined":
      return "declined";
    default:
      return fallback;
  }
}

function toolKindForCommand(actions: CommandAction[]): ToolKind {
  if (actions.length === 0) return "shell";
  if (actions.every((a) => a.type === "read")) return "read";
  if (actions.every((a) => a.type === "listFiles")) return "list";
  if (actions.every((a) => a.type === "search")) return "search";
  return "shell";
}

/**
 * Codex on Windows reports commands wrapped in their shell invocation, e.g.
 * `"C:\...\powershell.exe" -Command 'git status'`. Show the inner command.
 */
export function commandDisplay(command: string) {
  const m = /^\s*"?[^"]*?(powershell|pwsh|cmd|bash|zsh|sh)(?:\.exe)?"?\s+(?:-NoProfile\s+|-NoLogo\s+)*(?:-Command|-lc|-c|\/c)\s+([\s\S]+)$/i.exec(command);
  if (!m?.[2]) return { text: command, language: "" };
  const shell = m[1]!.toLowerCase();
  let inner = m[2].trim();
  if (inner.startsWith("'") && inner.endsWith("'")) {
    inner = inner.slice(1, -1);
    if (shell === "pwsh" || shell === "powershell") inner = inner.replaceAll("''", "'");
  } else if (inner.startsWith('"') && inner.endsWith('"')) {
    inner = inner.slice(1, -1);
    if (["bash", "zsh", "sh"].includes(shell)) inner = inner.replace(/\\(["\\$`\n])/g, (_, c: string) => c === "\n" ? "" : c);
  }
  return { text: inner, language: shell === "pwsh" || shell === "powershell" ? "powershell" : shell === "cmd" ? "bat" : "shellscript" };
}

export function mapChanges(changes: FileUpdateChange[]): FileChange[] {
  return changes.map((c) => ({
    path: c.path,
    kind: c.kind.type,
    movePath: c.kind.type === "update" ? c.kind.move_path : null,
    diff: c.diff,
  }));
}

function summarizePaths(paths: string[]): string {
  if (paths.length === 0) return "files";
  const first = basename(paths[0] ?? "");
  return paths.length === 1 ? first : `${first} and ${paths.length - 1} more`;
}

function stringifyContent(content: unknown[]): string {
  return content
    .map((c) => {
      if (c && typeof c === "object" && "text" in c && typeof (c as { text: unknown }).text === "string") {
        return (c as { text: string }).text;
      }
      return JSON.stringify(c);
    })
    .join("\n");
}

/**
 * Codex ThreadItem → normalized Item. `phase` says which notification carried it,
 * for items whose payload has no status of its own. Returns null for items with
 * no user-facing meaning.
 */
export function mapItem(item: ThreadItem, turnId: string | null, phase: "started" | "completed", teamMember = false, previews?: AttachmentPreviews, imported = false): Item | null {
  const base = {
    id: item.id,
    turnId,
    startedAt: item.startedAtMs ?? null,
    completedAt: item.completedAtMs ?? null,
  };
  const phaseStatus: ItemStatus = phase === "started" ? "in_progress" : "completed";

  switch (item.type) {
    case "userMessage":
      // A team steer can return its transcript id before the native item arrives.
      return { ...base, id: (teamMember && item.clientId) || item.id, kind: "user_message", status: "completed", input: fromCodexInput(item.content, previews, imported) };
    case "agentMessage":
      return { ...base, kind: "assistant_message", status: phaseStatus, text: item.text,
        finalAnswer: item.phase == null ? undefined : item.phase === "final_answer" };
    case "reasoning": {
      return { ...base, kind: "reasoning", status: phaseStatus, text: item.summary.join("\n\n"),
        ...(item.content.length && { rawContent: item.content }) };
    }
    case "plan":
      return { ...base, kind: "plan", status: phaseStatus, text: item.text };
    case "commandExecution": {
      const command = commandDisplay(item.command);
      return {
        ...base,
        kind: "tool",
        tool: toolKindForCommand(item.commandActions),
        name: "commandExecution",
        title: command.text,
        command,
        displayParameters: { cwd: item.cwd },
        displayPaths: item.commandActions.flatMap(action => action.type === "read" ? [action.path] : []),
        input: { command: item.command, cwd: item.cwd, actions: item.commandActions },
        status: status(item.status, phaseStatus),
        output: item.aggregatedOutput,
        exitCode: item.exitCode,
        durationMs: item.durationMs,
        changes: [],
      };
    }
    case "fileChange": {
      const changes = mapChanges(item.changes);
      return {
        ...base,
        kind: "tool",
        tool: "edit",
        name: "fileChange",
        title: summarizePaths(changes.map((c) => c.path)),
        status: status(item.status, phaseStatus),
        output: null,
        exitCode: null,
        durationMs: null,
        changes,
      };
    }
    case "mcpToolCall":
      return {
        ...base,
        kind: "tool",
        tool: "mcp",
        name: `${item.server}.${item.tool}`,
        title: `${item.server} · ${item.tool}`,
        input: item.arguments,
        status: status(item.status, phaseStatus),
        output: item.error ? item.error.message : item.result ? stringifyContent(item.result.content) : null,
        exitCode: null,
        durationMs: item.durationMs,
        changes: [],
      };
    case "dynamicToolCall":
      return {
        ...base,
        kind: "tool",
        tool: "other",
        name: item.namespace ? `${item.namespace}.${item.tool}` : item.tool,
        title: item.tool,
        input: item.arguments,
        status: item.success === false ? "failed" : status(item.status, phaseStatus),
        output: item.contentItems ? stringifyContent(item.contentItems) : null,
        exitCode: null,
        durationMs: item.durationMs,
        changes: [],
      };
    case "collabAgentToolCall":
      return {
        ...base,
        kind: "tool",
        tool: "subagent",
        name: item.tool,
        title: item.prompt ? item.prompt.split("\n")[0]!.slice(0, 120) : item.tool,
        input: { tool: item.tool, prompt: item.prompt, model: item.model, receivers: item.receiverThreadIds },
        status: status(item.status, phaseStatus),
        output: null,
        exitCode: null,
        durationMs: null,
        changes: [],
      };
    case "subAgentActivity":
      return {
        ...base,
        kind: "tool",
        tool: "subagent",
        name: "subAgentActivity",
        title: `${item.agentPath} ${item.kind}`,
        input: { agentThreadId: item.agentThreadId, model: item.model },
        status: phaseStatus,
        output: null,
        exitCode: null,
        durationMs: null,
        changes: [],
      };
    case "webSearch":
      return {
        ...base,
        kind: "tool",
        tool: "web_search",
        name: "webSearch",
        title: (item.action?.type === "search" && item.action.queries?.length ? item.action.queries.join(" · ") : item.query) ||
          (item.action?.type === "openPage" ? (item.action.url ?? "web page") : "Web search"),
        input: item.action,
        status: phaseStatus,
        output: null,
        exitCode: null,
        durationMs: null,
        changes: [],
      };
    case "imageView":
      return { ...base, kind: "tool", tool: "image", name: "imageView", title: basename(item.path), input: { path: item.path }, status: phaseStatus, output: null, exitCode: null, durationMs: null, changes: [] };
    case "imageGeneration":
      return {
        ...base,
        kind: "tool",
        tool: "image",
        name: "imageGeneration",
        title: item.revisedPrompt ?? "Generate image",
        input: { savedPath: item.savedPath ?? null },
        status: item.failure ? "failed" : phaseStatus,
        output: item.savedPath ?? null,
        exitCode: null,
        durationMs: null,
        changes: [],
      };
    case "sleep":
      return { ...base, kind: "tool", tool: "other", name: "sleep", title: `Wait ${Math.round(item.durationMs / 1000)}s`, status: phaseStatus, output: null, exitCode: null, durationMs: item.durationMs, changes: [] };
    case "contextCompaction":
      return { ...base, kind: "compaction", status: phaseStatus };
    case "enteredReviewMode":
      return { ...base, kind: "notice", level: "info", status: "completed", text: /^reviewing\b/i.test(item.review) ? item.review : `Reviewing: ${item.review}` };
    case "exitedReviewMode":
      return { ...base, kind: "notice", level: "info", status: "completed", text: item.review, reviewFindings: true };
    default:
      return null;
  }
}

/** Keep the message and its questions independently addressable, including in native history. */
export function questionItem(turnId: string, itemId: string, questions: QuestionSpec[]): QuestionItem {
  return { kind: "question", id: "question:" + JSON.stringify([turnId, itemId]), turnId, questions,
    status: "completed", startedAt: null, completedAt: null, delivery: "open" };
}

export function messageQuestion(item: ThreadItem, turnId: string | null): QuestionItem | undefined {
  if (!turnId || item.type !== "agentMessage" || !item.questions?.length) return;
  return questionItem(turnId, item.id, item.questions.map((q, i) => ({
    id: String(i), header: "", question: q.title, allowOther: true, secret: false, multiSelect: false,
    options: (q.options ?? []).map(label => ({ label, description: "" })),
  })));
}

export function mapPlan(steps: TurnPlanStep[]): TodoEntry[] {
  return steps.map((s) => ({
    text: s.step,
    status: s.status === "inProgress" ? "in_progress" : s.status,
  }));
}

export function mapUsage(u: ThreadTokenUsage): Usage {
  return {
    inputTokens: u.total.inputTokens,
    cachedInputTokens: u.total.cachedInputTokens,
    outputTokens: u.total.outputTokens,
    reasoningTokens: u.total.reasoningOutputTokens,
    totalTokens: u.total.totalTokens,
    // A recomputed context can have a total without a per-request breakdown.
    contextTokens: u.last.totalTokens ?? null,
    contextWindow: u.modelContextWindow,
    contextReadAt: Date.now(),
  };
}

function windowLabel(minutes: number | null, fallback: string): string {
  if (!minutes) return fallback;
  if (minutes % 10080 === 0) return minutes === 10080 ? "Weekly" : `${minutes / 10080}-week`;
  if (minutes % 1440 === 0) return minutes === 1440 ? "Daily" : `${minutes / 1440}-day`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour`;
  return `${minutes}-minute`;
}

export function mapRateLimits(s: RateLimitSnapshot): RateLimitWindow[] {
  const out: RateLimitWindow[] = [];
  const prefix = s.limitName ? `${s.limitName} · ` : "";
  for (const [w, fallback] of [
    [s.primary, "Primary"],
    [s.secondary, "Secondary"],
  ] as const) {
    if (!w) continue;
    out.push({
      label: prefix + windowLabel(w.windowDurationMins, fallback),
      usedPercent: w.usedPercent,
      // Codex reports seconds since epoch.
      resetsAt: w.resetsAt === null ? null : w.resetsAt * 1000,
    });
  }
  return out;
}
