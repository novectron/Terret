import { draftStore } from "../state/composer-drafts.ts";
import { ChatLinks } from "./ContinueChat.tsx";
import { useSessionActions } from "./use-session-actions.tsx";
import { useSessionGoal, effectiveSettings } from "./use-session-goal.ts";
import { useAction } from "../ui/use-action.ts";
import { Clock3, Pause } from "lucide-react";
import { usageDateTime } from "../usage/usage-date.ts";
import { ComposerNotice } from "./ComposerNotice.tsx";
import { effectiveCapabilities } from "../state/effective-capabilities.ts";
import { useDisplayPath } from "../ui/path-display.ts";
import { CHATS_PROJECT_ID, hasRunningTurn, type RequestResponse } from "@terret/protocol";
import { forwardRef, useImperativeHandle, useMemo, useRef, useEffect } from "react";
import { TranscriptActionsContext } from "../transcript/actions.ts";
import { Button } from "../ui/primitives.tsx";
import { HarnessLogo } from "../ui/HarnessLogo.tsx";
import { ChatError } from "../ui/ChatError.tsx";
import { useHarnessColors } from "../ui/harness-colors.ts";
import { useConnection } from "../state/connection.ts";
import { useUi } from "../state/ui.ts";
import { activeCatalog, useSessionView } from "../state/session-view.ts";
import { onNewSessionFocus } from "../state/focus-new-session.ts";
import { useCatalog, useWorkspace } from "../state/workspace.ts";
import { delegatedChats } from "../state/delegated-chats.ts";
import { RequestCard } from "../transcript/RequestCard.tsx";
import { Transcript } from "../transcript/Transcript.tsx";
import { TranscriptActivity } from "../transcript/TranscriptActivity.tsx";
import { Composer, type ComposerHandle } from "./Composer.tsx";
import { ConnectionBanner } from "./ConnectionBanner.tsx";
import { GoalIndicator } from "../panels/GoalPanel.tsx";
import { ChatBrowserApproval } from "../panels/BrowserApproval.tsx";
import { HandoffBackupActions } from "../panels/HandoffBackupActions.tsx";
import { compactSession } from "./composer-commands.ts";
import { harnessName } from "./SessionBits.tsx";
import { NativeGone, nativeGoneLabel } from "./NativeGone.tsx";

export type MainHandle = { focusComposer(): void; interrupt(): void };

/** The center column: the new-session screen, or the selected session. */
export const Main = forwardRef<MainHandle>(function Main(_props, ref) {
  const shownPath = useDisplayPath();
  const selectedId = useWorkspace((s) => s.selectedSessionId);
  const teamSheetOpen = useUi(s => !!s.teamSheet);
  const selectedRequest = useWorkspace(s => s.selectedRequestId);
  const composer = useRef<ComposerHandle>(null);
  const client = useConnection((s) => s.client);
  const summary = useWorkspace((s) => (selectedId ? s.sessions[selectedId] : undefined));
  const sessions = useWorkspace(s => s.sessions);
  const probesChecked = useWorkspace(s => s.probesChecked);
  const loadError = useWorkspace(s => s.loadError);
  const pendingFocus = useRef<AbortSignal>(undefined);
  useEffect(() => onNewSessionFocus(signal => {
    pendingFocus.current = signal;
    requestAnimationFrame(() => {
      const state = useWorkspace.getState();
      if (pendingFocus.current !== signal || signal.aborted || state.selectedSessionId || state.selectedTeamId || state.screen || !state.probesChecked || !composer.current) return;
      pendingFocus.current = undefined;
      composer.current.focus();
    });
  }), []);
  useEffect(() => {
    if (!pendingFocus.current || pendingFocus.current.aborted || selectedId || !probesChecked || !composer.current) return;
    pendingFocus.current = undefined;
    composer.current.focus();
  }, [probesChecked, selectedId]);
  const { harness, goal, changeGoal, send } = useSessionGoal(selectedId);
  const colors = useHarnessColors(harness);
  const view = useSessionView((s) => (s.sessionId === selectedId ? s.view : null));
  const stopped = view && summary?.stopCause;
  useEffect(() => {
    if (!client || !selectedId || !stopped) return;
    const acknowledge = () => {
      if (document.hasFocus() && !document.hidden)
        void client.request("session.acknowledgeStop", { sessionId: selectedId }).catch(() => {});
    };
    acknowledge();
    window.addEventListener("focus", acknowledge);
    return () => window.removeEventListener("focus", acknowledge);
  }, [client, selectedId, stopped]);
  const viewError = useSessionView((s) => s.error);
  const harnesses = useWorkspace((s) => s.harnesses);
  const chat = summary?.projectId === CHATS_PROJECT_ID;

  const history = useSessionView(s => s.sessionId === selectedId ? s.history : null);
  const compacted = useMemo(() => new Set(history?.compacted), [history?.compacted]);
  const sessionHarness = harnesses.find(h => h.id === summary?.harness);
  const caps = sessionHarness?.capabilities ?? {};
  const teamMember = !!(summary?.teamMember || summary?.team);
  const gone = nativeGoneLabel(summary);
  const dormant = !!summary?.nativeId && !!view && !activeCatalog(view);
  const discovery = useCatalog(summary?.harness ?? "", summary?.cwd ?? "",
    dormant && !gone && !!caps.dynamicConfiguration, selectedId ?? undefined);
  const resume = effectiveCapabilities(sessionHarness, view?.catalog, discovery?.catalog).nativeResume;
  const readOnly = summary && !sessionHarness
    ? "This agent is disabled or has been removed."
    : dormant && resume === false ? "This agent can’t resume saved chats." : undefined;
  const working = !!view && hasRunningTurn(view);
  const { actions, planActions, actOnPlan, handoffPlan, dismissedSuggestion, sheets } = useSessionActions({
    selectedId, summary, view, caps, teamMember, working, gone: !!gone, composer,
  }, compacted);
  const interrupt = () => {
    if (selectedId && client) void client.request("session.interrupt", { sessionId: selectedId });
  };
  useImperativeHandle(ref, () => ({ focusComposer: () => composer.current?.focus(), interrupt }));
  // Opening a session from the sidebar leaves focus on that row; move it to the session so its
  // keys (including an approval card's Enter and Esc) work where the person is now looking.
  useEffect(() => {
    if (!selectedId || !(document.activeElement as HTMLElement | null)?.closest?.(".sidebar")) return;
    const timer = setTimeout(() => {
      if (!useUi.getState().sessionMenu && document.activeElement?.closest(".sidebar")) composer.current?.focus();
    }, 0);
    return () => clearTimeout(timer);
  }, [selectedId]);

  if (loadError) return <main className="content" {...colors}><ConnectionBanner />
    <div className="empty-state">
      <strong>Couldn’t load the workspace</strong>
      <p className="empty-subtitle" role="alert">{loadError}</p>
      <Button variant="gray" disabled={!client} onClick={() => void useWorkspace.getState().load()}>Try again</Button>
    </div></main>;
  if (!selectedId) return <NewSessionScreen {...{ probesChecked, colors, composer, send, changeGoal }} />;

  const settings = effectiveSettings(view, summary);
  const request = view?.requests.find(r => r.id === selectedRequest) ?? view?.requests[0];
  const children = delegatedChats(sessions, selectedId).filter(child => !child.archived);
  const attention = children.find(child => child.delegationRequests?.length);
  const pending = children.filter(child => child.busy || child.delegationPending);
  const delegatedRequest = !request && attention?.delegationRequests?.[0];
  const displayedRequest = !gone && client
    ? request ? { sessionId: selectedId, id: request.id, kind: request.kind }
      : attention && delegatedRequest ? { sessionId: attention.id, id: delegatedRequest.id, kind: delegatedRequest.kind, source: attention.title } : undefined
    : undefined;
  const resumeAt = summary?.limitResumeAt ?? null;
  const limited = summary && summary.rateLimitResetAt !== 0;
  const limitHint = resumeAt !== null ? "Resume to send queued messages."
    : !limited ? undefined : summary.autoResume ? "Queued messages will send automatically after the reset."
    : "Choose Resume after the reset to send queued messages.";

  return (
    <main className="content" {...colors}>
      <ConnectionBanner />
      {view && <TranscriptActivity key={selectedId} view={view} displayedRequest={displayedRequest}
        dismissedSuggestionId={dismissedSuggestion?.sessionId === selectedId ? dismissedSuggestion.id : undefined} />}
      {summary?.handoffBackups?.map(backup => <div className="banner" data-state="info" key={backup.id}>
        <span title={shownPath(backup.path)}>Original files backup</span>
        <HandoffBackupActions sessionId={summary.id} backup={backup} />
      </div>)}
      {view ? (
        view.items.length || view.children.length || working ? (
          <TranscriptActionsContext.Provider value={actions}>
            <Transcript key={selectedId} transcriptId={selectedId} view={view} cwd={summary?.cwd} harness={summary?.harness} teamMember={teamMember} sessionId={!teamMember || summary?.team ? selectedId : undefined}
              compacted={compacted} unavailable={!!gone || summary?.archived}
              quote={summary && settings && client ? { cli: harnessName(summary.harness),
                quote: (text, reply) => composer.current?.quote(text, reply) ?? false,
                ...(caps.sideQuestion && { aside: (text: string) => composer.current?.aside(text) ?? false }) } : undefined} />
          </TranscriptActionsContext.Provider>
        ) : (
          <div className="empty-state">
            <p className="empty-subtitle">{view.status === "starting" ? `Starting ${harnessName(summary?.harness ?? "")}…` : "No messages yet."}</p>
          </div>
        )
      ) : (
        <div className="empty-state">
          <p className={viewError ? "empty-subtitle" : "empty-subtitle deferred-status"}>{viewError ?? "Loading…"}</p>
        </div>
      )}
      {sheets}
      <div className="content-composer">
        {view?.status === "error" && view.statusMessage && <ChatError>{view.statusMessage}</ChatError>}
        {!gone && summary && limited && <ComposerNotice icon={<Clock3 size={20} />}
          title="Usage limit reached"
          detail={<>{summary.rateLimitResetAt
            ? <>Resets <time dateTime={new Date(summary.rateLimitResetAt).toISOString()}>{usageDateTime.format(summary.rateLimitResetAt)}</time>. </>
            : "No reset time reported. "}{limitHint}</>} />}
        {summary && <ChatLinks session={summary} />}
        {!working && !gone && !request && !attention && !limited && !stopped && summary?.status === "idle" && pending.length > 0 &&
          <div className="request-source" role="status">
            {pending.length === 1 && <HarnessLogo harness={pending[0]!.harness} />}
            <span>Waiting for {pending.length === 1 ? harnessName(pending[0]!.harness) : pending.length + " delegated chats"}</span>
            <Button onClick={() => useUi.getState().openPanel("subagents")}>View progress</Button>
          </div>}
        {!gone && summary && client && (resumeAt !== null && limitHint
          ? <ResumeNotice key={selectedId + ":" + resumeAt} title="Usage limit has reset" detail={limitHint} resume={() =>
            client.request("session.resumeAfterLimit", { sessionId: selectedId, resetAt: resumeAt })} />
          : summary.team?.held && <ResumeNotice key={selectedId + ":held"} title="Team deliveries paused" detail="Resume to receive team messages."
            resume={() => client.request("team.resume", { sessionId: selectedId })} />)}
        {!gone && summary && goal && <GoalIndicator harness={summary.harness} key={selectedId + ":goal"} sessionId={selectedId} goal={goal}
          working={working} continuing={!!view?.nativeFollowUp} inCli={view?.cliAttached} />}
        {summary && !gone && <ChatBrowserApproval sessionId={selectedId} harness={summary.harness} />}
        {!gone && request && client && (
          <RequestCard
            key={`${selectedId}:${request.id}`}
            request={request}
            onPlan={planActions ? (markdown, action) => actOnPlan(markdown, action, request.id) : undefined}
            onHandoff={handoffPlan}
            suspended={teamSheetOpen}
            queued={(view?.requests.length ?? 1) - 1}
            onRespond={(response: RequestResponse) => client.request("session.respond", { sessionId: selectedId, requestId: request.id, response }).then(() => {})}
          />
        )}
        {!gone && attention && delegatedRequest && client && <RequestCard key={`${attention.id}:${delegatedRequest.id}`} request={delegatedRequest}
          queued={attention.delegationRequests!.length - 1} suspended={teamSheetOpen}
          source={{ title: attention.title, harness: attention.harness, open: () => useWorkspace.getState().select(attention.id) }}
          onRespond={response => client.request("session.respond", { sessionId: attention.id, requestId: delegatedRequest.id, response }).then(() => {})} />}
        {summary && gone ? <NativeGone key={selectedId} session={summary} label={gone} /> : summary && readOnly ?
          <div className="native-gone"><span>{readOnly} This conversation is read-only.</span>
            <Button onClick={() => {
              const workspace = useWorkspace.getState();
              workspace.newSession(chat ? null : summary.projectId);
              if (sessionHarness) workspace.updateDraft({ harness: sessionHarness.id });
            }}>New chat</Button></div> : summary && settings && client && (
          <Composer
            key={selectedId}
            ref={composer}
            target={{
              kind: "session",
              sessionId: selectedId,
              items: view?.items,
              historyFacts: history?.facts,
              harness: summary.harness,
              cwd: summary.cwd,
              settings,
              working,
              limitHint,
              teamMember,
              fabricTurn: view?.activeTurnKind === "fabric",
              archived: summary.archived,
              cliAttached: view?.cliAttached,
            }}
            onSend={send}
            onSteer={caps.steer ? async (input, commandOutputIds) =>
              void (await client.request("session.steer", { sessionId: selectedId, input, commandOutputIds, dispatchId: crypto.randomUUID() })) : undefined}
            onStop={interrupt}
            configurationSession={summary}
            onCompact={instructions => compactSession(client, selectedId, instructions)}
            onGoal={changeGoal}
            onSettings={(patch) => client.request("session.updateSettings", { sessionId: selectedId, patch })}
          />
        )}
      </div>
    </main>
  );
});

function ResumeNotice({ title, detail, resume }: { title: string; detail: string; resume(): Promise<unknown> }) {
  const { pending, error, act } = useAction();
  return <ComposerNotice icon={<Pause size={20} />} title={title} detail={detail} actions={<>
    <Button variant="gray" disabled={pending} onClick={() => void act(resume)}>Resume</Button>
    {error && <span role="alert">{error}</span>}
  </>} />;
}

function NewSessionScreen({ probesChecked, colors, composer, send, changeGoal }: {
  probesChecked: boolean; colors: ReturnType<typeof useHarnessColors>; composer: React.RefObject<ComposerHandle | null>;
} & Pick<ReturnType<typeof useSessionGoal>, "send" | "changeGoal">) {
  const switching = draftStore(s => !!s.launch.continuation);
  if (!probesChecked) return <main className="content" {...colors}><ConnectionBanner />
    <div className="empty-state" role="status">
      <span className="spinner" aria-hidden="true" />
      <p className="empty-subtitle">Checking harnesses…</p>
    </div></main>;
  return (
    <main className="content" {...colors}>
      <ConnectionBanner />
      <div className="new-chat">
        <h1>{switching ? "Continue with another agent" : "What should we work on?"}</h1>
        <div className="content-composer">
          <Composer
            key="new"
            ref={composer}
            target={{ kind: "new" }}
            onSend={send}
            onGoal={changeGoal}
          />
        </div>
      </div>
    </main>
  );
}
