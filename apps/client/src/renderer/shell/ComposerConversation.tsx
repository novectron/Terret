import type { TerretClient } from "@terret/client-sdk";
import type { HarnessInfo, SessionSummary } from "@terret/protocol";
import { useState, type RefObject } from "react";
import { ConversationReuseSheet, reuseActions, useCopyReply, type ReuseAction } from "./ConversationReuse.tsx";
import { SideQuestionSheet } from "./SideQuestionSheet.tsx";
import { NativeSettings } from "./NativeSettings.tsx";
import { InstructionSheet } from "./InstructionSheet.tsx";
import type { configurationAction } from "./configuration-commands.ts";
import type { ComposerAction } from "./composer-commands.ts";
import { appendMcpResource, editDraftText, type ComposerDraft } from "./composer-input.ts";

type Section = NonNullable<ReturnType<typeof configurationAction>>;
type ConversationAction = Extract<ComposerAction, { kind: "configuration" | "reuse" | "side" }>;
type SheetRoute = { kind: "configuration"; section: Section | "settings" }
  | { kind: "side"; initial: string; quote?: string }
  | { kind: "reuse"; action: Exclude<ReuseAction, "copy"> };

export function useComposerConversation({ sessionId, configurationSession, info, client, changeContent, input }: {
  sessionId?: string; configurationSession?: SessionSummary; info?: HarnessInfo; client?: TerretClient;
  changeContent(update: (draft: ComposerDraft) => ComposerDraft): void;
  input: RefObject<HTMLTextAreaElement | null>;
}) {
  const [route, setRoute] = useState<SheetRoute>();
  const caps = info?.capabilities;
  const configuration = caps?.extensions ? configurationSession : undefined;
  const resources = !!configuration && !!caps?.mcpResourceCatalog;
  const { copy, status } = useCopyReply(sessionId);
  const openConfiguration = (section: Section | "settings") => setRoute({ kind: "configuration", section });
  const ask = (initial = "", quote?: string) => setRoute({ kind: "side", initial, quote });
  const close = () => setRoute(undefined);
  function insert(update: (draft: ComposerDraft) => ComposerDraft) {
    changeContent(update);
    close();
    requestAnimationFrame(() => input.current?.focus());
  }
  async function run(action: ConversationAction) {
    switch (action.kind) {
      case "side": ask(action.argument); return;
      case "configuration": openConfiguration(action.section); return;
      case "reuse":
        if (action.argument) throw new Error("Run /" + action.action + " without arguments.");
        if (action.action === "copy") await copy();
        else setRoute({ kind: "reuse", action: action.action });
    }
  }
  const sheets = <>
    {status && <span className="visually-hidden" role="status">{status}</span>}
    {sessionId && route?.kind === "side" && <SideQuestionSheet sessionId={sessionId} initial={route.initial} quote={route.quote} close={close} />}
    {sessionId && route?.kind === "reuse" && <ConversationReuseSheet key={route.action}
      sessionId={sessionId} action={route.action} plainText={caps?.plainTextExport} close={close} />}
    {configuration && client && route?.kind === "configuration" && (route.section === "instructions"
      ? <InstructionSheet client={client} session={configuration} onClose={close} onSettings={() => openConfiguration("settings")} />
      : <NativeSettings harness={configuration.harness} session={configuration} initialSection={route.section} close={close}
        onResource={resources ? (server, name) => insert(d => appendMcpResource(d, server, name)) : undefined}
        onPreset={value => insert(d => editDraftText(d, value))} />)}
  </>;
  const availableReuse = sessionId ? (Object.keys(reuseActions) as ReuseAction[]).filter(name => name !== "recap" || caps?.recap) : [];
  return { ask, run, sheets, availableReuse, resources, openResources: () => openConfiguration("mcp"),
    configurationCommands: configuration ? caps?.presentation?.configurationCommands : undefined };
}
