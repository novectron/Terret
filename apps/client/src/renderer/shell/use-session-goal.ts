import type { SessionView, SessionSummary } from "@terret/protocol";
import { useSessionView } from "../state/session-view.ts";
import { useUi } from "../state/ui.ts";
import { draftStore } from "../state/composer-drafts.ts";
import { useConnection } from "../state/connection.ts";
import { useWorkspace, useHarnessInfo } from "../state/workspace.ts";
import { canSetDraftGoal, composerAdapter } from "../state/composer-adapters.ts";
import { clearPendingPrompt, showPendingPrompt } from "../state/pending-prompts.ts";
import type { SubmissionActions } from "./composer-submit.ts";

export function effectiveSettings(view?: SessionView | null, summary?: SessionSummary) {
  return view?.settings ?? summary?.settings;
}

export function useSessionGoal(selectedId: string | null) {
  const client = useConnection(s => s.client);
  const draft = draftStore(s => s.launch);
  const summary = useWorkspace(s => selectedId ? s.sessions[selectedId] : undefined);
  const harness = summary?.harness ?? draft.harness;
  const adapter = composerAdapter(useHarnessInfo(harness)).goal;
  const view = useSessionView(s => selectedId && s.sessionId === selectedId ? s.view : null);
  const facts = useSessionView(s => s.sessionId === selectedId ? s.history?.facts : undefined);
  const catalog = useWorkspace(s => selectedId ? null : s.catalog(harness, s.projects.find(p => p.id === draft.projectId)?.path ?? ""));
  const teamMember = !!(summary?.team || summary?.teamMember);
  const prompted = facts?.hasModelPrompt ?? !!view?.items.some(item => item.kind === "user_message" && item.turnId !== null && item.status === "completed");
  const draftGoal = !selectedId && canSetDraftGoal(adapter, catalog);
  const available = summary && !summary.archived && !summary.nativeGone && !teamMember && adapter && (adapter.beforePrompt || prompted);
  const goal = draftGoal ? null : available ? view?.goal : undefined;
  const stage = draftGoal || (!!adapter?.stageFirstPrompt && !prompted && goal === null);
  const startGoal = stage ? (objective: string, budget?: number | null) => useWorkspace.getState().startGoal(objective, selectedId ?? undefined, budget) : undefined;
  const changeGoal = client && adapter && goal !== undefined ? async (argument: string) => {
    if (!argument || !selectedId && !adapter.patch(argument)?.objective) useUi.getState().openPanel("goal");
    else if (startGoal) await startGoal(argument);
    else if (selectedId) await client.request("session.updateGoal", { sessionId: selectedId, patch: adapter.patch(argument) });
  } : undefined;
  const send: SubmissionActions["onSend"] = async (input, mode, commandOutputIds, content, intent) => {
    if (content?.goal && adapter?.stageFirstPrompt && !teamMember)
      return useWorkspace.getState().startWithGoal(input, content, selectedId ?? undefined, commandOutputIds, intent);
    if (!selectedId) {
      const sessionId = await useWorkspace.getState().startSession(input, undefined, intent);
      return sessionId ? { sessionId } : null;
    }
    if (!client || !summary) return null;
    // An idle chat starts at once, so show the prompt before the CLI echoes it. A busy chat lists it as queued.
    const immediate = !teamMember && summary.status !== "working" && !view?.activeTurnId;
    const dispatchId = crypto.randomUUID();
    if (immediate) showPendingPrompt(selectedId, input, dispatchId);
    try {
      const { turnId } = await client.request("session.send", { sessionId: selectedId, input, mode, commandOutputIds, dispatchId });
      if (!turnId) clearPendingPrompt(selectedId, dispatchId);
    } catch (err) {
      clearPendingPrompt(selectedId, dispatchId);
      throw err;
    }
  };
  return { goal, adapter, harness, startGoal, changeGoal, send };
}
