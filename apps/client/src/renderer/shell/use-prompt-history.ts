import { errorText } from "../../shared/error-text.ts";
import type { TerretClient } from "@terret/client-sdk";
import type { RecalledPrompt } from "@terret/protocol";
import { historyCache } from "../state/history-cache.ts";
import { useKeyedState } from "./use-keyed-state.ts";
import { recallPrompt, type ComposerDraft } from "./composer-input.ts";

function promptFields({ text, mentions, picked, commandIntent }: ComposerDraft): RecalledPrompt {
  return { text, mentions, picked, commandIntent };
}

const noPrompts: RecalledPrompt[] = [];
const localHistory = new Map<string, RecalledPrompt>();
const cleared = new Map<string, RecalledPrompt>();
const useHistory = historyCache<RecalledPrompt>((client, harness) => client.request("promptHistory.list", { harness }),
  (client, harness, refresh) => [
    client.on("promptHistory.changed", entry => { if (entry.harness === harness) refresh(); }),
    client.on("session.deleted", refresh),
  ]);

/** Cleared text belongs to its draft. Accepted prompts belong to the CLI's shared history. */
export function usePromptHistory(client: TerretClient | undefined, harness: string, draftId: string, content: ComposerDraft,
  change: (update: (draft: ComposerDraft) => ComposerDraft) => void, report: (message: string) => void, local = false) {
  const scope = JSON.stringify([draftId, harness]);
  const [open, setOpen] = useKeyedState(scope, false);
  const [position, setPosition] = useKeyedState<{ text: string; original: RecalledPrompt } | undefined>(scope, undefined);
  const { rows, error, refresh } = useHistory(local ? undefined : client, harness);
  const earlier = rows ?? noPrompts;
  const scratch = cleared.get(scope);
  const entries = scratch ? [scratch, ...earlier.filter(p => p.text !== scratch.text)] : earlier;
  const browsing = position?.text === content.text ? position : undefined;
  const index = browsing ? entries.findIndex(p => p.text === browsing.text) : -1;
  function pick(prompt: RecalledPrompt) {
    setPosition({ text: prompt.text, original: browsing?.original ?? promptFields(content) });
    change(d => prompt === scratch ? { ...d, ...prompt } : recallPrompt(d, prompt));
  }
  function next() {
    if (index > 0) pick(entries[index - 1]!);
    else if (browsing) {
      change(d => ({ ...d, ...browsing.original }));
      setPosition(undefined);
    }
  }
  function edited(text: string) {
    if (content.text && !text) cleared.set(scope, promptFields(content));
    setPosition(undefined);
  }
  function record(sessionId: string | undefined, sent: ComposerDraft) {
    if (!sent.text.trim()) return;
    const prompt = promptFields(sent);
    if (local) { localHistory.set(scope, { ...prompt, mentions: {} }); return; }
    if (!client || !sessionId) return;
    void client.request("promptHistory.record", { sessionId, prompt }).catch(err => report("Message sent. Could not save prompt history: " + errorText(err)));
    cleared.delete(scope);
    setPosition(undefined);
  }
  return { entries, error, refresh, pick, edited, record, next: browsing && next,
    previous: local ? (!content.text && localHistory.has(scope) ? () => change(d => recallPrompt(d, localHistory.get(scope)!)) : undefined)
      : (!content.text || browsing) && entries[index + 1] ? () => pick(entries[index + 1]!) : undefined,
    open, show: () => setOpen(true), close: () => setOpen(false) };
}
