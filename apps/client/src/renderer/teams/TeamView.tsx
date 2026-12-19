import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ConnectionBanner } from "../shell/ConnectionBanner.tsx";
import { useConnection } from "../state/connection.ts";
import { useTeams } from "../state/teams.ts";
import { useBrowserActivity } from "../state/browser.ts";
import { useUi } from "../state/ui.ts";
import { Button, SegmentedControl } from "../ui/primitives.tsx";
import { ActionCenter } from "./ActionCenter.tsx";
import { planningBanner } from "./decision-view.ts";
import { reviewItems } from "./review.ts";
import { TasksView } from "./TaskBoard.tsx";
import { DeliveryWarnings } from "./DeliveryWarnings.tsx";
import { TeamHeader } from "./TeamHeader.tsx";
import { TeamPanels } from "./TeamPanels.tsx";
import { ThreadList } from "./ThreadList.tsx";
import { ThreadPane } from "./ThreadPane.tsx";
import { TeamTurnView, type TurnRef } from "./TurnActivity.tsx";
import { SwarmView } from "./SwarmView.tsx";
import { SubmissionView } from "./SubmissionView.tsx";
import { linkedTask } from "./work-view.ts";

type TasksViewState = { kind: "tasks"; decision?: { id: string } };
/** The Action Center holds everything but the threads. */
type MainView = { kind: "threads" } | { kind: "overview"; focus?: string } | { kind: "swarm" } | TasksViewState | { kind: "submission"; id: string; returnTo: TasksViewState };
type View = MainView | { kind: "turn"; turn: TurnRef };
type ThreadSelection = { name: string; member?: string; focusComposer?: symbol; generalFocus?: { target: "goal" | "answer" } };
type Navigation = { view: View; thread: ThreadSelection };

const VIEW_NAMES = { overview: "Overview", tasks: "Tasks", swarm: "Swarm" };

function taskView(view: View): TasksViewState {
  if (view.kind === "submission") return view.returnTo;
  return view.kind === "tasks" ? view : { kind: "tasks" };
}

export function TeamView({ id }: { id: string }) {
  const record = useTeams(s => s.teams[id]);
  const browser = useBrowserActivity();
  const loadError = useTeams(s => s.error);
  const retry = useTeams(s => s.retry);
  const client = useConnection(s => s.client)!;
  const [navigation, setNavigation] = useState<Navigation>({ view: { kind: "threads" }, thread: { name: "general" } });
  const panel = useUi(s => s.teamPanel), setPanel = useUi(s => s.setTeamPanel);
  useEffect(() => () => setPanel(null), [setPanel]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const composer = useRef<HTMLTextAreaElement>(null);
  const focusComposer = navigation.thread.focusComposer;
  useLayoutEffect(() => {
    if (focusComposer) composer.current?.focus();
  }, [focusComposer]);
  const error = loadError && <div className="team-inline-error" role="alert">{loadError} <Button onClick={retry}>Retry</Button></div>;
  if (!record) return <div className="main-column">
    <TeamHeader viewDMs={() => {}} message={() => {}} />
    <main className="content"><ConnectionBanner />{error ?? <p className="team-blank">Loading team…</p>}</main>
  </div>;
  const { detail: team, decisions, needs } = record;
  const review = reviewItems(team, needs, decisions, browser);
  const banner = planningBanner(team);
  const { view, thread: threadSelection } = navigation;
  const taskId = panel && "taskId" in panel ? panel.taskId : null;
  const filter = threadSelection.member;
  const focusedMember = team.members.find(m => m.sessionId === filter);
  const threads = team.threads.filter(t => !filter || (t.dm && t.members.includes(filter)));
  const thread = threads.find(t => t.name === threadSelection.name) ?? threads[0];
  const navigate = (change: (previous: Navigation) => Navigation) => {
    setNavigation(change);
    setPanel(null);
  };
  const show = (view: View) => navigate(previous => ({ ...previous, view }));
  const openThread = (name: string, extra: Omit<ThreadSelection, "name"> = {}) =>
    navigate(() => ({ view: { kind: "threads" }, thread: { name, ...extra } }));
  const openTask = (id: string | null) => {
    if (view.kind !== "tasks") show({ kind: "tasks" });
    setPanel(id === null ? null : { taskId: id });
  };
  const openSubmission = (id: string) => show({ kind: "submission", id, returnTo: taskView(view) });
  // Proposed plans live with the tasks they create.
  const openDecision = (id: string) => {
    const d = decisions.find(x => x.id === id);
    show(d?.kind === "plan" && d.state === "open" ? { kind: "tasks", decision: { id } } : { kind: "overview", focus: id });
  };
  // DMs are private between two agents, so the person reaches one agent by mentioning it in General.
  const message = (name: string) => {
    openThread("general", { focusComposer: Symbol() });
    setDrafts(all => {
      const draft = Object.hasOwn(all, "general") ? all.general!.trimEnd() : "";
      if (draft.endsWith("@" + name)) return { ...all, general: draft + " " };
      return { ...all, general: (draft ? draft + " " : "") + "@" + name + " " };
    });
  };
  const viewDMs = (member: string) => openThread("", { member });
  const working = team.members.filter(m => m.presence === "working").length;
  const finished = team.tasks.filter(t => t.state === "complete").length;
  return <><div className="main-column">
    <TeamHeader team={team} viewDMs={viewDMs} message={message} />
    <main className="content team-view">
    <ConnectionBanner />{error}
    <div className="team-navigation">
      <SegmentedControl label="Team view" value={view.kind === "threads" ? "threads" : "actions"} options={[{ value: "threads", label: "Threads" },
        { value: "actions", label: "Action Center", badge: review.count, description: review.count ? `Action Center, ${review.count} need you` : undefined }]}
        onChange={tab => tab === "threads" ? openThread(threadSelection.name, { member: filter }) : show({ kind: "overview" })} />
      {view.kind !== "threads" && <div className="team-views" role="group" aria-label="Action Center view">
        {(["overview", "tasks", "swarm"] as const).map(kind => <Button key={kind}
          aria-pressed={kind === (view.kind === "turn" ? "overview" : view.kind === "submission" ? "tasks" : view.kind)}
          onClick={() => show({ kind })}>{VIEW_NAMES[kind]}</Button>)}
      </div>}
        {banner && <p className="planning-note" title="Agents agree on a plan before changing the project. Turn it off in the team menu.">
          <span className="planning-dot" aria-hidden />Planning on<span aria-hidden>·</span>
          {banner.label === "Plan proposed" ? view.kind === "tasks" ? <span>1 plan to review below</span> :
            <Button className="team-link" onClick={() => openDecision(banner.decisionId!)}>Review the plan</Button> :
            <span>{banner.label === "Approved" ? "Plan approved" : "No plan yet"}</span>}</p>}
      {view.kind !== "threads" && <p className="team-progress">{working} working{!!team.tasks.length && ` · ${finished} of ${team.tasks.length} tasks done`}</p>}
    </div>
    {team.unconfirmed?.length ? <DeliveryWarnings team={team} /> : null}
    <div className="team-body">
      {view.kind === "turn" ? <TeamTurnView key={view.turn.sessionId + "/" + view.turn.turnId} team={team} turn={view.turn}
        back={() => show({ kind: "overview" })} /> :
        view.kind === "submission" ? <SubmissionView key={view.id} team={team} id={view.id} needs={needs}
          back={() => show(view.returnTo)} /> : view.kind === "threads" ? <div className="team-conversation">
        <ThreadList team={team} threads={threads} selected={thread?.name} select={name => openThread(name, { member: filter })}
          filter={focusedMember?.displayName} clear={() => openThread("general")} />
        {thread ? <ThreadPane key={thread.name} team={team} thread={thread} harness={focusedMember?.harness} draft={Object.hasOwn(drafts, thread.name) ? drafts[thread.name]! : ""}
          decisions={decisions} composerRef={composer} generalFocus={threadSelection.generalFocus} openThread={name => {
            const target = linkedTask({ kind: "thread", name }, team.tasks, decisions);
            if (target) openTask(target.id); else openThread(name);
          }} openDecision={id => {
            const target = linkedTask({ kind: "decision", id }, team.tasks, decisions);
            if (target) openTask(target.id); else openDecision(id);
          }}
          openFile={(number, path) => setPanel({ file: { teamId: id, thread: thread.name, number, path } })}
          change={value => setDrafts(all => ({ ...all, [thread.name]: value }))} /> :
          <p className="team-blank">No direct messages yet.</p>}
      </div> : view.kind === "swarm" ? <SwarmView team={team} openTask={id => setPanel({ taskId: id })} openThread={openThread}
          openAgent={agentId => setPanel({ agentId })} selectedAgent={panel && "agentId" in panel ? panel.agentId : undefined} selectedTask={taskId} /> :
        view.kind === "tasks" ? <TasksView team={team} decisions={decisions} selectedDecision={view.decision ?? null} selectedTask={taskId} selectTask={openTask} openThread={openThread} /> :
        <ActionCenter team={team} review={review} openTask={openTask} openSubmission={openSubmission} openThread={openThread}
          openGeneral={target => openThread("general", { generalFocus: { target } })} openTurn={turn => show({ kind: "turn", turn })}
          openDecision={openDecision} focus={view.focus ?? null} openChanges={flagId => setPanel({ flagId })}
          openAgent={agentId => setPanel({ agentId })} selectedAgent={panel && "agentId" in panel ? panel.agentId : undefined} />}
    </div>
    </main>
  </div>
  <TeamPanels id={id} links={{ openTask, openThread, openSubmission, message }} />
  </>;
}
