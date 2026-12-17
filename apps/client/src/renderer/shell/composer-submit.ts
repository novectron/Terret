import { managedAttachmentPrefix } from "@terret/protocol";
import type { TerretClient } from "@terret/client-sdk";
import type { CommandOption, HarnessPresentation, UserInput } from "@terret/protocol";
import { draftActivity, draftStore, updateActivity } from "../state/composer-drafts.ts";
import { attachmentName, buildInput, editDraftText, removeSentDraft, type ComposerDraft } from "./composer-input.ts";
import { useKeyedState } from "./use-keyed-state.ts";
import { runComposerCommand } from "./use-composer-shell.ts";
import type { composerAdapter } from "../state/composer-adapters.ts";
import type { ComposerTarget } from "./Composer.tsx";
import { beginSessionCreation, type NewSessionIntent } from "../state/navigation.ts";
import type { usePromptHistory } from "./use-prompt-history.ts";
import type { ComposerAction } from "./composer-commands.ts";

export function sendBlock({ action, connected, sending, reading, shellRunning, modelReason, empty }: {
  action: ComposerAction;
  connected: boolean; sending: boolean; reading: number; shellRunning: boolean;
  modelReason?: string; empty: boolean;
}) {
  if (!connected) return "Waiting for the server connection.";
  if (sending) return "Sending…";
  if (reading) return "Reading attachments…";
  if (shellRunning) return "Wait for the shell command to finish.";
  switch (action.kind) {
    case "shell": return action.command ? undefined : "Enter a shell command.";
    case "reuse":
    case "side":
    case "configuration": return;
    case "host":
      return action.unavailable || (action.name === "plan" && action.argument ? modelReason : undefined);
  }
  return modelReason || (empty ? "Write a message to send." : undefined);
}

export type SubmitMode = "send" | "steer" | "interrupt-and-send";
export type SubmissionActions = {
  onSend(input: UserInput, mode?: "interrupt-and-send", commandOutputIds?: string[], content?: ComposerDraft, intent?: NewSessionIntent): Promise<void | null | { sessionId: string; content?: ComposerDraft }>;
  onSteer?(input: UserInput, commandOutputIds?: string[]): Promise<void>;
  onCompact?(instructions?: string): Promise<void>;
};

export function useComposerSubmission({
  action, target, client, content, cwd, inputRules, commands, shell, connected, modelReason, empty,
  compact, soloSession, changeContent, setError, showError, runConversationAction, recordPrompt, onSend, onSteer, onCompact,
}: SubmissionActions & {
  action: ComposerAction; target: ComposerTarget; client?: TerretClient;
  content: ComposerDraft; cwd: string | null; inputRules?: HarnessPresentation["input"]; commands?: CommandOption[];
  shell?: { pending: { id: string }[]; running?: string | null }; connected: boolean;
  modelReason?: string; empty: boolean;
  compact?: ReturnType<typeof composerAdapter>["compact"]; soloSession: boolean;
  changeContent(update: (draft: ComposerDraft) => ComposerDraft): void;
  setError(message: string | null): void; showError(error: unknown): void;
  runConversationAction(action: Extract<ComposerAction, { kind: "configuration" | "reuse" | "side" }>): Promise<void>;
  recordPrompt: ReturnType<typeof usePromptHistory>["record"];
}) {
  const draftId = target.kind === "new" ? "new" : target.sessionId;
  const { text } = content;
  const sending = draftActivity(s => !!s[draftId]?.sending);
  const reading = draftActivity(s => s[draftId]?.reading ?? 0);
  const blocked = sendBlock({ action, connected, sending, reading, shellRunning: !!shell?.running, modelReason, empty });
  const [attempts, setSendAttempts] = useKeyedState(blocked, 0);
  const submit = async (mode: "send" | "steer" | "interrupt-and-send") => {
    if (blocked || !client) { setSendAttempts(attempts + 1); return; }
    const clear = () => changeContent(d => d.text === text && d.commandIntent?.source === content.commandIntent?.source ? editDraftText(d, "") : d);
    const commandOutputIds = shell?.pending.map(output => output.id);
    const build = async (outbound: ComposerDraft) => {
      for (const { part } of outbound.attachments) {
        if ((part.type === "document" || part.type === "image") && part.path.startsWith(managedAttachmentPrefix) &&
          (await window.terret.readAttachment(part.path, false)).missing)
          throw new Error(attachmentName(part) + " is missing. Remove or reattach it before sending.");
      }
      return buildInput(outbound, inputRules, commands, !!commandOutputIds?.length, cwd,
        target.kind === "session" ? target.items : undefined, target.kind === "session" ? target.historyFacts : undefined) ?? [];
    };
    if (draftActivity.getState()[draftId]?.sending || draftActivity.getState()[draftId]?.reading) return;
    updateActivity(draftId, current => ({ ...current, sending: true }));
    setError(null);
    const intent = target.kind === "new" && (action.kind === "send" || action.kind === "compact" ||
      action.kind === "host" && action.name === "plan" && action.argument) ? beginSessionCreation() : undefined;
    try {
      let built: UserInput;
      switch (action.kind) {
        case "shell":
          await runComposerCommand(client, draftId, content);
          return;
        case "reuse":
        case "side":
        case "configuration":
          await runConversationAction(action);
          clear();
          return;
        case "host": {
          const { prompt } = await action.run();
          if (intent) intent.draft = draftStore.getState().launch;
          if (prompt === undefined) { clear(); return; }
          built = await build(editDraftText(content, prompt, "literal"));
          break;
        }
        case "compact":
          built = await build(content);
          if (soloSession && compact?.instructionsError && action.instructions)
            throw new Error(compact.instructionsError);
          if (!content.plan && mode !== "interrupt-and-send" && onCompact &&
            compact?.fromComposer(action.instructions, soloSession) &&
            built.length === 1 && built[0]?.type === "text") {
            await onCompact(action.instructions);
            clear();
            return;
          }
          break;
        case "send":
          built = await build(content);
          break;
      }
      if (!built.length && !commandOutputIds?.length) return;
      let receipt: Awaited<ReturnType<SubmissionActions["onSend"]>> = undefined;
      if (action.kind !== "host" && mode === "steer" && !content.plan && !content.goal && onSteer) await onSteer(built, commandOutputIds);
      else receipt = await onSend(built, action.kind !== "host" && mode === "interrupt-and-send" ? mode : undefined, commandOutputIds, content, intent);
      if (receipt === null) return;
      recordPrompt(receipt?.sessionId ?? (target.kind === "session" ? target.sessionId : undefined), receipt?.content ?? content);
      changeContent(d => removeSentDraft(d, receipt?.content ?? content, !!receipt?.content));
    } catch (err) {
      showError(err);
    } finally {
      updateActivity(draftId, current => ({ ...current, sending: false }));
    }
  };
  return { submit, sending, blocked, attempts };
}
