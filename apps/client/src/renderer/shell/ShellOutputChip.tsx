import type { ResultOf } from "@terret/protocol";
import { X } from "lucide-react";
import { useState } from "react";
import { Sheet } from "../ui/primitives.tsx";

type Output = ResultOf<"terminal.command.state">["pending"][number];

export function ShellOutputChip({ output, sending, onRemove }: { output: Output; sending: boolean; onRemove(): void }) {
  const [preview, setPreview] = useState(false);
  return (
    <span className="chip chip-removable">
      <button type="button" className="command-output-name" title={output.text} aria-label={`View output from !${output.command}`}
        onClick={() => setPreview(true)}>Output of !{output.command}</button>
      <button type="button" aria-label={`Remove output from !${output.command}`} disabled={sending} onClick={onRemove}><X size={12} /></button>
      {preview && <Sheet title="Shell output" onClose={() => setPreview(false)}><pre className="tool-output selectable">{output.text}</pre></Sheet>}
    </span>
  );
}
