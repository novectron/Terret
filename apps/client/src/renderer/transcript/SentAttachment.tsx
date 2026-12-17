import { useAction } from "../ui/use-action.ts";
import { useRequest } from "../state/use-request.ts";
import { attachmentLabel, type InputPart, type ResultOf } from "@terret/protocol";
import { useState } from "react";
import { useConnection } from "../state/connection.ts";
import { Button, Sheet, SheetActions } from "../ui/primitives.tsx";

export function SentAttachment({ part, index, itemId, sessionId }: {
  part: Extract<InputPart, { type: "image" | "document" }>; index: number; itemId: string; sessionId: string;
}) {
  const [open, setOpen] = useState(false);
  const label = attachmentLabel(part);
  return <>
    <button type="button" className="user-chip" onClick={() => setOpen(true)} aria-label={`Preview ${label}`}>{label}</button>
    {open && <AttachmentSheet sessionId={sessionId} itemId={itemId} part={index} label={label} close={() => setOpen(false)} />}
  </>;
}

function AttachmentSheet({ sessionId, itemId, part, label, close }: {
  sessionId: string; itemId: string; part: number; label: string; close(): void;
}) {
  const client = useConnection(s => s.client);
  const [data, setData] = useState<ResultOf<"session.attachment">>();
  const [loadError, setLoadError] = useState("");
  const { pending, error, act } = useAction();
  useRequest([client, sessionId, itemId, part], () => client?.request("session.attachment", { sessionId, itemId, part }), setData, setLoadError);

  function openCopy() {
    if (!data) return;
    return act(async () => {
      if (data.url) await window.terret.openExternal(data.url);
      else if (client) {
        const result = await client.request("session.attachment", { sessionId, itemId, part, open: true });
        if (result.openPath) await window.terret.openAttachment(result.openPath);
      }
    });
  }
  return <Sheet title={label} onClose={close} busy={pending}>
    {!data && !loadError && <p className="sheet-text" role="status">{client ? "Loading attachment…" : "Disconnected from the server."}</p>}
    {data?.image && <img className="sent-attachment-image" src={data.image} alt={label} />}
    {data?.text !== undefined && <pre className="sent-attachment-text selectable" tabIndex={0} aria-label="Attachment text">{data.text}</pre>}
    {data?.truncated && <p className="sheet-text">This preview is truncated.</p>}
    {data?.url && <p className="sheet-text">Open this image in your browser.</p>}
    {data && !data.image && data.text === undefined && !data.url && <p className="sheet-text">Open in your PDF viewer.</p>}
    {(error || loadError) && <p className="sheet-text sheet-error" role="alert">{error || loadError}</p>}
    {data && <SheetActions><Button variant="filled" disabled={pending || (!data.url && !client)} onClick={() => void openCopy()}>{data.url ? "Open link" : "Open attachment"}</Button></SheetActions>}
  </Sheet>;
}
