import { hasRunningTurn, type PendingRequest, type SessionView } from "@terret/protocol";
import { useEffect, useRef, useState } from "react";

type DisplayedRequest = { sessionId?: string; id: string; kind: PendingRequest["kind"]; source?: string };

const requestDescriptions: Record<PendingRequest["kind"], string> = {
  command: "Approval requested to run a command",
  file_change: "Approval requested to change files",
  permissions: "Approval requested for additional access",
  tool: "Approval requested to use a tool",
  plan_approval: "Approval requested to start a plan",
  question: "The agent has a question",
  mcp_elicitation: "An MCP server needs input",
};

/** Announce transitions only after the selected transcript has hydrated. */
export function TranscriptActivity({ view, dismissedSuggestionId, displayedRequest }: {
  view: SessionView; dismissedSuggestionId?: string; displayedRequest?: DisplayedRequest;
}) {
  const running = hasRunningTurn(view);
  const turnId = view.activeTurnId;
  const request = displayedRequest;
  const requestId = request && JSON.stringify([request.sessionId, request.id]);
  const requestNumber = useRef(0);
  const previous = useRef<{ running: boolean; turnId: string | null; requestId?: string; dismissedSuggestionId?: string }>(null);
  const [announcement, setAnnouncement] = useState("");
  useEffect(() => {
    const before = previous.current;
    previous.current = { running, turnId, requestId, dismissedSuggestionId };
    if (request && requestId !== before?.requestId) {
      const count = ++requestNumber.current;
      setAnnouncement(requestDescriptions[request.kind] + (request.source ? " from " + request.source : "") +
        (count > 1 ? ". Request " + count : ""));
    } else if (!before) return;
    else if (dismissedSuggestionId && dismissedSuggestionId !== before.dismissedSuggestionId) {
      setAnnouncement("Team suggestion dismissed");
    } else if (running && (!before.running || (turnId && before.turnId && turnId !== before.turnId))) {
      setAnnouncement("Turn started");
    } else if (before.running && !running) {
      setAnnouncement("Turn finished");
    } else if (!requestId && before.requestId) {
      setAnnouncement("");
    }
  }, [running, turnId, request, requestId, dismissedSuggestionId]);
  return <div className="visually-hidden" aria-live="polite" aria-atomic="true">{announcement}</div>;
}
