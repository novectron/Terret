import type { CommandOption, HarnessPresentation } from "@terret/protocol";
import type { TerretClient } from "@terret/client-sdk";
import { compactCommandName, type ComposerAdapter } from "../state/composer-adapters.ts";
import { slashDraft, type ComposerDraft } from "./composer-input.ts";
import { configurationAction } from "./configuration-commands.ts";
import { reuseActions, type ReuseAction } from "./ConversationReuse.tsx";

const hostSideQuestion = "btw";
const hostCommands = {
  plan: { name: "plan", label: "Plan mode", description: "Turn on plan mode", argumentHint: "[prompt]", kind: "command" },
  goal: { name: "goal", label: "Goal", description: "Set a goal to keep pursuing", argumentHint: "[objective]", kind: "command" },
} as const;

type HostCommand = keyof typeof hostCommands;

type HostInvocation = {
  kind: "host"; name: HostCommand; argument: string; unavailable?: string;
  run(): Promise<{ prompt?: string }>;
};

export type HostAction = typeof hostCommands[HostCommand] & {
  visible: boolean; unavailable?: string;
  invoke(argument: string): HostInvocation;
};

export function hostAction(name: HostCommand, visible: boolean, blocked: (argument: string) => string | undefined,
  dispatch: (argument: string) => Promise<unknown>): HostAction {
  const command = hostCommands[name];
  const unavailable = visible ? blocked("") : command.label + " is unavailable for this session.";
  return { ...command, visible, unavailable, invoke(argument) {
    const reason = argument && visible ? blocked(argument) : unavailable;
    return { kind: "host", name, argument, unavailable: reason, async run() {
      if (reason) throw new Error(reason);
      await dispatch(argument);
      return name === "plan" && argument ? { prompt: argument } : {};
    } };
  } };
}

export type ComposerAction =
  | { kind: "send" }
  | { kind: "shell"; command: string }
  | HostInvocation
  | { kind: "compact"; instructions?: string }
  | { kind: "reuse"; action: ReuseAction; argument: string }
  | { kind: "side"; argument: string }
  | { kind: "configuration"; section: NonNullable<ReturnType<typeof configurationAction>> };

export const compactCommand = "/" + compactCommandName;

export async function compactSession(client: TerretClient, sessionId: string, instructions?: string) {
  await client.request("session.compact", { sessionId, instructions });
}

export function composerCommandPlan(draft: ComposerDraft, { native, host, configuration, reuse, side, compact }: {
  native: readonly CommandOption[]; host: readonly HostAction[]; configuration?: HarnessPresentation["configurationCommands"];
  reuse: readonly ReuseAction[]; side?: { alias?: string }; compact?: ComposerAdapter["compact"];
}) {
  const sideNames = side ? [...new Set([hostSideQuestion, side.alias].filter((name): name is string => !!name))] : [];
  type Entry = { option: CommandOption; resolve(argument: string): ComposerAction | undefined; visible?: boolean };
  const entries: Entry[] = [
    ...reuse.map(name => ({ option: { name, description: reuseActions[name], kind: "command" } as const,
      resolve: (argument: string) => ({ kind: "reuse", action: name, argument } as const) })),
    ...sideNames.map(name => ({ option: { name, description: "Ask a side question", kind: "command", argumentHint: "[question]" } as const,
      resolve: (argument: string) => ({ kind: "side", argument } as const) })),
    ...(configuration ?? []).map(({ name, description }) => ({ option: { name, description, kind: "command" } as const,
      resolve: (argument: string) => {
        if (draft.attachments.length || draft.plan) return;
        const section = configurationAction(configuration, name, argument);
        if (section) return { kind: "configuration", section } as const;
      } })),
    ...host.map(command => ({ option: command, visible: command.visible && !command.unavailable,
      resolve: command.invoke })),
  ];
  const { name, token, argument, literal, query } = slashDraft(draft);
  // Reserved commands remain reserved when unavailable. Pasted or recalled literal input bypasses them.
  const action: ComposerAction = draft.text.startsWith("!") && literal !== "!" ? { kind: "shell", command: draft.text.slice(1).trim() }
    : !literal ? entries.find(entry => entry.option.name === name)?.resolve(argument)
      ?? (compact && token === compact.commandName ? { kind: "compact", instructions: argument || undefined } : { kind: "send" })
    : { kind: "send" };
  const options = [...entries.filter(entry => entry.visible !== false).map(entry => entry.option),
    ...native.filter(option => !entries.some(entry => entry.option.name === option.name.toLowerCase()))];
  return { action, query, options, sideQuestion: sideNames.length > 0 };
}
