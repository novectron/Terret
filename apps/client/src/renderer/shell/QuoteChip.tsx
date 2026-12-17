import { Reply, X } from "lucide-react";

/** A quoted reply excerpt, fixed in place above an input: it can be removed, not edited. */
export function QuoteChip({ text, reply, arrow, onRemove }: { text: string; reply?: string; arrow?: boolean; onRemove(): void }) {
  return <span className="chip chip-removable chip-quote" title={[text, reply].filter(Boolean).join("\n\n")}>
    {arrow && <Reply size={13} aria-hidden="true" className="chip-quote-arrow" />}
    <span>“{text.replace(/\s+/g, " ").trim()}”</span>
    {reply && <span className="chip-badge">With reply</span>}
    <button type="button" aria-label="Remove quote" onClick={onRemove}><X size={12} /></button>
  </span>;
}
