import { useAction } from "../ui/use-action.ts";
import type { ChildTranscript, SessionSummary } from "@terret/protocol";
import { useEffect, useId, useRef, useState } from "react";
import { useConnection } from "../state/connection.ts";
import { useUi } from "../state/ui.ts";
import { ChildHistory, childStatusLabel } from "../transcript/ChildHistory.tsx";
import { CornerUpLeft } from "lucide-react";
import { Elapsed } from "../ui/Elapsed.tsx";
import { Button } from "../ui/primitives.tsx";
import { HarnessLogo } from "../ui/HarnessLogo.tsx";
import { WorkingIndicator } from "../ui/WorkingIndicator.tsx";
import { harnessName } from "../shell/SessionBits.tsx";
import { useWorkspace } from "../state/workspace.ts";
import { delegatedChats } from "../state/delegated-chats.ts";

export function Subagents({ session, childrenWork }: { session: SessionSummary; childrenWork: ChildTranscript[] }) {
  const rowMeta = useId();
  const agents = childrenWork.filter(c => c.subagent);
  const sessions = useWorkspace(s => s.sessions);
  const delegates = Object.values(sessions).filter(child => child.delegatedBy === session.id && !child.archived);
  const parent = session.delegatedBy ? sessions[session.delegatedBy] : undefined;
  const activeDelegates = delegates.length > 0 && delegatedChats(sessions, session.id).some(child => child.busy || child.delegationPending);
  const client = useConnection(s => s.state === "open" ? s.client : undefined);
  const requested = useUi(s => s.activeChild?.sessionId === session.id ? s.activeChild.childId : undefined);
  const [open, setOpen] = useState(requested);
  const returnTo = useRef<string | undefined>(undefined);
  const back = useRef<HTMLButtonElement>(null);
  const selected = agents.find(child => child.id === open);
  useEffect(() => {
    if (!requested) return;
    setOpen(requested);
    useUi.setState({ activeChild: null });
  }, [requested]);
  useEffect(() => { if (open) back.current?.focus(); }, [open]);
  if (!agents.length && !delegates.length && !parent) return <p className="details-note">No subagents in this chat.</p>;
  if (selected) return <section aria-label={selected.title}>
    <Button variant="gray" ref={back} onClick={() => { returnTo.current = selected.id; setOpen(undefined); }}>Back to subagents</Button>
    <h4>{selected.title}</h4>
    <ChildHistory child={selected} all={childrenWork} harness={selected.subagent!.harness} transcriptOnly
      actions={{ historySessionId: session.id, openFile: (path, line, childId) => useUi.getState().showFile(session.id, path, line, childId) }} />
  </section>;
  // Each row shows the title above a secondary line with the status and model.
  return <section aria-label="Subagents" className="subagents">
    <div className="subagents-head"><h4>Subagents</h4>
      {client && activeDelegates && !session.archived && <Stop name="all delegated work" label="Stop all"
        stop={() => client.request("session.stopDelegatedChildren", { sessionId: session.id })} />}</div>
    {parent && <button type="button" className="list-row subagent-parent" onClick={() => useWorkspace.getState().select(parent.id)}>
      <CornerUpLeft size={14} aria-hidden="true" /><span className="label">Open parent chat</span></button>}
    <ul>
      {delegates.map(child => {
        const working = !!(child.busy || child.delegationPending);
        const reset = child.rateLimitResetAt;
        const status = child.pendingRequests ? "Needs your input" : reset !== 0 ? reset ? `Rate limited until ${new Date(reset).toLocaleString()}` : "Rate limited"
          : child.limitResumeAt !== null ? "Waiting to resume" : working ? "Working" : child.status === "error" ? "Failed" : "Idle";
        return <li className="subagent-row" key={child.id}>
          <button type="button" className="list-row" aria-label={"Open chat " + child.title} aria-describedby={rowMeta + "-chat-" + encodeURIComponent(child.id)} onClick={() => useWorkspace.getState().select(child.id)}>
            <span className="subagent-mark">{working && reset === 0 ? <WorkingIndicator harness={child.harness} /> : <HarnessLogo harness={child.harness} />}</span>
            <span className="subagent-text"><span className="subagent-title">{child.title}</span>
              <span className="subagent-meta" id={rowMeta + "-chat-" + encodeURIComponent(child.id)}>{[status, harnessName(child.harness), child.settings.appliedModel ?? child.settings.model].filter(Boolean).join(" · ")}</span></span>
          </button>
          {client && working && !child.archived && <Stop name={child.title} stop={() => client.request("session.interrupt", { sessionId: child.id })} />}
        </li>;
      })}
      {agents.map(child => {
        const agent = child.subagent!, stopId = child.stopId;
        const name = child.agentNickname ?? child.title;
        const running = child.status === "in_progress" && !child.detached;
        const end = child.completedAt ?? (running ? undefined : child.lastReportedAt);
        return <li className="subagent-row" key={child.id}>
          <button type="button" className="list-row" aria-label={"Open transcript for " + name} aria-describedby={rowMeta + "-agent-" + encodeURIComponent(child.id)} ref={node => {
            if (node && returnTo.current === child.id) { node.focus(); returnTo.current = undefined; }
          }} onClick={() => setOpen(child.id)}>
            <span className="subagent-mark">{!child.detached && child.status === "in_progress" ? <WorkingIndicator harness={agent.harness} /> : <HarnessLogo harness={agent.harness} />}</span>
            <span className="subagent-text"><span className="subagent-title">{child.title}</span>
              <span className="subagent-meta" id={rowMeta + "-agent-" + encodeURIComponent(child.id)}>{childStatusLabel(child)}{child.startedAt !== undefined && (running || end !== undefined) && <Elapsed since={child.startedAt} end={end} prefix=" · " />}
                {" · "}{[child.agentNickname, harnessName(agent.harness), agent.model].filter(Boolean).join(" · ")}</span></span>
          </button>
          {client && !session.archived && !session.nativeGone && stopId && <Stop key={stopId} name={name}
            stop={() => client.request("session.stopChild", { sessionId: session.id, childId: child.id, stopId })} />}
        </li>;
      })}
    </ul>
  </section>;
}

function Stop({ name, stop, label = "Stop" }: { name: string; stop(): Promise<unknown>; label?: string }) {
  const { pending, error, act } = useAction();
  return <><Button className="subagent-stop" aria-label={"Stop " + name} disabled={pending} onClick={() => void act(stop)}>{label}</Button>{error && <span role="alert">{error}</span>}</>;
}
