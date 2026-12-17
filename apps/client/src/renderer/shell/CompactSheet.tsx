import { useAction } from "../ui/use-action.ts";
import { useState } from "react";
import { Button, FormRow, Sheet } from "../ui/primitives.tsx";

export function CompactSheet({ label, close, compact }: { label: string; close(): void; compact(instructions?: string): Promise<void> }) {
  const [instructions, setInstructions] = useState("");
  const { pending: busy, error, act: perform } = useAction();
  return <Sheet title="Compact conversation" busy={busy} onClose={close}>
    <form onSubmit={e => {
      e.preventDefault();
      void perform(() => compact(instructions.trim() || undefined).then(close));
    }}>
      <FormRow label={label} help="Optional instructions for the summary" stacked>
        <textarea className="shell-field request-input" autoFocus aria-label="Compaction instructions" maxLength={10000} rows={4}
          disabled={busy} value={instructions} onChange={e => setInstructions(e.target.value)} />
      </FormRow>
      {error && <p className="sheet-error" role="alert">{error}</p>}
      <div className="sheet-actions"><Button disabled={busy} onClick={close}>Cancel</Button>
        <Button variant="filled" type="submit" disabled={busy}>Compact</Button></div>
    </form>
  </Sheet>;
}
