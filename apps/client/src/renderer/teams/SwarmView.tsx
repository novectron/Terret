import type { TeamDetail, TeamTask } from "@terret/protocol";
import { Coffee, Hash, LockKeyhole } from "lucide-react";
import { HarnessLogo } from "../ui/HarnessLogo.tsx";
import type { Member } from "./review.ts";
import { threadName } from "./TeamBits.tsx";
import { finished, owners, taskStatus } from "./task-status.ts";

/** Agents that need you or can't go on are marked, so the map shows where to look first. */
const urgent = (m: Member) => m.presence === "blocked" || m.presence === "error" || m.presence === "held" || m.requests.length > 0;

/**
 * Where every agent is: on the open task it owns, or in the break room when it owns none.
 * Threads come first because that is where agents and the person talk.
 */
export function SwarmView({ team, openTask, openThread, openAgent, selectedAgent, selectedTask }: {
  team: TeamDetail; selectedAgent?: string; selectedTask?: string | null;
  openTask(id: string): void; openThread(name: string): void; openAgent(id: string): void;
}) {
  const tasks = team.tasks.filter(t => t.state !== "dismissed");
  const placed = new Set<string>();
  const onTask = (t: TeamTask) => finished(t) ? [] : t.implementors.map(id => team.members.find(m => m.sessionId === id))
    .filter((m): m is Member => !!m && !placed.has(m.sessionId) && !!placed.add(m.sessionId));
  const cards = tasks.map(task => ({ task, agents: onTask(task) }));
  const resting = team.members.filter(m => !placed.has(m.sessionId));
  const agent = (m: Member) => <AgentMark key={m.sessionId} member={m} selected={m.sessionId === selectedAgent} open={() => openAgent(m.sessionId)} />;
  return <div className="screen swarm"><div className="screen-content">
    <section className="swarm-section" aria-label="Threads"><h2>Threads</h2>
      <div className="swarm-grid">{team.threads.map(t => <button type="button" key={t.name} className="swarm-card" onClick={() => openThread(t.name)}>
        <span className="swarm-card-title">{t.dm ? <LockKeyhole size={13} /> : <Hash size={13} />}{threadName(t, team)}</span>
        <span className="team-meta">{t.members.length === team.members.length ? "Everyone" : t.members.length + " agents"}
          {t.unreadCount > 0 && " · " + t.unreadCount + " unread"}</span>
      </button>)}</div>
    </section>
    {cards.length > 0 && <section className="swarm-section" aria-label="Tasks"><h2>Tasks</h2>
      <div className="swarm-grid">{cards.map(({ task, agents }) => <div key={task.id} className="swarm-card swarm-task" aria-current={task.id === selectedTask}>
        <button type="button" className="swarm-task-open" onClick={() => openTask(task.id)}>
          <span className="swarm-card-title">{task.title}</span>
          <span className="team-meta">{taskStatus(task).label} · {owners(team, task)}</span>
        </button>
        {agents.length > 0 && <div className="swarm-agents">{agents.map(agent)}</div>}
      </div>)}</div>
    </section>}
    {resting.length > 0 && <section className="swarm-section" aria-label="Break room"><h2><Coffee size={15} />Break room</h2>
      <div className="swarm-card swarm-rest"><div className="swarm-agents">{resting.map(agent)}</div></div>
    </section>}
  </div></div>;
}

function AgentMark({ member: m, selected, open }: { member: Member; selected: boolean; open(): void }) {
  const status = m.activity ?? m.presence[0]!.toUpperCase() + m.presence.slice(1);
  return <button type="button" className="swarm-agent" aria-current={selected} data-presence={m.presence} onClick={open}
    aria-label={m.displayName + ", " + status + (m.requests.length ? ", waiting for you" : "")}>
    <span className="swarm-bubble" data-urgent={urgent(m) || undefined}>{m.requests[0]?.title ?? status}</span>
    <span className="swarm-avatar"><HarnessLogo harness={m.harness} size={22} />
      <span className="status-dot" data-presence={m.presence} /></span>
    <span className="swarm-name">{m.displayName}</span>
  </button>;
}
