import type { BrowserPrompt } from "@terret/protocol";
import { ShieldQuestion } from "lucide-react";
import { useBrowserActivity } from "../state/browser.ts";
import { useUi } from "../state/ui.ts";
import { useWorkspace } from "../state/workspace.ts";
import { Button } from "../ui/primitives.tsx";
import { useAction } from "../ui/use-action.ts";
import { harnessName } from "../shell/SessionBits.tsx";
import "./browser.css";

export function ChatBrowserApproval({ sessionId, harness }: { sessionId: string; harness: string }) {
  const prompt = useBrowserActivity(s => s[sessionId]);
  const inPanel = useUi(s => s.panelOpen && s.panelTab === "browser");
  if (!prompt || prompt === "allowed" || inPanel) return null;
  return <BrowserApproval key={prompt.requestId} surface="chat" sessionId={sessionId} name={harnessName(harness)} prompt={prompt} />;
}

export function BrowserApproval({ sessionId, name, prompt, surface }: {
  sessionId: string; name: string; prompt: BrowserPrompt; surface: "chat" | "panel" | "team";
}) {
  const { act, pending, error } = useAction();
  const answer = (allow: boolean) => void act(async () => {
    await window.terret.answerBrowser(sessionId, { type: "answer", requestId: prompt.requestId, allow });
    if (allow && prompt.site && useWorkspace.getState().selectedSessionId === sessionId && !useUi.getState().panelOpen)
      useUi.getState().openPanel("browser");
  });
  const team = surface === "team";
  const panel = surface === "panel";
  return <article className={team ? "work-card" : panel ? "browser-prompt" : "request-card"} aria-label="Browser permission">
    {team && <span className="need-kind"><ShieldQuestion size={13} />{name} asks permission</span>}
    <div className="request-title" role="status">{team ? prompt.label : prompt.site ? name + " wants to access this site" : name + " · " + prompt.label}</div>
    <bdi dir="ltr" className="browser-origin selectable">{prompt.origin}</bdi>
    {prompt.site && <p className="request-reason">The agent can read and use signed-in pages on this site. Page content may be sent to its provider.</p>}
    <div className={team ? "work-actions" : panel ? "browser-actions" : "request-actions approval-actions"}>
      <Button variant="gray" disabled={pending} onClick={() => answer(false)}>Deny</Button>
      <Button variant={team ? "gray" : "filled"} disabled={pending} onClick={() => answer(true)}>{prompt.site ? "Allow for this chat" : "Allow once"}</Button>
    </div>
    {error && <span role="alert" className="sheet-error">{error}</span>}
  </article>;
}
