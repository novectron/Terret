import type { TeamDetail } from "@terret/protocol";
import { ChevronRight } from "lucide-react";
import { harnessName } from "../shell/SessionBits.tsx";
import { useConnection } from "../state/connection.ts";
import { useWorkspace } from "../state/workspace.ts";
import { Button } from "../ui/primitives.tsx";
import { useAction } from "../ui/use-action.ts";
import type { Member } from "./review.ts";
import { PresenceDot, threadName } from "./TeamBits.tsx";
import { stateLabel } from "./work-view.ts";

/** One agent: what it is doing now, its tasks and the threads it belongs to. */
export function AgentPanel({ team, member: m, message, openTask, openThread }: {
  team: TeamDetail; member: Member; message(name: string): void; openTask(id: string): void; openThread(name: string): void;
}) {
  const client = useConnection(s => s.client)!;
  const act = useAction();
  const tasks = team.tasks.filter(t => t.implementors.includes(m.sessionId));
  const threads = team.threads.filter(t => t.members.includes(m.sessionId));
  return <div className="inspector-body">
    <div className="inspector-actions">
      <Button variant="gray" onClick={() => message(m.displayName)}>Message</Button>
      <Button variant="gray" onClick={() => useWorkspace.getState().select(m.sessionId)}>Open chat</Button>
      <Button disabled={act.pending} onClick={() => void act.act(() => client.request(m.held ? "team.resume" : "team.hold", { sessionId: m.sessionId }))}>
        {m.held ? "Resume" : "Hold"}</Button>
    </div>
    {act.error && <p className="sheet-error" role="alert">{act.error}</p>}
    <h3 className="inspector-title">{m.displayName}</h3>
    <dl className="details-list">
      <dt>Status</dt><dd><PresenceDot presence={m.presence} label /></dd>
      {m.activity && <><dt>Now</dt><dd>{m.activity}</dd></>}
      {m.role && <><dt>Role</dt><dd>{m.role}</dd></>}
      <dt>Agent</dt><dd>{harnessName(m.harness)}</dd>
      {m.model && <><dt>Model</dt><dd>{m.model}</dd></>}
    </dl>
    {!!tasks.length && <section className="inspector-section"><h3>Tasks</h3>
      {tasks.map(t => <button type="button" key={t.id} className="inspector-link" onClick={() => openTask(t.id)}>
        <span>{t.title}</span><span className="inspector-value">{stateLabel[t.state]}</span><ChevronRight size={13} /></button>)}
    </section>}
    {!!threads.length && <section className="inspector-section"><h3>Threads</h3>
      {threads.map(t => <button type="button" key={t.name} className="inspector-link" onClick={() => openThread(t.name)}>
        <span>{threadName(t, team)}</span><ChevronRight size={13} /></button>)}
    </section>}
  </div>;
}
