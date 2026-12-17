import { useAction } from "../ui/use-action.ts";
import { useState, type ReactNode } from "react";
import { Button } from "../ui/primitives.tsx";

export type ActOnPlan = (markdown: string, action: "implement" | "revise" | "new-chat") => Promise<void>;

export function PlanActions({ markdown, onAct, onHandoff, disabled, primary, children }: {
  markdown: string; onAct?: ActOnPlan; onHandoff?: (markdown: string) => Promise<void>; disabled?: boolean; primary?: boolean; children?: ReactNode;
}) {
  const { pending: busy, error, act: perform } = useAction();
  const [result, setResult] = useState("");
  async function run(action: () => Promise<unknown>, label = "") {
    await perform(async () => {
      setResult("");
      if (await action() !== false) setResult(label);
    });
  }
  return <>
    <div className="request-actions">
      {markdown && <>
        <Button disabled={busy} onClick={() => void run(() => navigator.clipboard.writeText(markdown), "Copied")}>Copy</Button>
        <Button disabled={busy} onClick={() => void run(() => window.terret.savePlan(markdown), "Saved")}>Save</Button>
      </>}
      {onAct && <>
        <Button disabled={busy || disabled} onClick={() => void run(() => onAct(markdown, "revise"))}>Revise</Button>
        <Button disabled={busy || disabled} onClick={() => void run(() => onAct(markdown, "new-chat"))}>Implement in a new chat</Button>
        <Button variant={primary ? "filled" : "plain"} disabled={busy || disabled} onClick={() => void run(() => onAct(markdown, "implement"))}>Implement</Button>
      </>}
      {!onAct && onHandoff && !!markdown.trim() &&
        <Button disabled={busy || disabled} onClick={() => void run(() => onHandoff(markdown))}>Implement in a new chat</Button>}
      {children}
    </div>
    {error && <div className="sheet-error" role="alert">{error}</div>}
    {result && <div className="request-reason" role="status">{result}</div>}
  </>;
}
