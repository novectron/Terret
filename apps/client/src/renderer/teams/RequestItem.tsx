import { useAction } from "../ui/use-action.ts";
import type { TeamRequest } from "@terret/protocol";
import { ShieldQuestion } from "lucide-react";
import { useRef, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { useWorkspace } from "../state/workspace.ts";
import { Button } from "../ui/primitives.tsx";
import { answerRequest, canAnswerInline, chatReason, fitsInlineCommand, inlineFileLimit } from "./request.ts";
import type { Member } from "./review.ts";

export function RequestItem({ member, request, announce }: { member: Member; request: TeamRequest; announce(message: string): void }) {
  const card = useRef<HTMLElement>(null);
  const client = useConnection(s => s.client)!;
  const select = useWorkspace(s => s.select);
  const act = useAction();
  const [status, setStatus] = useState("");
  const [details, setDetails] = useState<"hidden" | "confirming" | "shown">("hidden");
  const inline = canAnswerInline(request);
  const hasPreview = request.kind !== "summary" && (!!request.reason || inline ||
    request.kind === "file_change" && request.changes.length > 0 || request.kind === "tool");
  const answer = (decision: "allow" | "deny") => void act.act(async () => {
    // The item usually disappears before the answer returns, so decide now where focus goes next: the next
    // item itself, or the heading, never a button that would answer something not yet read.
    const el = card.current;
    const next = (el?.nextElementSibling as HTMLElement | null) ?? el?.closest(".action-needs")?.querySelector<HTMLElement>("h3") ?? null;
    const result = await answerRequest(client, member.sessionId, request.id, decision);
    setStatus(result);
    announce(result === "Already answered" ? member.displayName + "'s request was already answered." : result + ": " + member.displayName + "'s request.");
    const active = document.activeElement;
    if (next?.isConnected && (active === document.body || !active || el?.contains(active))) {
      if (!next.hasAttribute("tabindex")) next.tabIndex = -1;
      next.focus();
    }
  });
  return <article className="work-card" ref={card}>
    <span className="need-kind"><ShieldQuestion size={13} />{member.displayName} asks permission</span>
    <p>{request.title}</p>
    {details === "shown" && request.kind !== "summary" && <>
      {request.reason && <p className="request-reason selectable">{request.reason}</p>}
      <RequestDetail request={request} />
    </>}
    {!status && hasPreview && (details === "confirming" ? <div className="request-actions">
      <span>These details may contain private data. Show them on screen?</span>
      <Button onClick={() => setDetails("hidden")}>Cancel</Button>
      <Button onClick={() => setDetails("shown")}>Show</Button>
    </div> : <Button variant="plain" onClick={() => setDetails(details === "shown" ? "hidden" : "confirming")}>
      {details === "shown" ? "Hide details" : "Show details"}</Button>)}
    {!status && chatReason(request) && <p className="team-meta">{chatReason(request)}</p>}
    <div className="work-actions">
      {status ? <span className="team-meta">{status}</span> : inline ? <>
        <Button variant="gray" disabled={act.pending} onClick={() => answer("deny")}>Deny</Button>
        {details === "shown" && <Button variant="gray" disabled={act.pending} onClick={() => answer("allow")}>Allow once</Button>}
      </> : <Button variant="gray" onClick={() => select(member.sessionId, request.id)}>Review in chat</Button>}
    </div>
    {act.error && <p className="sheet-error" role="alert">{act.error}</p>}
  </article>;
}

function RequestDetail({ request }: { request: Exclude<TeamRequest, { kind: "summary" }> }) {
  if (request.kind === "command") return fitsInlineCommand(request.command)
    ? <pre className="approval-command selectable">{request.command}</pre> : null;
  if (request.kind === "file_change" && request.changes.length) return <ul className="flag-files approval-files selectable">
    {request.changes.slice(0, inlineFileLimit).map((change, i) => <li key={i}><span>{change.kind}</span>
      <code>{change.path}{change.kind === "move" && " → " + change.movePath}</code></li>)}
    {request.changes.length > inlineFileLimit && <li>+{request.changes.length - inlineFileLimit} more</li>}
  </ul>;
  if (request.kind === "tool") return <p className="selectable"><strong>{request.name}</strong></p>;
  return null;
}
