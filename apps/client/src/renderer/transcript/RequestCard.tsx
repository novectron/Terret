import { PrivatePath } from "../ui/Disclosure.tsx";
import { binding } from "@terret/protocol";
import { HarnessLogo } from "../ui/HarnessLogo.tsx";
import { hasOpenPopup } from "../ui/open-popups.ts";
import { useWindowShortcuts, useShortcutOverrides } from "../state/shortcuts.ts";
import type { PendingRequest, RequestResponse } from "@terret/protocol";
import { useEffect, useId, useRef, useState } from "react";
import { useAction } from "../ui/use-action.ts";
import { Button } from "../ui/primitives.tsx";
import { TranscriptDiff } from "./TranscriptDiff.tsx";
import { Elicitation } from "./Elicitation.tsx";
import { QuestionForm } from "./QuestionForm.tsx";
import { PlanActions, type ActOnPlan } from "./PlanActions.tsx";

/**
 * The oldest pending request, pinned above the composer like an HIG alert.
 * Enter approves and Esc denies, unless the harness asked for no one-key
 * approval (defaultToNo), in which case focus starts on Deny.
 */
export function RequestCard({ request, onRespond, onPlan, onHandoff, queued, suspended = false, source }: {
  request: PendingRequest; onRespond: (r: RequestResponse) => Promise<void>; onPlan?: ActOnPlan;
  onHandoff?: (markdown: string) => Promise<void>; queued: number; suspended?: boolean;
  /** Identify the delegated chat when its parent displays the request. */
  source?: { title: string; harness: string; open(): void };
}) {
  const titleId = useId();
  const { pending, error, act } = useAction();
  const busy = suspended || pending;
  const respond = (response: RequestResponse) => act(() => onRespond(response));
  return (
    <div className="request-card" role="region" aria-labelledby={titleId} aria-describedby={source ? titleId + "-source" : undefined}>
      {source && <div className="request-source"><HarnessLogo harness={source.harness} />
        <span id={titleId + "-source"}>From delegated chat <strong>{source.title}</strong></span>
        <Button variant="plain" onClick={source.open}>Open chat</Button></div>}
      {queued > 0 && <div className="request-queued">+{queued} more waiting</div>}
      {request.kind === "question" ? (
        <QuestionForm titleId={titleId} questions={request.questions} busy={busy} onSubmit={answers => respond({ kind: "answers", answers })}
          onSkip={() => respond({ kind: "decision", decision: "cancel" })} />
      ) : request.kind === "plan_approval" ? (
        onPlan ? <>
          <div className="request-title" id={titleId}>Ready to start on the plan?</div>
          <PlanActions primary markdown={request.plan} onAct={(markdown, action) => act(() => onPlan(markdown, action))} disabled={busy} />
        </> : <PlanApproval titleId={titleId} request={request} busy={busy} onRespond={respond} onHandoff={onHandoff} />
      ) : request.kind === "mcp_elicitation" ? (
        <Elicitation titleId={titleId} request={request} busy={busy} onRespond={respond} />
      ) : (
        <Approval titleId={titleId} request={request} busy={busy} onRespond={respond} />
      )}
      {error && <p className="sheet-error" role="alert">{error}</p>}
    </div>
  );
}

function Approval({ request, busy, onRespond, titleId }: { titleId: string; request: Extract<PendingRequest, { kind: "command" | "file_change" | "permissions" | "tool" }>; busy: boolean; onRespond: (r: RequestResponse) => void }) {
  const overrides = useShortcutOverrides();
  const [feedback, setFeedback] = useState<string | null>(null);
  const { choices } = request;
  const offers = (id: string) => choices.some(choice => choice.id === id);
  const decide = (id: string) => onRespond({ kind: "approval_choice", id });
  const escape = offers("deny") ? "deny" : offers("cancel") ? "cancel" : null;
  const denyRef = useRef<HTMLButtonElement>(null);
  useWindowShortcuts(busy || feedback !== null ? {} : {
    allow: !request.defaultToNo && offers("allow") && (() => decide("allow")),
    deny: escape ? () => decide(escape) : null,
    remember: !request.defaultToNo && offers("allow_session") && (() => decide("allow_session")),
  }, true);
  useEffect(() => {
    if (request.defaultToNo && !hasOpenPopup()) denyRef.current?.focus();
  }, [request.id, request.defaultToNo]);

  const title =
    request.kind === "command" ? "Run this command?" : request.kind === "file_change" ? "Make these changes?" : request.kind === "permissions" ? "Grant additional access?" : `Use ${request.title}?`;
  return (
    <>
      <div className="request-head">
        <div className="request-title" id={titleId}>{title}</div>
      </div>
      {request.reason && <p className="request-reason selectable">{request.reason}</p>}
      {request.kind === "command" && <pre className="request-command selectable">{request.command}</pre>}
      {request.kind === "file_change" && request.changes.map((c, i) => <TranscriptDiff key={i} change={c} proposed />)}
      {request.kind === "file_change" && request.grantRoot && <div className="request-reason selectable">Approving allows writes for this session under <PrivatePath path={request.grantRoot} /></div>}
      {request.kind === "permissions" && <pre className="request-command selectable">{JSON.stringify(request.permissions, null, 2)}</pre>}
      {request.kind === "tool" && request.input != null && <pre className="request-command selectable">{JSON.stringify(request.input, null, 2)}</pre>}
      {feedback !== null ? <form onSubmit={e => {
        e.preventDefault();
        if (feedback.trim() && !busy) onRespond({ kind: "decision", decision: "deny", message: feedback.trim() });
      }}>
        <label>Feedback for the agent
          <input className="request-input" autoFocus required disabled={busy} value={feedback} onChange={e => setFeedback(e.target.value)} />
        </label>
        <div className="request-actions">
          <Button type="button" disabled={busy} onClick={() => setFeedback(null)}>Back</Button>
          <Button type="submit" variant="filled" disabled={busy || !feedback.trim()}>Deny with feedback</Button>
        </div>
      </form> : <>
        {request.rememberedRule && <div className="request-reason approval-rule selectable"><div className="card-title">Rules to remember</div>{request.rememberedRule}</div>}
        {!choices.length && <p className="request-reason">No supported decisions were offered for this request.</p>}
        <div className="request-actions approval-actions">
          {choices.map(({ id, label }) => (
            <Button key={id} ref={id === escape ? denyRef : undefined} variant={id === "allow" ? "filled" : "gray"} disabled={busy} onClick={() => decide(id)}>
              {label}
              {id === escape && <kbd>{binding("deny", overrides)}</kbd>}
              {id === "allow" && !request.defaultToNo && <kbd>{binding("allow", overrides)}</kbd>}
              {id === "allow_session" && !request.defaultToNo && <kbd>{binding("remember", overrides)}</kbd>}
            </Button>
          ))}
          {request.denialFeedback && offers("deny") && <Button variant="plain" disabled={busy} onClick={() => setFeedback("")}>Deny with feedback…</Button>}
        </div>
      </>}
    </>
  );
}

function PlanApproval({ request, busy, onRespond, onHandoff, titleId }: {
  titleId: string;
  request: Extract<PendingRequest, { kind: "plan_approval" }>; busy: boolean; onRespond: (r: RequestResponse) => void;
  onHandoff?: (markdown: string) => Promise<void>;
}) {
  const overrides = useShortcutOverrides();
  const [feedback, setFeedback] = useState("");
  const proceed = () => onRespond({ kind: "decision", decision: "allow" });
  const keepPlanning = () => onRespond({ kind: "decision", decision: "deny", ...(feedback.trim() ? { message: feedback.trim() } : {}) });
  useWindowShortcuts({ allow: !busy && !feedback.trim() && proceed }, true);
  return (
    <>
      <div className="request-head">
        <div className="request-title" id={titleId}>Ready to start on the plan?</div>
      </div>
      <p className="request-reason">The plan is shown above. Proceed to let the agent make changes, or keep planning with feedback.</p>
      <label className="question">Feedback for another round of planning (optional)
        <input className="request-input" disabled={busy} value={feedback} onChange={e => setFeedback(e.target.value)} />
      </label>
      <PlanActions markdown={request.plan} onHandoff={onHandoff} disabled={busy}>
        <Button variant="plain" disabled={busy} onClick={keepPlanning}>
          Keep planning
        </Button>
        <Button variant="filled" disabled={busy || !!feedback.trim()} onClick={proceed}>
          Proceed <kbd>{binding("allow", overrides)}</kbd>
        </Button>
      </PlanActions>
    </>
  );
}
