import { useHarnessInfo } from "../state/workspace.ts";
import { ChatError } from "../ui/ChatError.tsx";
import { useAction } from "../ui/use-action.ts";
import { deliveryParts } from "@terret/acf-agent";
import { CodeBlock, CopyButton } from "../ui/CodeBlock.tsx";
import { useBlockChoice } from "./use-block-choice.ts";
import { useOpen } from "../state/transcript-state.ts";
import { boldHeading, toolOutcome, toolSubject, toolVerb } from "./labels.ts";
import { attachmentLabel, type InputPart, type Item, type ToolKind, type UserInput } from "@terret/protocol";
import {
  AlertTriangle,
  Bot,
  Brain,
  CheckCircle2,
  ChevronRight,
  Circle,
  CircleDot,
  Ellipsis,
  FilePen,
  FileText,
  Globe,
  GitBranch,
  Image as ImageIcon,
  Info,
  ListTree,
  Plug,
  Search,
  SquareTerminal,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { useTranscriptActions } from "./actions.ts";
import { PrivatePath } from "../ui/Disclosure.tsx";
import { useDisplayPath } from "../ui/path-display.ts";
import { Button, IconButton, Sheet, SheetActions } from "../ui/primitives.tsx";
import { Menu, Popover } from "../ui/Popover.tsx";
import { memo, useMemo, useState, type ReactNode } from "react";
import { Compaction } from "./Compaction.tsx";
import { parseDiffLines } from "../ui/diff-lines.ts";
import { TranscriptDiff } from "./TranscriptDiff.tsx";
import { renderDelivery } from "./FabricDelivery.tsx";
import { Markdown } from "./Markdown.tsx";
import { PlanActions } from "./PlanActions.tsx";
import { SentAttachment } from "./SentAttachment.tsx";
import { ChatResult } from "@terret/protocol";
import { useWorkspace } from "../state/workspace.ts";
import { HarnessLogo } from "../ui/HarnessLogo.tsx";

export const TOOL_ICON: Record<ToolKind, LucideIcon> = {
  shell: SquareTerminal,
  edit: FilePen,
  read: FileText,
  search: Search,
  list: ListTree,
  fetch: Globe,
  web_search: Globe,
  mcp: Plug,
  subagent: Bot,
  image: ImageIcon,
  other: Wrench,
};

export const ItemView = memo(function ItemView({ item, prompt, steer, final, harness, detail, activity, onFork }: {
  item: Item; prompt?: boolean; steer?: boolean; final?: boolean; harness?: string; detail?: ReactNode; activity?: string; onFork?(): void;
}) {
  switch (item.kind) {
    case "user_message": return <UserMessage item={item} prompt={prompt} steer={steer} />;
    case "assistant_message": {
      const at = item.completedAt ?? item.startedAt;
      if (!item.text) return null;
      return (
        <div className="item-assistant" data-final={final || undefined}>
          <Markdown text={item.text} replyId={item.id} streaming={item.status === "in_progress"} />
          {item.status !== "in_progress" && <div className="reply-actions"><CopyButton text={item.text} label="Copy reply" />
            {onFork && <IconButton small icon={GitBranch} size={14} label="Fork from here" onClick={onFork} />}
            {at != null && <time dateTime={new Date(at).toISOString()}>{timeLabel(at)}</time>}
          </div>}
        </div>
      );
    }
    case "tool":
      return <ToolRow item={item} detail={detail} activity={activity} />;
    case "compaction":
      return <Compaction item={item} harness={harness} />;
    case "plan":
      return <PlanView item={item} />;
    default:
      return <OtherItem item={item} harness={harness} />;
  }
});

const PROMPT_MENU_WIDTH = 220;

function chipLabel(part: Exclude<InputPart, { type: "text" }>) {
  if (part.type === "document" || part.type === "image") return attachmentLabel(part);
  return part.type === "file" ? "@" + (part.name ?? part.path.split(/[\\/]/).pop()) : "/" + part.name;
}

function timeLabel(at: number) {
  return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

const LONG_PROMPT = { lines: 12, chars: 1200 };

type UserMessageProps = {
  item?: Extract<Item, { kind: "user_message" }>; prompt?: boolean; steer?: boolean; pendingInput?: UserInput;
};

export function UserMessage(props: UserMessageProps) {
  const { item } = props;
  if (item?.delegationResult) return null;
  // A plain prompt from another agent keeps the normal bubble with its sender.
  const plainAgent = item?.origin === "agent" && deliveryParts(item)?.every(blocks => !blocks?.length);
  return (item && !plainAgent && renderDelivery(item)) || <PromptBubble {...props} />;
}

function PromptBubble({ item, prompt, steer, pendingInput }: UserMessageProps) {
  const displayPath = useDisplayPath(true);
  const [expanded, setExpanded] = useBlockChoice("more", item?.id);
  const { fork, rewind, openFile, attachmentSessionId } = useTranscriptActions();
  const [copyFailed, setCopyFailed] = useState(false);
  const turnId = item?.turnId;
  const input = item?.input ?? pendingInput!;
  const text = input.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
  const canEdit = prompt && turnId && fork;
  const canRewind = prompt && turnId && rewind;
  const long = text.length > LONG_PROMPT.chars || text.split("\n").length > LONG_PROMPT.lines;
  const sender = item?.origin === "agent" ? item.sender ?? "Agent" : undefined;
  return (
    <div className="item-user user-bubble" aria-busy={!item || undefined}>
      {(steer || sender) && <div className="user-meta">{sender ? <><Bot size={12} aria-hidden="true" />Sent by {sender}</> : "Steered"}</div>}
      {item && long && <Button className="user-more" aria-expanded={expanded} onClick={event => {
        if (expanded) event.currentTarget.focus({ preventScroll: true });
        setExpanded(!expanded);
      }}>{expanded ? "Show less" : "Show more"}</Button>}
      {item && long && !expanded ? <div className="user-preview selectable">{text.split("\n", 7).join("\n").slice(0, 480).trimEnd()}…</div>
        : <div className="user-content selectable">
        {input.map((p, i) => p.type === "text" ? <Markdown key={i} itemId={item?.id} part={String(i)} text={p.text} mentions={p.mentions} prompt /> : p.type === "file" && item && openFile ? (
          <button key={i} type="button" className="user-chip" title={displayPath(p.path)} onClick={() => openFile(p.path)}>{displayPath(chipLabel(p))}</button>
        ) : (p.type === "image" || p.type === "document") && item && attachmentSessionId ? (
          <SentAttachment key={i} sessionId={attachmentSessionId} itemId={item.id} index={i} part={p} />
        ) : (
          <span key={i} className="user-chip">
            {displayPath(chipLabel(p))}
          </span>
        ))}
      </div>}
      {item && (text || canEdit || canRewind) && <Popover side="bottom" align="end" width={PROMPT_MENU_WIDTH} trigger={({ open, toggle }) =>
        <IconButton icon={Ellipsis} label="Prompt actions" className="message-action" aria-haspopup="menu" aria-expanded={open}
          onClick={toggle} />}>
        {close => <Menu role="menu" items={[
          ...(text ? [{ id: "copy", label: copyFailed ? "Copy failed. Try again" : "Copy" }] : []),
          ...(canEdit ? [{ id: "edit", label: "Edit in a new session" }] : []),
          ...(canRewind ? [{ id: "rewind", label: "Rewind to here…" }] : []),
        ]} onSelect={async action => {
          if (action === "copy") {
            try {
              await navigator.clipboard.writeText(text);
              setCopyFailed(false);
              close();
            } catch { setCopyFailed(true); }
            return;
          }
          close();
          if (action === "edit" && canEdit) canEdit({ turnId, position: "before" }, input);
          if (action === "rewind" && canRewind) canRewind(turnId, input, undefined, item.id);
        }} />}
      </Popover>}
    </div>
  );
}

function PlanView({ item }: { item: Extract<Item, { kind: "plan" }> }) {
  const { plan, handoffPlan } = useTranscriptActions();
  const completed = item.status === "completed" && !!item.text.trim();
  return <div className="item-card">
    <div className="card-title">Plan</div>
    <Markdown itemId={item.id} text={item.text} />
    <PlanActions markdown={item.text} onAct={completed ? plan : undefined} onHandoff={completed ? handoffPlan : undefined} />
  </div>;
}

const OtherItem = memo(function OtherItem({ item, harness }: { harness?: string; item: Exclude<Item, { kind: "user_message" | "assistant_message" | "compaction" | "plan" | "tool" }> }) {
  switch (item.kind) {
    case "reasoning":
      return <Reasoning item={item} />;
    case "todo":
      return (
        <div className="item-card item-todo">
          <div className="card-title">To-dos</div>
          {item.explanation && <p className="todo-explanation">{item.explanation}</p>}
          <ul>
            {item.entries.map((e, i) => (
              <li key={i} data-status={e.status}>
                {e.status === "completed" ? <CheckCircle2 size={14} /> : e.status === "in_progress" ? <CircleDot size={14} /> : <Circle size={14} />}
                <span>{e.text}</span>
              </li>
            ))}
          </ul>
        </div>
      );
    case "notice":
      if (item.delegatedSessionId) return <DelegationLink item={item} id={item.delegatedSessionId} />;
      return (
        <div className="item-notice" data-level={item.level}>
          {item.level === "warning" ? <AlertTriangle size={14} /> : <Info size={14} />}
          <NoticeText id={item.id} text={item.text} />
          {item.guardianRetry?.state === "available" && <GuardianRetry action={item.guardianRetry} harness={harness} />}
          {item.guardianRetry?.state === "used" && <span role="status">Retry approval used</span>}
        </div>
      );
    case "error":
      return <ChatError historical>{item.message}</ChatError>;
  }
});

function GuardianRetry({ action, harness }: { harness?: string; action: NonNullable<Extract<Item, { kind: "notice" }>["guardianRetry"]> }) {
  const name = useHarnessInfo(harness)?.displayName ?? harness;
  const { retryGuardianDenial } = useTranscriptActions();
  const [open, setOpen] = useState(false);
  const { act, pending, error, reset } = useAction();
  const [requested, setRequested] = useState(false);
  if (!retryGuardianDenial) return null;
  return <>
    <Button onClick={() => { setRequested(false); setOpen(true); }}>Review retry…</Button>
    {requested && <span role="status">Retry requested</span>}
    {open && <Sheet title={name ? "Approve " + name + " retry" : "Approve retry"} confirm busy={pending} onClose={() => { reset(); setOpen(false); }}>
      <p>Working folder</p><div className="approval-rule selectable"><PrivatePath path={action.cwd} /></div>
      {action.command && <><p>Command</p><pre className="approval-rule selectable">{action.command}</pre></>}
      <p>Affected files</p>
      {action.files ? <ul className="selectable">{action.files.map(file => <li key={file}><PrivatePath path={file} /></li>)}</ul>
        : <p>{name ?? "The CLI"} did not list affected files for this command.</p>}
      <SheetActions>
        <Button variant="filled" disabled={pending} onClick={() => void act(async () => {
          await retryGuardianDenial(action.actionId);
          setRequested(true);
          setOpen(false);
        })}>Approve one retry</Button></SheetActions>
      {pending && <p role="status">Requesting approval…</p>}
      {error && <p role="alert" className="sheet-error">{error}</p>}
    </Sheet>}
  </>;
}

const OUTCOME: Record<NonNullable<Extract<Item, { kind: "notice" }>["delegationOutcome"]>, string> = {
  started: "Started", finished: "Finished", failed: "Failed", stopped: "Stopped", "needs-input": "Needs your input",
};

/** A delegated chat's start or result, as a compact row that opens the chat. */
function DelegationLink({ item, id }: { item: Extract<Item, { kind: "notice" }>; id: string }) {
  const chat = useWorkspace(s => s.sessions[id]);
  const title = chat?.title ?? "Delegated chat";
  const status = item.delegationOutcome ? OUTCOME[item.delegationOutcome] : undefined;
  const detail = item.text.trim().split(/\r?\n/, 1)[0];
  const at = item.completedAt ?? item.startedAt;
  const content = <>
    {chat ? <HarnessLogo harness={chat.harness} /> : <Bot size={14} aria-hidden="true" />}
    <span className="delegation-text">
      <span className="delegation-title">{title}</span>
      {detail && <span className="delegation-detail">{detail}</span>}
    </span>
    {status && <span className="delegation-status">{status}</span>}
    {at != null && <time dateTime={new Date(at).toISOString()}>{timeLabel(at)}</time>}
    {chat && <ChevronRight size={12} className="chevron" aria-hidden="true" />}
  </>;
  const props = { className: "item-delegation", "data-level": item.level, title: item.text, "aria-description": status };
  return chat ? <button type="button" {...props} aria-label={"Open " + title} onClick={() => useWorkspace.getState().select(id)}>{content}</button>
    : <div {...props}>{content}</div>;
}

/** Hook output can span a whole log. Keep its first line visible with the rest one click away. */
function NoticeText({ id, text }: { id: string; text: string }) {
  const [open, setOpen] = useOpen("item:" + id);
  const end = text.search(/[\r\n]/);
  const preview = text.slice(0, Math.min(end < 0 ? text.length : end, 180));
  if (preview === text) return <span className="selectable">{text}</span>;
  return <details className="notice-detail" open={open} onToggle={e => setOpen(e.currentTarget.open)}>
    <summary className="selectable">
      <span>{preview}…</span><ChevronRight size={12} className="chevron" aria-hidden="true" />
    </summary>
    <div className="selectable">{text.slice(preview.length).trimStart()}</div>
  </details>;
}

function Reasoning({ item }: { item: Extract<Item, { kind: "reasoning" }> }) {
  const [open, setOpen] = useOpen("item:" + item.id);
  const { text } = item;
  const raw = item.rawContent?.join("\n\n");
  const live = item.status === "in_progress";
  if (!text && !raw && !live) return null;
  return (
    <div>
      <button type="button" className="row-toggle" onClick={() => setOpen(!open)} disabled={!text && !raw} aria-expanded={open}>
        <Brain size={14} strokeWidth={1.75} />
        <span className="tool-verb">{live ? "Thinking" : "Thought"}</span>
        {text && <span className="tool-title">{reasoningHeading(text)}</span>}
        {(text || raw) && <ChevronRight size={12} className={`chevron ${open ? "is-open" : ""}`} />}
      </button>
      {open && <div className="reasoning-body">
        {text && <Markdown itemId={item.id} text={text} />}
        {text && raw && <div className="card-title">Reasoning</div>}
        {raw && <Markdown itemId={item.id} part="raw" text={raw} />}
      </div>}
    </div>
  );
}

/** Use a bold summary heading or the first line to name the thought. */
function reasoningHeading(text: string) {
  const bold = boldHeading(text);
  const line = (bold ?? text.trimStart().split("\n", 1)[0] ?? "").replace(/[#*_`>]/g, "").trim();
  return line.length > 90 ? line.slice(0, 89) + "…" : line;
}

/** Output shows its last lines first: that is where results and errors are. */
const OUTPUT_LINES = 40;

function MessageLinks({ output }: { output: string }) {
  try {
    const result = ChatResult.parse(JSON.parse(output));
    return result.messages.map(m => <button type="button" className="chip" key={m.chatId + m.messageId}
      onClick={() => useWorkspace.getState().select(m.chatId, undefined, { sessionId: m.chatId, itemId: m.messageId, query: "" })}>
      {m.title} · {m.speaker}</button>);
  } catch { return null; }
}

function ToolRow({ item, detail, activity }: { item: Extract<Item, { kind: "tool" }>; detail?: ReactNode; activity?: string }) {
  const [open, setOpen] = useOpen("item:" + item.id);
  const [all, setAll] = useOpen("all:" + item.id);
  const Icon = TOOL_ICON[item.tool];
  const live = item.status === "in_progress";
  const changes = useMemo(() => item.changes.map(change => ({ change, ...parseDiffLines(change.diff) })), [item.changes]);
  const stats = changes.length ? changes.reduce((total, { added, removed }) => ({
    added: total.added + added, removed: total.removed + removed,
  }), { added: 0, removed: 0 }) : null;
  const title = item.partialInput || toolSubject(item);
  const firstLine = title.split("\n", 1)[0]!;
  const said = item.partialInput === undefined ? item.summary?.trim() || undefined : undefined;
  const fullTitle = item.command && !item.partialInput && (!!said || title.includes("\n") || title.length > 80);
  const rawParams = item.command || item.displayParameters !== undefined ? item.displayParameters : item.input;
  const input = rawParams && typeof rawParams === "object" && !Array.isArray(rawParams) && !Object.keys(rawParams).length
    ? undefined : rawParams;
  const showInput = !!item.partialInput || (input != null && !item.changes.length);
  const hasBody = !!detail || showInput || fullTitle || !!item.output || item.changes.length > 0;
  const inputText = item.partialInput ?? (input == null ? undefined : JSON.stringify(input, null, 2));
  const lines = item.output?.split("\n") ?? [];
  const cut = !all && lines.length > OUTPUT_LINES;
  const outcome = toolOutcome(item);
  return (
    <div className="item-tool" data-status={item.status}>
      <button type="button" className="row-toggle" onClick={() => setOpen(!open)} disabled={!hasBody} aria-expanded={hasBody ? open : undefined} title={title || item.name}>
        {live ? <span className="spinner spinner-sm" /> : <Icon size={14} strokeWidth={1.75} aria-hidden="true" />}
        {said ? <span className="tool-said">{said}</span> : <>
          <span className="tool-verb">{item.partialInput !== undefined ? item.name :
            item.tool === "edit" && outcome ? "Edit" : item.origin === "composer-shell" && !live ? "You ran" : toolVerb(item.tool, live)}</span>
          {firstLine && <span className="tool-title selectable">{item.command && !item.partialInput
            ? <code>{firstLine}</code> : firstLine}</span>}
        </>}
        {activity && <span className="tool-badge">{activity}</span>}
        {stats && <span className="tool-stats"><span className="add">+{stats.added}</span> <span className="del">−{stats.removed}</span></span>}
        {item.exitCode != null && item.exitCode !== 0 ? <span className="tool-badge" data-tone="danger">Exit {item.exitCode}</span>
          : outcome && <span className="tool-badge" data-tone={outcome === "Failed" ? "danger" : undefined}>{outcome}</span>}
        {hasBody && <ChevronRight size={12} className={`chevron ${open ? "is-open" : ""}`} aria-hidden="true" />}
      </button>
      {open && hasBody && <div className="tool-body">
        {fullTitle && <CodeBlock code={title} language={item.command!.language} wrapByDefault copyLabel="Copy command" />}
        {showInput && (item.partialInput || input != null) && <pre className="tool-output selectable" aria-label="Tool input">{inputText}</pre>}
        {detail}
        {changes.map(({ change, lines }, i) => <TranscriptDiff key={i} change={change} parsed={lines} proposed={item.status !== "completed"} />)}
        {item.output && item.changes.length === 0 && <>
          {cut && <Button className="tool-more" onClick={() => setAll(true)}>
            Show all {lines.length} lines</Button>}
          {/(search_chats|read_chat)$/.test(item.name) && <MessageLinks output={item.output} />}
          <pre className="tool-output selectable">{cut ? lines.slice(-OUTPUT_LINES).join("\n") : item.output}</pre>
        </>}
        <div className="tool-actions"><CopyButton label="Copy tool call"
          text={[title || item.name, showInput && !item.partialInput && inputText, item.output].filter(Boolean).join("\n\n")} /></div>
      </div>}
    </div>
  );
}
