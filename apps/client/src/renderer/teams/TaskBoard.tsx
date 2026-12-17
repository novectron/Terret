import { dispatchShortcut, useShortcutOverrides } from "../state/shortcuts.ts";
import { PlanBody, type TeamDecision, type TeamDetail, type TeamTask } from "@terret/protocol";
import { CircleDashed } from "lucide-react";
import { useLayoutEffect, useRef, type KeyboardEvent } from "react";
import { DecisionCard } from "./DecisionCard.tsx";
import { finished, owners, taskStatus } from "./task-status.ts";
import { stateLabel } from "./work-view.ts";

const COLUMNS = [
  { tone: "open", title: "To do", empty: "Nothing waiting" },
  { tone: "in_progress", title: "In progress", empty: "Nobody is working on a task" },
  { tone: "in_review", title: "Needs review", empty: "Nothing to review" },
  { tone: "complete", title: "Done", empty: "Nothing finished yet" },
] as const;
const columnOf = (t: TeamTask) => {
  const { tone } = taskStatus(t);
  return tone === "dismissed" ? "complete" : tone;
};

/** Owners, and what a working owner is doing right now. */
const ownerLine = (team: TeamDetail, t: TeamTask) => {
  const working = t.implementors.map(id => team.members.find(m => m.sessionId === id)).find(m => m?.presence === "working" && m.activity);
  return owners(team, t) + (working && !finished(t) ? " · " + working.activity : "");
};

/** Up and Down walk a column; Left and Right go to the nearest column that has a task. */
function nextCard(e: KeyboardEvent<HTMLElement>) {
  const card = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>(".task-card");
  if (!card) return;
  const columns = [...e.currentTarget.querySelectorAll(".task-column")].map(c => [...c.querySelectorAll<HTMLElement>(".task-card")]).filter(c => c.length);
  const column = columns.findIndex(c => c.includes(card)), row = columns[column]!.indexOf(card);
  if (e.key === "ArrowUp" || e.key === "ArrowDown") return columns[column]![row + (e.key === "ArrowDown" ? 1 : -1)];
  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
  const beside = columns[column + (e.key === "ArrowRight" ? 1 : -1)];
  return beside?.[Math.min(row, beside.length - 1)];
}

export function TasksView({ team, decisions, selectedTask, selectedDecision, openThread, selectTask }: {
  team: TeamDetail; decisions: TeamDecision[]; selectedTask: string | null; selectedDecision: { id: string } | null;
  openThread(name: string): void; selectTask(id: string | null): void;
}) {
  const overrides = useShortcutOverrides();
  const plans = decisions.filter(d => d.state === "open" && d.kind === "plan" && PlanBody.safeParse(d.body).success);
  return <div className="tasks-view" onKeyDown={e => {
    if (selectedTask) dispatchShortcut(e.nativeEvent, overrides, { closeTask: () => selectTask(null) });
    const next = nextCard(e);
    if (!next) return;
    e.preventDefault();
    next.focus();
    // An open panel follows the keyboard.
    if (selectedTask) selectTask(next.dataset.task!);
  }}>
    {plans.length > 0 && <section className="task-plans"><h2 className="task-heading">Proposed plan</h2>
      <div className="plan-group">{plans.map(d => <DecisionCard key={d.id} team={team} decision={d} openThread={openThread} selection={selectedDecision} />)}</div>
    </section>}
    {team.tasks.length > 0 && <div className="task-board">{COLUMNS.map(column => {
      const tasks = team.tasks.filter(t => columnOf(t) === column.tone);
      return <section key={column.tone} className="task-column" aria-label={column.title}>
        <h2 className="task-heading">{column.title}<span>{tasks.length}</span></h2>
        {tasks.map(t => <TaskCard key={t.id} task={t} team={team} current={selectedTask === t.id} select={selectTask} />)}
        {!tasks.length && <p className="team-meta">{column.empty}</p>}
      </section>;
    })}</div>}
    {!team.tasks.length && !plans.length && <div className="tasks-empty">
      <CircleDashed size={28} strokeWidth={1.5} />
      <strong>No tasks yet</strong>
      <p>Tasks appear here when the team creates them or you approve a plan.</p>
    </div>}
  </div>;
}

function TaskCard({ task: t, team, current, select }: { task: TeamTask; team: TeamDetail; current: boolean; select(id: string | null): void }) {
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!current) return;
    ref.current?.scrollIntoView({ block: "nearest" });
    ref.current?.focus({ preventScroll: true });
  }, [current]);
  const { label } = taskStatus(t);
  return <button type="button" ref={ref} className="task-card" data-task={t.id} aria-current={current} onClick={() => select(current ? null : t.id)}>
    <span className="task-card-title">{t.title}</span>
    <span className="team-meta">{t.parent ? "Fixes a finding · " : ""}{ownerLine(team, t)}</span>
    {/* The column already says the plain states. */}
    {(label !== stateLabel[t.state] || t.state === "dismissed") && <span className="team-meta">{label}</span>}
  </button>;
}
