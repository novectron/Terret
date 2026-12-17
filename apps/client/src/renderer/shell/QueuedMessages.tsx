import { errorText } from "../../shared/error-text.ts";
import type { TerretClient } from "@terret/client-sdk";
import type { QueuedMessage, UserInput } from "@terret/protocol";
import { Paperclip } from "lucide-react";
import { useEffect, useState } from "react";
import { queuedRefresh } from "../state/queued-refresh.ts";
import { Button } from "../ui/primitives.tsx";
import { ChatError } from "../ui/ChatError.tsx";
import { attachmentName, queuedPreview } from "./composer-input.ts";

import { compactCommand } from "./composer-commands.ts";

type QueueAction = "edit" | "cancel" | "sendNow";

export function QueuedMessages({ client, sessionId, team, limitHint, sending, onEdit }: {
  client: TerretClient; sessionId: string; team: boolean; limitHint?: string; sending: boolean; onEdit(input: UserInput, compact: boolean): void;
}) {
  const [result, setResult] = useState<{ client: TerretClient; sessionId: string; rows: QueuedMessage[]; error?: string }>();
  const reading = result?.client === client && result.sessionId === sessionId ? result : undefined;
  const rows = reading?.rows ?? [];
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    const read = queuedRefresh(async () => {
      const messages = await client.request("session.queue.list", { sessionId });
      if (read.active) setResult({ client, sessionId, rows: messages });
    }, error => setResult(previous => ({ client, sessionId, error,
      rows: previous?.client === client && previous.sessionId === sessionId ? previous.rows : [],
    })));
    const off = client.on("session.queue.changed", p => {
      if (p.sessionId === sessionId) {
        setNotice("");
        void read.refresh();
      }
    });
    if (client.state === "open") void read.refresh();
    return () => { read.dispose(); off(); };
  }, [client, sessionId]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 4000);
    return () => clearTimeout(timer);
  }, [notice]);

  async function act(id: string, action: QueueAction) {
    setPending(true);
    setNotice("");
    setError("");
    try {
      const result = await client.request(`session.queue.${action}`, { sessionId, id });
      if ("input" in result) onEdit(queueInput(result), !!result.compact);
      if (result.status === "alreadySent") setNotice("That message has already been sent.");
      if (result.status === "notQueued") setNotice("That message is no longer queued.");
    } catch (err) {
      setError(errorText(err));
    } finally { setPending(false); }
  }

  return <>
    {rows.length > 0 && <section className="composer-queue" aria-label="Queued messages">
      <div className="composer-queue-label">Queued messages</div>
      <ol>{rows.map(row => <QueuedMessageRow key={row.id} row={row} team={team} pending={pending} sending={sending}
        limitHint={limitHint} onAction={action => void act(row.id, action)} />)}</ol>
    </section>}
    {notice && <div className="composer-queue-hint" role="status">{notice}</div>}
    {(error || reading?.error) && <ChatError>{error || reading?.error}</ChatError>}
  </>;
}

function queueInput({ input, compact }: Pick<QueuedMessage, "input" | "compact">): UserInput {
  return compact ? [{ type: "text", text: [compactCommand, compact.instructions].filter(Boolean).join(" ") }] : input;
}

export function QueuedMessageRow({ row, team, pending, sending, limitHint, onAction }: {
  row: QueuedMessage; team: boolean; pending: boolean; sending: boolean; limitHint?: string; onAction(action: QueueAction): void;
}) {
  const text = queuedPreview(queueInput(row));
  const files = row.input.filter(p => p.type === "image" || p.type === "file" || p.type === "document").map(attachmentName);
  return <li>
    <div className="composer-queue-row">
      <span className="composer-queue-text" title={text}>{text}</span>
      {files.length > 0 && <span className="composer-queue-files" title={files.join(", ")} aria-label={files.join(", ")}>
        <Paperclip size={12} aria-hidden />{files.length}
      </span>}
      <Button disabled={pending || sending} onClick={() => onAction("edit")}>Edit</Button>
      <Button disabled={pending} onClick={() => onAction("cancel")}>Remove</Button>
      {!team && <Button disabled={pending || !!limitHint} title={limitHint} onClick={() => onAction("sendNow")}>Send now</Button>}
    </div>
    {row.held && !team && <p className="composer-queue-held">Held after a restart. Sends before your next message unless you remove it.</p>}
  </li>;
}
