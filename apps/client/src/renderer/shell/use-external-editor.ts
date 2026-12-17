import { errorText } from "../../shared/error-text.ts";
import { useEffect } from "react";
import type { TerretClient } from "@terret/client-sdk";
import type { EditorEdit } from "@terret/protocol";
import { create } from "zustand";
import { useConnection } from "../state/connection.ts";
import { draftStore, setDrafts } from "../state/composer-drafts.ts";
import { flushDrafts } from "../state/draft-sync.ts";
import { emptyDraft, importEditorText } from "./composer-input.ts";

type Edit = { status: "editing" } | { status: "conflict"; receipt: EditorEdit; message?: string } | { status: "error"; message: string };
// The operation belongs to the draft even if the conversation leaves the screen.
const useEdits = create<Record<string, Edit | undefined>>(() => ({}));
const setEdit = (id: string, edit?: Edit) => useEdits.setState({ [id]: edit });
const currentDraft = (id: string) => draftStore.getState().drafts[id] ?? emptyDraft;
const connected = () => {
  const { client, state } = useConnection.getState();
  return state === "open" ? client : undefined;
};

async function resolveEdit(client: TerretClient, id: string, receipt: EditorEdit, accept: boolean) {
  setEdit(id, { status: "editing" });
  try {
    if (accept) {
      const current = currentDraft(id);
      if (current.text !== receipt.text) setDrafts({ [id]: importEditorText(current, receipt.text) });
      await flushDrafts();
    }
    if (connected() !== client) return;
    await client.request("editors.composeResolve", { id, token: receipt.token });
    setEdit(id);
  } catch (err) {
    if (connected() === client) setEdit(id, { status: "conflict", receipt, message: errorText(err) });
  }
}

function receive(client: TerretClient, id: string, receipt: EditorEdit) {
  const current = currentDraft(id);
  if (current.text !== receipt.text && (current.text !== receipt.original ||
      current.commandIntent?.source !== receipt.intent?.source || current.commandIntent?.prefix !== receipt.intent?.prefix)) {
    setEdit(id, { status: "conflict", receipt });
    return;
  }
  return resolveEdit(client, id, receipt, true);
}

export async function openExternalEditor(id: string) {
  const client = connected(), pending = useEdits.getState()[id];
  if (!client || pending?.status === "editing" || pending?.status === "conflict") return;
  setEdit(id, { status: "editing" });
  try {
    await flushDrafts();
    const original = currentDraft(id);
    const edit = await client.request("editors.compose", { id, text: original.text, intent: original.commandIntent });
    if (connected() !== client) return;
    if (edit) await receive(client, id, edit);
    else setEdit(id);
  } catch (err) {
    if (connected() === client) setEdit(id, { status: "error", message: errorText(err) });
  }
}

export function useExternalEditor(id: string, enabled: boolean) {
  const client = useConnection(s => s.state === "open" ? s.client : undefined);
  const edit = useEdits(s => s[id]);
  useEffect(() => {
    if (!client || !enabled) return;
    let revision = 0;
    const load = () => {
      const current = ++revision, before = useEdits.getState()[id];
      void client.request("editors.composeStatus", { id }).then(receipt => {
        if (current !== revision || connected() !== client || useEdits.getState()[id] !== before) return;
        if (receipt) void receive(client, id, receipt);
        else if (before?.status === "editing" || before?.status === "conflict") setEdit(id);
      }).catch(() => { /* A pending editor receipt can be read after reconnect. */ });
    };
    const off = client.on("editors.composeReady", event => { if (event.id === id) load(); });
    load();
    return () => { revision++; off(); };
  }, [client, id, enabled]);
  const resolve = (accept: boolean) => {
    if (client && edit?.status === "conflict") void resolveEdit(client, id, edit.receipt, accept);
  };
  return { edit, dismiss: () => resolve(false), open: () => openExternalEditor(id), accept: () => resolve(true) };
}
