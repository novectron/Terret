import type { PlanningFlag, TeamDetail, TeamTask } from "@terret/protocol";
import { Bot, FileDiff, ListChecks } from "lucide-react";
import { ChangesPanel } from "../panels/ChangesPanel.tsx";
import { PanelPane, type Panel } from "../shell/PanelPane.tsx";
import { useTeams } from "../state/teams.ts";
import { useUi, type TeamFile } from "../state/ui.ts";
import { AgentPanel } from "./AgentPanel.tsx";
import { PlanningChanges } from "./PlanningChanges.tsx";
import type { Member } from "./review.ts";
import { TaskInspector } from "./TaskInspector.tsx";

/** How a panel moves the team screen. */
export type TeamLinks = {
  openTask(id: string | null): void; openThread(name: string): void; openSubmission(id: string): void; message(name: string): void;
};
type Shown = { team: TeamDetail; links: TeamLinks; task?: TeamTask; agent?: Member; file?: TeamFile; flag?: PlanningFlag };

const PANELS: readonly Panel<Shown>[] = [
  { id: "task", title: "Task", icon: ListChecks, available: s => !!s.task, Body: ({ subject: { team, task, links } }) =>
    task && <TaskInspector key={task.id} team={team} task={task} selectTask={links.openTask} openThread={links.openThread} openSubmission={links.openSubmission} /> },
  { id: "agent", title: "Agent", icon: Bot, available: s => !!s.agent, Body: ({ subject: { team, agent, links } }) =>
    agent && <AgentPanel key={agent.sessionId} team={team} member={agent} message={links.message} openTask={links.openTask} openThread={links.openThread} /> },
  { id: "changes", title: "Changes", icon: FileDiff, available: s => !!(s.file || s.flag), Body: ({ subject: { team, file, flag } }) =>
    file ? <ChangesPanel file={file} /> : flag && <PlanningChanges key={flag.id} team={team} flag={flag} /> },
];

/** Details of whatever is selected in the team. Each selection has one panel, so there are no tabs. */
export function TeamPanels({ id, links }: { id: string; links: TeamLinks }) {
  const target = useUi(s => s.teamPanel);
  const record = useTeams(s => s.teams[id]);
  if (!record || !target) return null;
  const { detail: team, needs } = record;
  const flag = "flagId" in target ? needs.find(n => n.id === target.flagId && n.resolvedAt === null) : undefined;
  const subject: Shown = { team, links,
    task: "taskId" in target ? team.tasks.find(t => t.id === target.taskId) : undefined,
    agent: "agentId" in target ? team.members.find(m => m.sessionId === target.agentId) : undefined,
    file: "file" in target ? target.file : undefined,
    flag: flag?.planning ? flag as PlanningFlag : undefined };
  const shown = PANELS.find(p => p.available!(subject));
  return shown && <PanelPane panels={PANELS} subject={subject} selected={shown.id} onSelect={() => {}} onClose={() => useUi.getState().setTeamPanel(null)} />;
}
