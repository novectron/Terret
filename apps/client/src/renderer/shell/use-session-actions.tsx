import { useCallback, useMemo, useReducer, useState, type RefObject } from "react";
import { CHATS_PROJECT_ID, type HarnessInfo, type RewindChoices, type RewindFileSource, type SessionSummary, type SessionView } from "@terret/protocol";
import { PrivatePath } from "../ui/Disclosure.tsx";
import { errorText } from "../../shared/error-text.ts";
import { useRequest } from "../state/use-request.ts";
import { useAction } from "../ui/use-action.ts";
import { useUi } from "../state/ui.ts";
import { Button, Sheet, SheetActions } from "../ui/primitives.tsx";
import { restoreComposerInput, revisePlan } from "../state/composer-drafts.ts";
import type { TranscriptActions } from "../transcript/actions.ts";
import { RewindSheet } from "./RewindSheet.tsx";
import { updateRewinds } from "./rewind.ts";
import { useWorkspace } from "../state/workspace.ts";
import { useConnection } from "../state/connection.ts";
import type { ComposerHandle } from "./Composer.tsx";

type SessionContext = {
  selectedId: string | null; summary?: SessionSummary; view: SessionView | null;
  caps: HarnessInfo["capabilities"]; teamMember: boolean; working: boolean; gone: boolean;
  composer: RefObject<ComposerHandle | null>;
};

function useRewind({ selectedId, summary, view, caps, teamMember, working, gone, composer }: SessionContext, compacted: Set<string>) {
  const client = useConnection(s => s.client);
  const chat = summary?.projectId === CHATS_PROJECT_ID;
  const [rewinds, setRewind] = useReducer(updateRewinds, {});
  const rewinding = selectedId ? rewinds[selectedId] : undefined;
  const rewindAvailable = !gone && !!caps.rewindConversation && !!client && !!view;
  const canRewind = rewindAvailable && !working;
  const rewindTurn = rewinding?.turnId;
  const rewindFolder = summary?.cwd;
  const [fileAvailability, setFileAvailability] = useState<{ key: string; source: RewindFileSource | null }>();
  const availabilityKey = JSON.stringify([selectedId, rewindTurn, rewindFolder]);
  const fileSource = chat || teamMember ? null : fileAvailability?.key === availabilityKey ? fileAvailability.source : undefined;
  useRequest([client, selectedId, rewindTurn, availabilityKey, chat, teamMember, working], () => client && selectedId && rewindTurn && !chat && !teamMember && !working ? client.request("session.rewindFilesAvailability", { sessionId: selectedId, turnId: rewindTurn }) : undefined,
    source => setFileAvailability({ key: availabilityKey, source }), () => setFileAvailability({ key: availabilityKey, source: null }));
  async function rewind(choices: RewindChoices) {
    if (!canRewind || !client || !summary || !rewinding || rewinding.status === "working") return;
    const sessionId = summary.id;
    const request = { ...rewinding, choices };
    setRewind({ sessionId, request: { ...request, status: "working" } });
    try {
      const result = await client.request("session.rewind", { sessionId, turnId: request.turnId, promptId: request.promptId,
        choices, fileSource: choices.files ? fileSource ?? undefined : undefined });
      if (result.conversation && request.input) restoreComposerInput(summary, request.input, caps.presentation?.input);
      setRewind({ sessionId, request: { ...request, status: "done", result } });
    } catch (err) {
      setRewind({ sessionId, request: { ...request, status: "failed", error: errorText(err) } });
    }
  }

  const rewindSheet = selectedId && !gone && rewinding && <RewindSheet key={selectedId} request={rewinding} teamMember={teamMember} fileSource={fileSource}
    compacted={compacted.has(rewinding.turnId)}
    available={rewindAvailable} turnRunning={working} onSubmit={rewind} onClose={() => setRewind({ sessionId: selectedId, request: null })}
    focusComposer={() => { if (useWorkspace.getState().selectedSessionId === selectedId) composer.current?.focus(); }}
    onChoose={choices => setRewind({ sessionId: selectedId, request: { ...rewinding, choices } })} />;
  return { canRewind, setRewind, rewindSheet };
}

function usePlanHandoff({ selectedId, summary, view, caps, teamMember, working, gone, composer }: SessionContext) {
  const client = useConnection(s => s.client);
  const [planReview, setPlanReview] = useState<{ sessionId: string; id: string; cwd: string; differences: string[] }>();
  const { pending: planSending, error: planError, reset, act } = useAction();
  const planActions = caps.planActions && !teamMember && !gone;
  const handoffAvailable = caps.planMode && !teamMember && !gone && !summary?.archived;
  const actOnPlan = useCallback(async (markdown: string, action: "implement" | "revise" | "new-chat", requestId?: string) => {
    if (!client || !selectedId || !(action === "new-chat" ? handoffAvailable : planActions)) return;
    const sessionId = selectedId;
    if (action === "new-chat") {
      const { session: summary, confirmation } = await client.request("session.implementPlan", { sessionId, plan: markdown });
      useWorkspace.setState(state => ({ sessions: { ...state.sessions, [summary.id]: summary } }));
      if (confirmation) {
        reset();
        setPlanReview({ sessionId: summary.id, cwd: summary.cwd, ...confirmation });
      } else if (useWorkspace.getState().selectedSessionId === sessionId) useWorkspace.getState().select(summary.id);
      return;
    }
    if (action === "revise") await client.request("session.updateSettings", { sessionId, patch: { planMode: true } });
    if (requestId) {
      await client.request("session.respond", { sessionId, requestId, response: { kind: "decision", decision: action === "implement" ? "allow" : "deny" } });
    } else if (action === "implement") {
      await client.request("session.send", { sessionId, input: [{ type: "text", text: markdown, planAction: action }] });
    }
    if (action === "revise") {
      revisePlan(sessionId, markdown);
      if (useWorkspace.getState().selectedSessionId === sessionId) composer.current?.focus();
    }
  }, [client, selectedId, planActions, handoffAvailable]);
  const handoffPlan = useMemo(() => handoffAvailable && client ? (markdown: string) => actOnPlan(markdown, "new-chat") : undefined,
    [actOnPlan, handoffAvailable, client]);
  const canActOnPlan = planActions && !!client && !working && !view?.requests.length;
  const planSheet = planReview && <Sheet title="Review plan handoff" confirm busy={planSending} onClose={() => setPlanReview(undefined)}>
    <p className="sheet-text">Implementation folder <PrivatePath path={planReview.cwd} /></p>
    <ul className="sheet-text">{planReview.differences.map(change => <li key={change}>{change}</li>)}</ul>
    {planError && <p className="sheet-error" role="alert">{planError}</p>}
    <SheetActions>
      <Button variant="filled" disabled={!client || planSending || !!planError} onClick={() => void act(async () => {
        await client!.request("session.confirmPlanHandoff", { sessionId: planReview.sessionId, confirmationId: planReview.id });
        setPlanReview(undefined);
        useWorkspace.getState().select(planReview.sessionId);
      })}>Send plan</Button>
    </SheetActions>
  </Sheet>;
  return { planActions, actOnPlan, handoffPlan, canActOnPlan, planSheet };
}

export function useSessionActions(context: SessionContext, compacted: Set<string>) {
  const { selectedId, summary, view, caps, teamMember, working, gone, composer } = context;
  const client = useConnection(s => s.client);
  const { planActions, actOnPlan, handoffPlan, canActOnPlan, planSheet } = usePlanHandoff(context);
  const { canRewind, setRewind, rewindSheet } = useRewind(context, compacted);
  const { act: fork, error: forkError, setError, reset } = useAction();
  const [dismissedSuggestion, setDismissedSuggestion] = useState<{ sessionId: string; id: string }>();
  const actions = useMemo<TranscriptActions>(() => ({
    openFile: selectedId ? (path, line, childId) => useUi.getState().showFile(selectedId, path, line, childId) : undefined,
    historySessionId: selectedId ?? undefined,
    attachmentSessionId: !teamMember ? selectedId ?? undefined : undefined,
    stopChild: client && selectedId && !gone && !summary?.archived
      ? (childId, stopId) => client.request("session.stopChild", { sessionId: selectedId, childId, stopId }) : undefined,
    forkChild: caps.forkChild && client && selectedId && !gone && !summary?.archived
      ? childId => useWorkspace.getState().forkSession(selectedId, undefined, undefined, childId) : undefined,
    plan: canActOnPlan ? actOnPlan : undefined,
    teamSuggestionDismissed: selectedId ? id => {
      if (useWorkspace.getState().selectedSessionId !== selectedId) return;
      composer.current?.focus();
      setDismissedSuggestion({ sessionId: selectedId, id });
    } : undefined,
    handoffPlan: !working && !view?.requests.length ? handoffPlan : undefined,
    retryGuardianDenial: client && selectedId && summary && caps.guardianRetry && !teamMember && !summary.archived && !gone
      ? async actionId => { await client.request("session.retryGuardianDenial", { sessionId: selectedId, actionId }); } : undefined,
    rewind: canRewind && selectedId ? (turnId, input, choices = { conversation: true, files: false }, promptId) => setRewind({ sessionId: selectedId,
      request: { turnId, promptId, input, choices, status: "confirm" },
    }) : undefined,
    fork: !gone && caps.fork && !teamMember && selectedId && client ? (point, input) => void fork(async () => {
      const child = await useWorkspace.getState().forkSession(selectedId, point, input);
      requestAnimationFrame(() => { if (useWorkspace.getState().selectedSessionId === child) composer.current?.focus(); });
    }, err => {
      if (useWorkspace.getState().selectedSessionId === selectedId) setError(errorText(err));
    }) : undefined,
  }), [gone, summary?.archived, summary?.harness, caps.fork, caps.forkChild, caps.guardianRetry, canRewind, teamMember, selectedId, client, canActOnPlan, actOnPlan, handoffPlan, working, view?.requests.length]);
  const forkSheet = forkError && <Sheet title="Couldn’t fork this conversation" onClose={reset}>
    <p className="sheet-text sheet-error" role="alert">{forkError}</p>
  </Sheet>;
  return { actions, planActions, actOnPlan, handoffPlan, dismissedSuggestion, sheets: <>{rewindSheet}{forkSheet}{planSheet}</> };
}
