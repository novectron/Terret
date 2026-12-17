import { Reveal } from "../ui/Reveal.tsx";
import { deliveryRows, type ParsedBlock } from "@terret/acf-agent";
import type { Item } from "@terret/protocol";
import { ChevronRight, Info, MessageSquare } from "lucide-react";
import { useOpen as useDisclosure } from "../state/transcript-state.ts";

type Message = Extract<ParsedBlock, { kind: "message" }>;

/** Imported notes must account for the entire item, including any attachments. */
export function renderDelivery(item: Extract<Item, { kind: "user_message" }>) {
  const rows = deliveryRows(item);
  if (!rows) return null;
  return <div className="fabric-delivery">{rows.map(row => row.kind === "notice"
    ? <NoticeRow key={row.key} text={row.text} />
    : <MessageCard key={row.key} blockKey={row.key} sender={row.sender} body={row.body} note={row} unverified={row.unverified} />)}</div>;
}

function MessageCard({ blockKey, sender, body, note, unverified }: { blockKey: string; sender: string; body: string; note: Message; unverified?: boolean }) {
  const [open, setOpen] = useDisclosure("delivery:" + blockKey);
  return (
    <div className="fabric-card">
      <button type="button" className="row-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <MessageSquare size={14} strokeWidth={1.75} />
        <span className="fabric-label">
          <strong>{sender}</strong>{` in #${note.thread}`}{note.needsReply && " · needs reply"}
        </span>
        {unverified && <span className="fabric-meta">unverified</span>}
        <span className="fabric-number">#{note.number}</span>
        <ChevronRight size={12} className={`chevron ${open ? "is-open" : ""}`} />
      </button>
      <Reveal open={open}><div className="fabric-body selectable">{body}</div></Reveal>
    </div>
  );
}

function NoticeRow({ text }: { text: string }) {
  return (
    <div className="fabric-notice">
      <Info size={14} strokeWidth={1.75} />
      <span className="fabric-label selectable" title={text}>{text}</span>
    </div>
  );
}
