import { ContinuationPreview } from "./ContinueChat.tsx";
import { Button } from "../ui/primitives.tsx";
import { ChatError } from "../ui/ChatError.tsx";
import { useUi } from "../state/ui.ts";
import { effectiveCapabilities } from "../state/effective-capabilities.ts";
import { ComposerEditor } from "./ComposerEditor.tsx";
import { ComposerToolbar, useComposerControls } from "./ComposerToolbar.tsx";
import { canReview } from "../panels/ReviewAction.tsx";
import { ExternalEditReview } from "./ExternalEditReview.tsx";
import { ComposerChips, ComposerPlace } from "./ComposerChips.tsx";
import { errorText } from "../../shared/error-text.ts";
import { usePromptHistory } from "./use-prompt-history.ts";
import { type HistoryIndex, type Item, type SessionSummary, type SessionSettings } from "@terret/protocol";
import { forwardRef, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { draftStore, setDrafts } from "../state/composer-drafts.ts";
import { useConnection } from "../state/connection.ts";
import { useCatalog, useWorkspace } from "../state/workspace.ts";
import { activeCatalog, useSessionView } from "../state/session-view.ts";
import { ComposerSetup } from "./ComposerSetup.tsx";
import { addQuote, emptyDraft, restoreQueuedInput, type ComposerDraft } from "./composer-input.ts";
import { useExternalEditor } from "./use-external-editor.ts";
import { composerCommandPlan, hostAction } from "./composer-commands.ts";
import { useComposerShell } from "./use-composer-shell.ts";
import { QueuedMessages } from "./QueuedMessages.tsx";
import { composerAdapter, goalBlock } from "../state/composer-adapters.ts";
import { modelReadiness } from "../state/model-readiness.ts";
import { useComposerConversation } from "./ComposerConversation.tsx";
import { useDraftSettings } from "./use-draft-settings.ts";
import { useComposerSubmission, type SubmissionActions } from "./composer-submit.ts";

export type ComposerTarget =
  | { kind: "new" }
  | {
      kind: "session";
      sessionId: string;
      items?: readonly Item[];
      historyFacts?: HistoryIndex["facts"];
      harness: string;
      cwd: string;
      settings: SessionSettings;
      working: boolean;
      limitHint?: string;
      teamMember: boolean;
      fabricTurn: boolean;
      archived?: boolean;
      cliAttached?: boolean;
    };

export type ComposerHandle = { focus(): void; quote(text: string, reply: string): boolean; aside(text: string): boolean };

type Props = SubmissionActions & {
  target: ComposerTarget;
  onStop?(): void;
  configurationSession?: SessionSummary;
  onGoal?(objective: string): Promise<void>;
  onSettings?(patch: Partial<SessionSettings>): void | Promise<unknown>;
};

/**
 * Prompt composer with context chips, the
 * input with `/` commands, then Add, permissions, model and send.
 */
export const Composer = forwardRef<ComposerHandle, Props>(function Composer({ target, onSend, onSteer, onStop, onCompact, onGoal, onSettings, configurationSession }, ref) {
  const sessionId = target.kind === "session" ? target.sessionId : undefined;
  const isNew = target.kind === "new";
  const draft = draftStore(s => s.launch);
  const harnesses = useWorkspace(s => s.harnesses);
  const probesChecked = useWorkspace(s => isNew && s.probesChecked);
  const { loadGit } = useWorkspace.getState();
  const draftId = sessionId ?? "new";
  const content = draftStore(s => s.drafts[draftId] ?? emptyDraft);
  const { text, attachments } = content;
  const changeContent = (update: (d: ComposerDraft) => ComposerDraft) =>
    setDrafts(s => ({ [draftId]: update(s[draftId] ?? emptyDraft) }));
  const [error, setError] = useState<string | null>(null);
  const client = useConnection(s => s.client);
  const connected = useConnection(s => s.state === "open");
  const activeClient = connected ? client : undefined;
  const { state: shell, error: shellError } = useComposerShell(activeClient, sessionId);
  const empty = !text.trim() && !attachments.length && !content.terminalSelections?.length && !content.quotes?.length && !content.findings?.length && !content.chats?.length && !content.reviewComments?.length && !shell?.pending.length && content.plan?.planAction !== "implement";
  const input = useRef<HTMLTextAreaElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const harness = isNew ? draft.harness : target.harness;
  const team = target.kind === "session" && target.teamMember;
  const prompts = usePromptHistory(activeClient, harness, draftId, content, changeContent, setError, team);
  const editorSettings = useConnection(s => s.settings?.editor);
  const vimEnabled = !team && !!editorSettings?.vim;
  const external = useExternalEditor(draftId, !team);
  useImperativeHandle(ref, () => ({
    focus: () => input.current?.focus(),
    quote: (selection, reply) => {
      if (team || target.kind !== "session" || target.archived || !selection.trim()) return false;
      changeContent(d => addQuote(d, selection, reply));
      input.current!.focus({ preventScroll: true });
      return true;
    },
    aside: selection => {
      if (!side || !selection.trim()) return false;
      conversation.ask("", selection);
      return true;
    },
  }));
  const info = harnesses.find(h => h.id === harness);
  const caps = info?.capabilities;
  const presentation = caps?.presentation;
  const adapter = composerAdapter(info);
  const project = useWorkspace(s => isNew ? s.projects.find(p => p.id === draft.projectId) : undefined);
  const cwd = isNew ? (draft.continuation?.cwd ?? project?.path ?? null) : target.cwd;

  const working = !isNew && target.working;
  const limitHint = !isNew && target.limitHint;
  const projectGit = useWorkspace(s => isNew && draft.projectId ? s.git[draft.projectId] : undefined);
  const probe = useWorkspace(s => s.probes[harness]);
  const gitError = useWorkspace(s => isNew && draft.projectId ? s.gitErrors[draft.projectId] : undefined);
  const gitAvailable = probe?.setup?.gitAvailable;
  useEffect(() => {
    if (connected && isNew && draft.projectId) void loadGit(draft.projectId);
  }, [connected, isNew, draft.projectId, loadGit, gitAvailable]);

  const live = useSessionView(s => sessionId && s.sessionId === sessionId ? activeCatalog(s.view) : undefined);
  const fallback = useCatalog(harness, cwd ?? "", !!info && !live, caps?.dynamicConfiguration ? sessionId : undefined);
  const catalogState = live ? { catalog: live } : fallback;
  const catalog = catalogState?.catalog ?? null;
  const integrations = useConnection(s => s.settings?.integrations);
  const chatProject = !team && integrations?.enabled && integrations.chatAccess !== "off" &&
    (configurationSession?.terretTools ?? effectiveCapabilities(info, catalog).terretTools)
    ? (isNew ? draft.projectId : configurationSession?.projectId) : undefined;
  const attachmentTypes = effectiveCapabilities(info, catalog).attachmentTypes;
  const canAttach = !attachmentTypes || attachmentTypes.some(type => type !== "file");
  const { settings, workspace, nativePlan, inheritedMode } = useDraftSettings({ target, adapter, draft, project, projectGit, harness, cwd, catalogState });
  const showError = (err: unknown) => setError(errorText(err));

  const { applySettings, toolbar, workspace: workspaceControl, modelError, retryModel, pickerContext, pendingModel } = useComposerControls({
    target, info, adapter, harness, harnesses, cwd, catalogState, settings, inheritedMode,
    onSettings, setError, showError,
  });
  const reasonId = useId();
  const archived = target.kind === "session" && target.archived;
  const side = !team && !isNew && !archived && caps?.sideQuestion ? { alias: adapter.sideAlias } : undefined;
  const soloSession = configurationSession && !configurationSession.team && !configurationSession.teamMember && !configurationSession.archived &&
    !configurationSession.nativeGone && !team ? configurationSession : undefined;
  const conversation = useComposerConversation({
    sessionId: team ? undefined : sessionId, configurationSession: soloSession, info, client, changeContent, input,
  });
  const reviewSession = soloSession && !(target.kind === "session" && target.cliAttached) && canReview(soloSession, catalog)
    ? soloSession : undefined;
  const { cliProblem, required, permissionWarning, modelBlock, reason } = modelReadiness(
    pickerContext, info, info?.displayName ?? harness, probe, probesChecked, catalogState?.error, pendingModel, adapter);
  const unsupported = attachmentTypes && attachments.some(({ part }) =>
    part.type !== "skill" && !attachmentTypes.includes(part.type === "document" ? part.mediaType : part.type));
  const modelReason = reason || (unsupported ? "Remove attachments this agent can’t read." : undefined);
  useLayoutEffect(() => {
    if (!modelReason) return;
    const modelReadiness = { target: draftId, reason: modelReason };
    useUi.setState({ modelReadiness });
    return () => { useUi.setState({ modelReadiness: undefined }); };
  }, [draftId, modelReason]);
  const goalReason = (argument: string) => goalBlock(adapter.goal, argument ? adapter.goal?.patch(argument) : undefined,
    { connected, modelBlock: modelReason, working, inCli: target.kind === "session" && target.cliAttached });
  const host = [
    hostAction("plan", !!caps?.planMode && !team && !archived,
      () => !connected ? "Waiting for the server connection." : working ? "Wait for the current turn to finish before changing plan mode." : undefined,
      () => applySettings({ planMode: true })),
    hostAction("goal", !!onGoal, goalReason,
      async objective => { await onGoal?.(objective); }),
  ];
  const { action, query, options: commandOptions, sideQuestion: canAskAside } = composerCommandPlan(content, {
    host, configuration: conversation.configurationCommands, reuse: conversation.availableReuse, side, compact: adapter.compact,
    native: catalog?.commands ?? [],
  });
  const shellMode = action.kind === "shell";

  const { submit, sending, blocked, attempts } = useComposerSubmission({
    action, target, client, content, cwd, inputRules: presentation?.input, commands: catalog?.commands, shell,
    connected, modelReason, empty, compact: adapter.compact, soloSession: !!soloSession,
    changeContent, setError, showError,
    runConversationAction: conversation.run, recordPrompt: prompts.record, onSend, onSteer, onCompact,
  });
  const showReason = !!blocked && (!empty || attempts > 0 || !!cliProblem || !!permissionWarning || !!modelBlock);
  const setupBlocksSend = info && showReason && (blocked === cliProblem || blocked === catalogState?.error);
  // Existing sessions can keep running even if a prerequisite for starting a new CLI disappears.
  const showSetup = info && (setupBlocksSend || (!isNew && connected && required));
  const sendError = error || content.shellError || shellError || gitError;
  const sendsMessage = action.kind === "send" || action.kind === "compact";
  const canSteer = working && !limitHint && !!onSteer && !content.plan && !content.goal && sendsMessage;
  const canInterrupt = working && !limitHint && sendsMessage && !shell?.running;

  return <div className="composer" ref={frame}>
    {!isNew && activeClient && <QueuedMessages client={activeClient} sessionId={target.sessionId}
      team={target.teamMember} limitHint={target.limitHint} sending={sending} onEdit={(parts, compact) => {
        changeContent(d => restoreQueuedInput(d, parts, target, presentation?.input, compact));
        input.current?.focus();
      }} />}
    <ComposerChips target={target}
      content={content} changeContent={changeContent} onError={showError} planMode={settings.planMode}
      stagedGoal={adapter.goal?.stageFirstPrompt} team={team} sending={sending} working={working} empty={empty} shell={shell}
      leavePlan={() => {
        setError(null);
        void applySettings({ planMode: false, ...(nativePlan && { mode: adapter.defaultPermission }) }).then(() => {
          changeContent(d => d.plan?.planAction === "revise" ? { ...d, plan: undefined } : d);
        }).catch(showError);
      }} />

    {showSetup && <ComposerSetup key={harness} harness={info} probe={probe} cwd={cwd} sessionId={sessionId}
      canSwitch={isNew && harnesses.length > 1} catalogError={setupBlocksSend && !cliProblem ? catalogState?.error : undefined}
      reasonId={setupBlocksSend ? reasonId : undefined} attempts={setupBlocksSend ? attempts : 0} />}
    {shellMode && <div className="composer-warning">This command runs as you, with your terminal permissions.</div>}
    {sendError && <ChatError>{sendError}</ChatError>}
    {!team && <ExternalEditReview external={external} />}
    {modelError && <ChatError action={<Button variant="gray" onClick={retryModel}>Retry</Button>}>{modelError.message}</ChatError>}
    {conversation.sheets}
    <div className={isNew ? "composer-set" : undefined}>
      <div className="composer-box focus-field">
        <ComposerEditor chatProject={chatProject} frame={frame} fileInput={fileInput} draftId={draftId} content={content} changeContent={changeContent} setError={setError} input={input}
          cwd={cwd} team={team} vimEnabled={vimEnabled} prompts={prompts} query={query} commandOptions={commandOptions} attachmentTypes={attachmentTypes}
          shellMode={shellMode} shellRunning={!!shell?.running} working={working} canSteer={canSteer} canInterrupt={!!canInterrupt}
          showSideQuestion={canAskAside ? conversation.ask : undefined} submit={submit} onStop={onStop} />
        <ComposerToolbar {...toolbar}
          addMenu={{
            interrupt: canInterrupt ? { enabled: !blocked, run: () => void submit("interrupt-and-send") } : undefined,
            history: team ? undefined : prompts.show,
            sideQuestion: canAskAside ? conversation.ask : undefined,
            editor: !team && !archived && editorSettings?.external !== "off" ? {
              enabled: connected && external.edit?.status !== "editing" && external.edit?.status !== "conflict",
              run: () => void external.open(),
            } : undefined,
            attach: canAttach ? () => fileInput.current?.click() : undefined,
            workspace: workspaceControl,
            resources: conversation.resources ? conversation.openResources : undefined,
            host, planMode: settings.planMode, sending,
            runHost: command => { setError(null); void command.invoke("").run().catch(showError); },
          }}
          reviewSession={reviewSession}
          working={working} sending={sending} connected={connected} interrupt={canInterrupt && !empty ? () => void submit("interrupt-and-send") : undefined}
          shellMode={shellMode} stopCommand={shell?.running && target.kind === "session" ?
            () => void client?.request("terminal.command.stop", { sessionId: target.sessionId, id: shell.running! }).catch(showError) : undefined}
          onStop={onStop} reasonId={showReason ? reasonId : undefined} blocked={blocked} onSend={() => void submit("send")} />
        {showReason && !setupBlocksSend &&
          <div id={reasonId} className="composer-send-reason" role="status">
            <span key={attempts}>{attempts > 0 && "Can’t send. "}{blocked}</span>
          </div>}
      </div>
      {isNew && draft.continuation && <ContinuationPreview link={draft.continuation} supported={chatProject !== undefined} />}
      {isNew && !draft.continuation && <ComposerPlace project={project} projectGit={projectGit} workspace={workspace} onError={showError} />}
    </div>
  </div>;
});
