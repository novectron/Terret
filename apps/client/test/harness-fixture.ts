import { describeHarness, type Harness } from "@terret/harness-api";
import { ClaudeHarness } from "@terret/harness-claude";
import { CodexHarness } from "@terret/harness-codex";
import { HarnessInfo, type CommandOption, type HistoryIndex, type Item, type UserInput } from "@terret/protocol";
import { buildInput as composeInput, restoreQueuedInput as restoreInput, type ComposerDraft } from "../src/renderer/shell/composer-input.ts";

const ctx = { log() {} };
const adapters: Harness[] = [new ClaudeHarness(ctx), new CodexHarness(ctx)];

export const harnessInfo = Object.fromEntries(adapters.map(adapter => [
  adapter.id, HarnessInfo.parse(describeHarness(adapter)),
]));

export const harnessPresentation = (id: string) => harnessInfo[id]!.capabilities.presentation!;
export const inputRules = (id: string) => harnessPresentation(id).input;

export function buildInput(draft: ComposerDraft, harness: string, commands?: CommandOption[], hasCommandOutput?: boolean,
  cwd?: string | null, history?: readonly Item[], facts?: HistoryIndex["facts"]) {
  return composeInput(draft, inputRules(harness), commands, hasCommandOutput, cwd, history, facts);
}

export function restoreQueuedInput(draft: ComposerDraft, input: UserInput, session: { cwd: string; harness: string }) {
  return restoreInput(draft, input, session, inputRules(session.harness));
}
