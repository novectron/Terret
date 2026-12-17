import { useAction } from "../ui/use-action.ts";
import { useRequest } from "../state/use-request.ts";
import type { ResultOf } from "@terret/protocol";
import { useRef, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { Button, FormRow, SegmentedControl, Sheet, SheetActions } from "../ui/primitives.tsx";

export const reuseActions = { copy: "Copy last reply", export: "Export conversation…", recap: "Recap" } as const;
export type ReuseAction = keyof typeof reuseActions;

export function useCopyReply(sessionId?: string) {
  const client = useConnection(s => s.client);
  const [status, setStatus] = useState<{ sessionId: string; message: string }>();
  return {
    status: status?.sessionId === sessionId ? status?.message : undefined,
    copy: async () => {
      if (!sessionId || !client) return;
      setStatus(undefined);
      const reply = await client.request("session.copyReply", { sessionId });
      if (reply === null) throw new Error("There is no reply to copy yet.");
      await navigator.clipboard.writeText(reply);
      setStatus({ sessionId, message: "Last reply copied" });
    },
  };
}

export function useConversationReuse(sessionId?: string) {
  const { copy, status } = useCopyReply(sessionId);
  const [action, setAction] = useState<{ sessionId: string; kind: Exclude<ReuseAction, "copy"> }>();
  return {
    action: action?.sessionId === sessionId ? action?.kind : undefined,
    status,
    close: () => setAction(undefined),
    run: async (kind: ReuseAction) => {
      if (kind === "copy") await copy();
      else if (sessionId) setAction({ sessionId, kind });
    },
  };
}

export function ConversationReuseSheet({ sessionId, action, plainText, close }: {
  sessionId: string; action: Exclude<ReuseAction, "copy">; plainText?: boolean; close(): void;
}) {
  const client = useConnection(s => s.client);
  const [selected, setSelected] = useState(plainText ? "text" : "markdown");
  const { pending: busy, error, setError, act: perform } = useAction();
  const [notice, setNotice] = useState("");
  const [recap, setRecap] = useState<ResultOf<"session.recap">>();
  const recapRequest = useRef<Promise<ResultOf<"session.recap">> | undefined>(undefined);
  useRequest([action, client, sessionId], () => client && action === "recap" ? recapRequest.current ??= client.request("session.recap", { sessionId }) : undefined,
    setRecap, setError);
  async function deliver(save: boolean) {
    if (!client) return;
    await perform(async () => {
      setNotice("");
      const result = await client.request("session.export", { sessionId, markdown: selected !== "text" });
      const format = selected === "html" ? "html" : result.format;
      const content = format === "html" ? (await import("./conversation-html.tsx")).conversationHtml(result.content) : result.content;
      if (save) {
        if (await window.terret.saveConversation(content, format)) close();
      } else {
        await navigator.clipboard.writeText(content);
        setNotice("Conversation copied");
      }
    });
  }
  return <Sheet title={action === "recap" ? "Recap" : "Export conversation"} onClose={close}>
    {action === "recap" ? <>
      {!recap && !error && <p role="status" className="sheet-text">Generating recap…</p>}
      {recap && <div className="sheet-text selectable" role="status"><p>{recap.summary}</p>{recap.next && <p>{recap.next}</p>}</div>}
    </> : <>
      <div className="form-group">
        <FormRow label="Format" stacked>
          <SegmentedControl label="Format" value={selected} onChange={value => { setSelected(value); setNotice(""); }} options={[
            ...(plainText ? [{ value: "text", label: "Plain text", disabled: busy }] : []),
            { value: "markdown", label: "Markdown", disabled: busy }, { value: "html", label: "HTML", disabled: busy },
          ]} />
        </FormRow>
      </div>
      <SheetActions>
        <Button disabled={!client || busy} onClick={() => void deliver(false)}>{selected === "html" ? "Copy HTML" : "Copy to clipboard"}</Button>
        <Button variant="filled" disabled={!client || busy} onClick={() => void deliver(true)}>Save file…</Button>
      </SheetActions>
      {notice && <p role="status" className="sheet-text">{notice}</p>}
    </>}
    {error && <p role="alert" className="sheet-text sheet-error">{error}</p>}
  </Sheet>;
}
