import { continueChat } from "./ContinueChat.tsx";
import { effectiveCapabilities } from "../state/effective-capabilities.ts";
import { PrivatePath } from "../ui/Disclosure.tsx";
import { compactSession } from "./composer-commands.ts";
import { canReview, reviewDisabled, SessionReviewSheet } from "../panels/ReviewAction.tsx";
import { useRequest } from "../state/use-request.ts";
import { errorText } from "../../shared/error-text.ts";
import { hasAgentReply, CHATS_PROJECT_ID, type SessionSummary } from "@terret/protocol";
import { ChevronDown } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { useCatalog, useWorkspace } from "../state/workspace.ts";
import { useTeams } from "../state/teams.ts";
import { useUi } from "../state/ui.ts";
import { Menu, PopupSurface, SubmenuPage, type MenuItem } from "../ui/Popover.tsx";
import { HarnessLogo } from "../ui/HarnessLogo.tsx";
import { closeOpenPopups } from "../ui/open-popups.ts";
import { Button, Sheet } from "../ui/primitives.tsx";
import { useSessionView } from "../state/session-view.ts";
import { canOpenConversation, conversationNote, openConversation } from "./cli-terminal.ts";
import { DeleteSessionSheet } from "./DeleteSessionSheet.tsx";
import { ArchiveSessionSheet } from "./ArchiveSessionSheet.tsx";
import { OutputStyleMenu } from "./OutputStyleMenu.tsx";
import { NativeSettings } from "./NativeSettings.tsx";
import { CompactSheet } from "./CompactSheet.tsx";
import { InstructionSheet } from "./InstructionSheet.tsx";
import { ConversationReuseSheet, reuseActions, useConversationReuse, type ReuseAction } from "./ConversationReuse.tsx";

import { composerAdapter } from "../state/composer-adapters.ts";

type Action = "continue" | "review" | "cli" | "rename" | "fork" | "compact" | "archive" | "restore" | "add" | "delete" | "outputStyle" | "settings" | "instructions" | "hooks" | "mcp" | "autoResume" | ReuseAction;
type ActionSheet = { kind: "review" | "rename" | "archive" | "settings" | "instructions" | "hooks" | "mcp"; session: SessionSummary }
  | { kind: "compact"; session: SessionSummary; label: string }
  | { kind: "delete"; session: SessionSummary; canDeleteNative: boolean }
  | { kind: "cli"; review: NonNullable<Awaited<ReturnType<typeof openConversation>>> };

export function SessionMenuTrigger({ session }: { session: SessionSummary }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const expanded = useUi(s => !!s.sessionMenu && s.sessionMenu.anchor === trigger.current);
  useLayoutEffect(() => {
    const anchor = trigger.current;
    return () => {
      if (useUi.getState().sessionMenu?.anchor === anchor) useUi.setState({ sessionMenu: null });
    };
  }, []);
  return <div className="popover-anchor">
    <button ref={trigger} type="button" className="titlebar-title titlebar-menu no-drag" title="Session actions" aria-haspopup="menu"
      aria-expanded={expanded} onClick={event => {
        const anchor = event.currentTarget;
        closeOpenPopups();
        useUi.setState({ sessionMenu: expanded ? null : { id: session.id, anchor, opener: anchor } });
      }}>
      <span>{session.title}</span><ChevronDown size={14} aria-hidden="true" />
    </button>
  </div>;
}

/** The menu and its sheets keep their target while the reader changes conversations. */
export function SessionMenu() {
  const target = useUi(s => s.sessionMenu);
  const current = useWorkspace(s => target && s.sessions[target.id]);
  // Keep the closing surface intact during its exit animation.
  const last = useRef({ session: current, target });
  useLayoutEffect(() => { if (current) last.current = { session: current, target }; }, [current, target]);
  const session = current ?? last.current.session;
  const position = target ?? last.current.target;
  const conversation = useConversationReuse(session?.id);
  const plainText = useWorkspace(s => s.harnesses.find(h => h.id === session?.harness)?.capabilities.plainTextExport);
  const [sheet, setSheet] = useState<ActionSheet>();
  const [error, setError] = useState<string | null>(null);
  const client = useConnection((s) => s.client);
  const closeSheet = () => setSheet(undefined);
  const clearArchivedSelection = (id: string) => {
    const workspace = useWorkspace.getState();
    if (workspace.selectedSessionId === id) workspace.select(null);
  };

  return <>
    <PopupSurface anchor={position?.anchor ?? null} opener={position?.opener} open={!!current && !current.nativeGone} onClose={() => useUi.setState({ sessionMenu: null })}
      harness={session?.harness} side="bottom" className="session-actions-popup">
      {close => session && <SessionCommands key={session.id} session={session} open={!!current} close={close}
        setSheet={setSheet} setError={setError} clearArchivedSelection={clearArchivedSelection} runReuse={conversation.run} />}
    </PopupSurface>
    {(sheet?.kind === "settings" || sheet?.kind === "hooks" || sheet?.kind === "mcp") &&
      <NativeSettings harness={sheet.session.harness} session={sheet.session} initialSection={sheet.kind} close={closeSheet} />}
    {client && sheet?.kind === "compact" && <CompactSheet label={sheet.label} close={closeSheet}
      compact={instructions => compactSession(client, sheet.session.id, instructions)} />}
    {sheet?.kind === "review" && <SessionReviewSheet session={sheet.session} close={closeSheet} />}
    {sheet?.kind === "delete" && <DeleteSessionSheet session={sheet.session} canDeleteNative={sheet.canDeleteNative} onClose={closeSheet} />}
    {sheet?.kind === "archive" && <ArchiveSessionSheet session={sheet.session} onClose={closeSheet}
      onArchived={() => clearArchivedSelection(sheet.session.id)} />}
    {client && sheet?.kind === "instructions" && <InstructionSheet client={client} session={sheet.session} onClose={closeSheet} />}
    {sheet?.kind === "rename" && <RenameSessionSheet session={sheet.session} onClose={closeSheet} />}
    {session && conversation.action && <ConversationReuseSheet key={session.id} sessionId={session.id}
      action={conversation.action} plainText={plainText} close={conversation.close} />}
    {conversation.status && <p className="visually-hidden" role="status">{conversation.status}</p>}
    {sheet?.kind === "cli" && <Sheet title="Review CLI settings" onClose={closeSheet}>
      <p className="sheet-text">Working folder <PrivatePath path={sheet.review.cwd} /></p>
      <ul className="sheet-text">{sheet.review.differences.map(change => <li key={change}>{change}</li>)}</ul>
      <div className="sheet-actions">
        <Button onClick={closeSheet}>Cancel</Button>
        <Button variant="filled" onClick={() => {
          closeSheet();
          void sheet.review.open().catch(err => setError(errorText(err)));
        }}>Open in CLI</Button>
      </div>
    </Sheet>}
    {error && <Sheet title="Couldn't do that" onClose={() => setError(null)}>
      <p className="sheet-text sheet-error">{error}</p>
    </Sheet>}
  </>;
}

function SessionCommands({ session, open, close, setSheet, setError, clearArchivedSelection, runReuse }: {
  session: SessionSummary; open: boolean; close(): void; setSheet(sheet: ActionSheet): void;
  setError(error: string | null): void; clearArchivedSelection(id: string): void;
  runReuse(action: ReuseAction): Promise<void>;
}) {
  const client = useConnection(s => s.client);
  const inTeam = useTeams(s => Object.values(s.teams).some(t => t.detail.members.some(m => m.sessionId === session.id)));
  const enabled = useConnection(s => s.settings?.integrations.enabled && s.settings.integrations.agentTeams);
  const harness = useWorkspace(s => s.harnesses.find(h => h.id === session.harness));
  const dynamic = harness?.capabilities.dynamicConfiguration;
  const { compact, outputStyles } = composerAdapter(harness);
  const transcriptReply = useSessionView(s => s.sessionId === session.id
    ? s.history?.facts.hasReply ?? s.view?.items.some(hasAgentReply) : undefined);
  const probe = useWorkspace(s => s.probes[session.harness]);
  const installed = probe?.installed;
  const selected = useWorkspace(s => s.selectedSessionId === session.id);
  const solo = !session.teamMember && !session.team && !inTeam;
  const catalog = useCatalog(session.harness, session.cwd, !!harness && open && solo && !session.archived,
    dynamic ? session.id : undefined)?.catalog;
  const current = useSessionView(s => s.sessionId === session.id ? s.view?.catalog : undefined);
  const caps = effectiveCapabilities(harness, current, catalog);
  const reviewingInCli = useSessionView(s => s.sessionId === session.id && !!s.view?.cliAttached);
  const checkReply = !selected && (solo || (!inTeam && installed !== false && canOpenConversation(session, true)));
  const [backgroundReply, setBackgroundReply] = useState(false);
  useRequest([open, client, checkReply, session.id], () => open && client && checkReply ? client.request("session.hasReply", { sessionId: session.id }) : undefined,
    setBackgroundReply, () => {});
  const hasReply = selected ? !!transcriptReply : backgroundReply;
  const [styleAnchor, setStyleAnchor] = useState<HTMLButtonElement>();
  const returnToStyle = useRef<HTMLButtonElement>(null);
  const showStyles = solo && outputStyles?.(session.settings);

  function closeStyle(restoreFocus: boolean) {
    returnToStyle.current = restoreFocus ? styleAnchor ?? null : null;
    setStyleAnchor(undefined);
  }
  useLayoutEffect(() => {
    if (styleAnchor) return;
    returnToStyle.current?.focus();
    returnToStyle.current = null;
  }, [styleAnchor]);

  const run = async (action: Action, anchor: HTMLButtonElement) => {
    if (!client) return;
    setError(null);
    try {
      if (action === "copy" || action === "export" || action === "recap") {
        await runReuse(action);
      } else if (action === "settings" || action === "hooks" || action === "mcp" || action === "instructions" || action === "rename" || action === "review") {
        setSheet({ kind: action, session });
      } else if (action === "outputStyle") {
        setStyleAnchor(anchor);
        await client.request("session.reloadOutputStyles", { sessionId: session.id });
      } else if (action === "cli" || action === "fork") {
        const workspace = useWorkspace.getState();
        if (workspace.selectedSessionId !== session.id) workspace.select(session.id);
        if (action === "cli") {
          const review = await openConversation(session, hasReply);
          if (review) setSheet({ kind: "cli", review });
        }
        else await workspace.forkSession(session.id);
      } else if (action === "add") {
        useUi.getState().setTeamSheet({ projectId: session.projectId, sessionId: session.id });
      } else if (action === "compact") {
        const label = solo && compact?.instructionsLabel;
        if (label) setSheet({ kind: "compact", session, label });
        else await compactSession(client, session.id);
      } else if (action === "archive") {
        if (session.runningSubagents || (session.worktree && !session.teamMember && !inTeam)) { setSheet({ kind: "archive", session }); return; }
        const { warning } = await client.request("session.archive", { sessionId: session.id, archived: true });
        clearArchivedSelection(session.id);
        if (warning) useUi.setState({ keptWorktree: { path: null, deleted: false, warning } });
      } else if (action === "restore") {
        await client.request("session.archive", { sessionId: session.id, archived: false });
      } else if (action === "delete") {
        setSheet({ kind: "delete", session, canDeleteNative: await client.request("session.canDeleteNative", { sessionId: session.id }) });
      } else if (action === "continue") {
        await continueChat(session);
      } else if (action === "autoResume") {
        await client.request("session.setAutoResume", { sessionId: session.id, autoResume: !session.autoResume });
      }
    } catch (e) {
      setError(errorText(e));
    }
  };

  const items: MenuItem<Action>[] = [
    ...(session.projectId !== CHATS_PROJECT_ID || (!session.teamMember && !session.team && !inTeam && caps.instructionFiles)
      ? [{ id: "instructions" as const, label: "Instructions and memory…" }] : []),
    ...(!session.teamMember && !session.team && !inTeam && !session.archived && !session.nativeGone && caps.extensions
      ? [{ id: "hooks" as const, label: "Hooks…" }, { id: "mcp" as const, label: "MCP servers…" }] : []),
    ...(solo && !session.archived && session.projectId !== CHATS_PROJECT_ID
      ? [{ id: "continue" as const, label: "Continue with another agent" }] : []),
    { id: "rename", label: "Rename…" },
    ...(harness?.nativeSettings ? [{ id: "settings" as const, label: "CLI settings…" }] : []),
    ...(showStyles ? [{ id: "outputStyle" as const, label: "Output style", submenu: true }] : []),
    ...(enabled && probe?.team?.capable && session.projectId !== CHATS_PROJECT_ID && !session.delegatedBy && !session.team && !inTeam && !session.archived
      ? [{ id: "add" as const, label: "Add agent…" }] : []),
    ...(installed !== false && !inTeam && canOpenConversation(session, hasReply) ? [{ id: "cli" as const, label: "Open in CLI",
      description: conversationNote, disabled: ["working", "awaiting-input", "starting"].includes(session.status) }] : []),
    ...(caps.fork ? [{ id: "fork" as const, label: "Fork", description: "Continue in a new session from here." }] : []),
    ...(solo && !reviewingInCli && canReview(session, catalog)
      ? [{ id: "review" as const, label: "Review", disabled: reviewDisabled(session) }] : []),
    ...(compact ? [{ id: "compact" as const, label: "Compact", description: "Summarize the conversation to free up context.", disabled: session.archived }] : []),
    ...(solo ? [
      { id: "copy" as const, label: reuseActions.copy, disabled: !hasReply },
      { id: "export" as const, label: reuseActions.export },
      ...(caps.recap ? [{ id: "recap" as const, label: reuseActions.recap, disabled: !hasReply || !session.nativeId }] : []),
    ] : []),
    session.archived ? { id: "restore", label: "Restore" }
      : { id: "archive", label: session.runningSubagents || (session.worktree && !session.teamMember && !inTeam) ? "Archive…" : "Archive" },
    { id: "autoResume", label: "Resume automatically when the usage limit resets", separatorBefore: true, selected: session.autoResume },
    { id: "delete", label: "Delete…", separatorBefore: true, danger: true, disabled: !!session.deleteBlockedByTeam || !!session.teamMember || inTeam },
  ];

  const showOutputStyles = open && styleAnchor && showStyles;
  return <>
    {showOutputStyles && <SubmenuPage anchor={styleAnchor!} close={closeStyle}>
      <OutputStyleMenu choices={showOutputStyles} onBack={() => closeStyle(true)} onSelect={id => {
        closeStyle(false);
        close();
        if (!showOutputStyles.items.some(item => item.id === id && item.selected)) {
          void client?.request("session.updateSettings", { sessionId: session.id, patch: showOutputStyles.patch(id) })
            .catch(err => setError(errorText(err)));
        }
      }} />
    </SubmenuPage>}
    <div hidden={!!showOutputStyles}>
      <Menu header={<span className="session-menu-cli">
        <HarnessLogo harness={session.harness} />{harness?.displayName ?? session.harness}
      </span>} role="menu" items={items} onSelect={(id, anchor) => {
        if (id !== "outputStyle") close();
        void run(id, anchor);
      }} />
    </div>
  </>;
}

function RenameSessionSheet({ session, onClose }: { session: SessionSummary; onClose(): void }) {
  const client = useConnection(s => s.client);
  const [title, setTitle] = useState(session.title);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  const close = () => { if (!saving) onClose(); };

  async function rename() {
    const trimmed = title.trim();
    if (saving || !trimmed) return;
    if (!client) { setError("Connect to the server to rename this conversation."); return; }
    setSaving(true);
    setError("");
    try {
      await client.request("session.rename", { sessionId: session.id, title: trimmed });
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  }

  return <Sheet title="Rename session" confirm onClose={close}>
    <form onSubmit={event => { event.preventDefault(); void rename(); }}>
      <input ref={input} className="shell-field request-input" value={title} maxLength={200} readOnly={saving}
        onChange={event => setTitle(event.target.value)} aria-label="Session title" />
      {error && <p className="sheet-text sheet-error" role="alert">{error}</p>}
      <div className="sheet-actions">
        <Button variant="plain" disabled={saving} onClick={close}>Cancel</Button>
        <Button variant="filled" type="submit" disabled={saving || !title.trim()}>{saving ? "Renaming…" : "Rename"}</Button>
      </div>
    </form>
  </Sheet>;
}
