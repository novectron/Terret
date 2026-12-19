import { Age } from "../ui/Age.tsx";
import { IconButton } from "../ui/primitives.tsx";
import type { Presence, SessionSummary, SyncedConversation } from "@terret/protocol";
import { useShallow } from "zustand/react/shallow";
import { CHATS_PROJECT_ID } from "@terret/protocol";
import { ChevronRight, CircleHelp, Ellipsis, Globe } from "lucide-react";
import { useBrowserActivity } from "../state/browser.ts";
import { useLayoutEffect, useRef, useState } from "react";
import { useUi } from "../state/ui.ts";
import { useWorkspace } from "../state/workspace.ts";
import { delegationIndex } from "../state/delegated-chats.ts";
import { closeOpenPopups } from "../ui/open-popups.ts";
import { HarnessLogo } from "../ui/HarnessLogo.tsx";
import { PresenceDot } from "../teams/TeamBits.tsx";
import { NO_FOLDER, StatusIndicator } from "./SessionBits.tsx";

import { displayPath, useHomeDir } from "../ui/path-display.ts";

type Props = {
  session?: SessionSummary;
  memberSessionId?: string;
  native?: SyncedConversation;
  title: string;
  harness: string;
  selected: boolean;
  presence?: Presence;
  busy?: boolean;
  openNative?(menuIntent?: AbortSignal): Promise<string | undefined>;
};

/** Row actions have their own target, including when native history must be imported first. */
export function SessionRow({ session, memberSessionId, native, title, harness, selected, presence, busy, openNative }: Props) {
  const row = useRef<HTMLDivElement>(null);
  const selectButton = useRef<HTMLButtonElement>(null);
  const pending = useRef<AbortController>(null);
  const expanded = useUi(s => !!s.sessionMenu && s.sessionMenu.anchor === row.current);
  const cli = useWorkspace(s => s.harnesses.find(h => h.id === harness)?.displayName ?? harness);
  // Delegated chats are listed under their parent, so the parent row carries their work and requests.
  const [delegateIds, delegatedWorking, delegatedAttention, holdsSelection, delegatedStop] = useWorkspace(useShallow(s => {
    if (!session) return ["", 0, false, false, undefined] as const;
    const index = delegationIndex(s.sessions);
    const { ids, running, attention, stopCause } = index.row(session.id);
    return [ids, running, attention, index.holdsSelection(session.id, s.selectedSessionId), stopCause] as const;
  }));
  const attention = !!session?.pendingRequests || session?.status === "awaiting-input" || delegatedAttention;
  const stopped = session?.stopCause ? "Stopped · " + session.stopCause : delegatedStop && "Delegated chat stopped · " + delegatedStop;
  const opening = !!busy && !attention;
  const chat = session?.projectId === CHATS_PROJECT_ID;
  const home = useHomeDir();
  const cwd = session?.cwd ?? native?.cwd;
  const folder = chat ? NO_FOLDER : cwd && home !== undefined ? displayPath(cwd, home) : undefined;
  const updatedAt = native ? Math.max(native.updatedAt, session?.updatedAt ?? 0) : session?.updatedAt;
  const status = stopped || (attention ? "Needs your input" : opening ? "Opening" : presence ?? session?.status ?? "Idle");
  const runningSubagents = (session?.runningSubagents ?? 0) + delegatedWorking;
  const [delegatesOpen, setDelegatesOpen] = useState(false);
  const showDelegates = !!delegateIds && (delegatesOpen || holdsSelection);
  const subagents = runningSubagents ? `${runningSubagents} ${runningSubagents === 1 ? "subagent" : "subagents"}` : undefined;
  const branch = (session?.worktree ?? session?.sharedWorktree)?.branch;
  const working = status === "working";
  const hasMenu = !session?.nativeGone;
  const id = session?.id ?? memberSessionId;
  const activity = useBrowserActivity(s => id && s[id]);
  const browser = activity === "pending" ? "Browser needs approval" : activity && "Browser control allowed";
  useLayoutEffect(() => {
    const anchor = row.current;
    return () => {
      pending.current?.abort();
      if (useUi.getState().sessionMenu?.anchor === anchor) useUi.setState({ sessionMenu: null });
    };
  }, []);
  function select() {
    closeOpenPopups();
    if (id) useWorkspace.getState().select(id);
    else void openNative?.();
  }
  async function actions(opener: HTMLElement) {
    const anchor = row.current;
    if (!hasMenu || !anchor) return;
    if (expanded || pending.current) {
      pending.current?.abort();
      const previous = useUi.getState().sessionMenu;
      useUi.setState({ sessionMenu: null });
      (previous?.opener ?? opener).focus({ preventScroll: true });
      return;
    }
    if (busy && !id) return;
    closeOpenPopups();
    if (id) {
      useUi.setState({ sessionMenu: { id, anchor, opener } });
    } else if (openNative) {
      const intent = pending.current = new AbortController();
      const dismiss = () => intent.abort();
      const outside = (event: MouseEvent) => { if (!anchor.contains(event.target as Node)) dismiss(); };
      const escape = (event: KeyboardEvent) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        dismiss();
        opener.focus({ preventScroll: true });
      };
      const listeners = { signal: intent.signal };
      document.addEventListener("close-popups", dismiss, listeners);
      document.addEventListener("click", outside, { ...listeners, capture: true });
      document.addEventListener("keydown", escape, listeners);
      intent.signal.addEventListener("abort", () => { pending.current = null; }, { once: true });
      try {
        const imported = await openNative(intent.signal);
        if (imported && !intent.signal.aborted) useUi.setState({ sessionMenu: { id: imported, anchor, opener } });
      } finally {
        dismiss();
      }
    }
  }
  return <><div className="session-row-wrap" ref={row} onContextMenu={event => {
    if (!hasMenu) return;
    event.preventDefault();
    const control = (event.target as HTMLElement).closest<HTMLElement>("button:not(:disabled)");
    const opener = control ?? selectButton.current;
    if (opener) void actions(opener);
  }}>
    {!!delegateIds && <IconButton className="session-disclosure" disabled={holdsSelection}
      label={(showDelegates ? "Hide" : "Show") + " delegated chats of " + title} aria-expanded={showDelegates}
      onClick={() => setDelegatesOpen(!delegatesOpen)}>
      <ChevronRight size={12} className={showDelegates ? "chevron is-open" : "chevron"} aria-hidden="true" />
    </IconButton>}
    <button ref={selectButton} type="button" className="list-row session-row" aria-current={selected} disabled={busy && !id}
      aria-label={title} aria-description={[cli, status, browser, subagents && subagents + " running"].filter(Boolean).join(" · ")}
      title={[title, [cli, folder].filter(Boolean).join(" · "), chat && cwd && home !== undefined && displayPath(cwd, home), branch && "Worktree on " + branch].filter(Boolean).join("\n")}
      onClick={select} onKeyDown={event => {
        if (hasMenu && (event.key === "ContextMenu" || event.key === "ArrowDown" || (event.shiftKey && event.key === "F10"))) {
          event.preventDefault(); void actions(event.currentTarget);
        }
      }}>
      <HarnessLogo harness={harness} />
      <span className="label">{title}</span>
      {browser && <span className="session-browser" title={browser} aria-hidden="true">
        {activity === "pending" ? <CircleHelp size={14} /> : <Globe size={13} />}
      </span>}
      {subagents && <span className="session-subagents" aria-hidden="true">{subagents}</span>}
      {!working && !attention && !opening && presence !== "blocked" && updatedAt !== undefined && <span aria-hidden="true" className="session-age"><Age time={updatedAt} /></span>}
      <span aria-hidden="true" className={working ? "session-working" : "session-status"}>
        {stopped ? <span className="status-dot" data-state="error" title={stopped} />
          : opening ? <span className="spinner" /> : !attention && presence && status === presence
          ? <PresenceDot presence={presence} sidebarHarness={harness} />
          : session && <StatusIndicator status={session.status} pending={session.pendingRequests} harness={harness} />}
      </span>
    </button>
    {hasMenu && <IconButton className="session-more" label={"Actions for " + title}
      aria-haspopup="menu" aria-expanded={expanded} disabled={busy && !id && !pending.current} onClick={event => void actions(event.currentTarget)}>
      <Ellipsis size={16} aria-hidden="true" />
    </IconButton>}
  </div>
  {showDelegates && <div className="sidebar-delegates" role="group" aria-label={"Delegated chats of " + title}>
    {delegateIds.split("\n").map(id => <DelegatedRow key={id} id={id} />)}
  </div>}
  </>;
}

function DelegatedRow({ id }: { id: string }) {
  const session = useWorkspace(s => s.sessions[id]);
  const selected = useWorkspace(s => s.selectedSessionId === id);
  return session && <SessionRow session={session} title={session.title} harness={session.harness} selected={selected} />;
}
